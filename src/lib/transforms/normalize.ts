/**
 * normalize: rescale values to shares within each group, in SQL or JS.
 */

import { Query, column, sql as sqlTag } from '@uwdata/mosaic-sql';
import type { ExprNode, SelectQuery } from '@uwdata/mosaic-sql';
import type { SqlTransform, JsTransform, MarkConfig } from '$lib/types';
import type { DataAccessor } from '$lib/data/DataAccessor';
import { valueAxisOf } from './value-axis';
import {
	FACET_CHANNEL,
	emptyBandSql,
	emptyBandValue,
	exactBandSql,
	getSelectAliases,
	hasValue,
	passthroughSelect,
	resolveValueAndBand
} from './shared';

// SQL path (default): window aggregate, value * 100 / SUM(value) OVER (band).
// Operates on the raw (pre-stack) value column, so it must precede stackY/
// stackX in the transforms array — normalize-then-stack commutes with
// stack-then-normalize (scaling by a constant commutes with cumulative sum),
// so this produces identical y0/y1 to the old stack-then-normalize order.
// JS path (engine: 'js'): legacy post-query behavior, including the
// stacked-data (y0/y1) special case, kept for callers that still order
// [stack(), normalize()].

interface NormalizeOptions {
	/** Value channel to normalize. Default: the mark's value axis (y, or x for barx). */
	by?: string;
	/** Force JS execution path. Default: SQL. */
	engine?: 'sql' | 'js';
}

export function normalize(options: NormalizeOptions & { engine: 'js' }): JsTransform;
export function normalize(options?: NormalizeOptions): SqlTransform;
export function normalize(options: NormalizeOptions = {}): SqlTransform | JsTransform {
	if (options.engine === 'js') return normalizeJS(options);
	return normalizeSQL(options);
}

function normalizeSQL(options: NormalizeOptions): SqlTransform {
	return {
		stage: 'sql',
		type: 'normalize',
		spec: { transform: 'normalize', ...(options.by ? { by: options.by } : {}) },
		// The share it writes over the value, a division in DOUBLE.
		realOutputs(aliases: string[], config?: MarkConfig) {
			const isHorizontal = valueAxisOf(config) === 'x';
			const by = options.by ?? (isHorizontal ? config?.x : config?.y);
			return by && aliases.includes(by) ? [by] : [];
		},
		apply(query: SelectQuery, config?: MarkConfig) {
			const aliases = getSelectAliases(query);
			const { by, band } = resolveValueAndBand(aliases, options, config, 'normalize');

			// `__facet` joins the partition for the same reason it does in
			// stackSQL: a band value repeats across cells, and a percentage
			// normalised over the pooled total does not reach 100 within any one
			// of them.
			// And the band's exact value where the query carries it: bands that
			// share an f32 far from a time scale's origin are not one band.
			const instant = exactBandSql(band, aliases);
			const partition = aliases.includes('__facet')
				? sqlTag`${instant}, ${column('__facet')}`
				: instant;

			// Of the rows with a value: one NaN in the sum would make every share
			// in its band NaN. That row keeps its own NaN, and a band that totals
			// 0 has nothing to share (emptyBandSql). Never a NULL.
			// In DOUBLE, by an explicit cast: the value arrives a REAL, and a REAL
			// times 100 is a REAL, rounded before the division. A band's shares
			// then missed 100 by an f32's step about one time in a hundred.
			const value = column(by) as ExprNode;
			const valued = hasValue(value);
			const wide = sqlTag`CAST(${value} AS DOUBLE)`;
			const total = sqlTag`SUM(${wide}) FILTER (WHERE ${valued}) OVER (PARTITION BY ${partition})`;

			const outSelect = passthroughSelect(aliases);
			outSelect[by] =
				sqlTag`CASE WHEN ${valued} THEN CASE WHEN COALESCE(${total}, 0) = 0 THEN ${emptyBandSql(config)} ELSE ${wide} * 100 / ${total} END ELSE 'NaN'::REAL END`;

			return Query.from({ __normalize_base: query }).select(outSelect);
		},
		describe() {
			return 'Normalize to percentages (SQL)';
		}
	};
}

function normalizeJS(_options: NormalizeOptions): JsTransform {
	return {
		stage: 'js',
		type: 'normalize',
		spec: { transform: 'normalize', engine: 'js' },
		apply(data: DataAccessor, config: MarkConfig) {
			if (data.length === 0) return data;

			const n = data.length;
			// A horizontal mark swaps value/band axes, same convention as topN.
			const isHorizontal = valueAxisOf(config) === 'x';
			const groupField = (isHorizontal ? config.y : config.x)!;
			const valueField = (isHorizontal ? config.x : config.y)!;

			const groupCol = data.getColumn(groupField);
			const valueCol = data.getColumn(valueField);
			if (!groupCol || !valueCol) return data;

			// Check if stacked (y0/y1 overlays exist; x0/x1 for barx not handled here — SQL path is default)
			const y0Col = data.getColumn('y0');
			const y1Col = data.getColumn('y1');
			const isStacked = y0Col !== null && y1Col !== null;

			// Each row's (facet, group) total: stacked, its top edge (the largest y1);
			// else the sum of its values. On a padded grid by index, a total per
			// (facet, bin); else by a Map keyed by facet and group.
			const totals = new Float64Array(n);
			const layout = config.rowLayout;
			if (layout?.kind === 'grid' && layout.facets * layout.bins * layout.series === n) {
				const S = layout.series;
				for (let row = 0; row < n; row += S) {
					let total = isStacked ? -Infinity : 0;
					for (let s = 0; s < S; s++) {
						if (isStacked) {
							const v = Number(y1Col[row + s]);
							if (v > total) total = v;
						} else total += Number(valueCol[row + s]) || 0;
					}
					for (let s = 0; s < S; s++) totals[row + s] = total;
				}
			} else {
				const facetCol = data.getColumn(FACET_CHANNEL);
				const keyOf = facetCol
					? (i: number) => `${facetCol[i]}|${groupCol[i]}`
					: (i: number) => groupCol[i];
				const byGroup = new Map<unknown, number>();
				for (let i = 0; i < n; i++) {
					const key = keyOf(i);
					if (isStacked) {
						const v = Number(y1Col[i]);
						if (v > (byGroup.get(key) ?? -Infinity)) byGroup.set(key, v);
					} else byGroup.set(key, (byGroup.get(key) || 0) + (Number(valueCol[i]) || 0));
				}
				for (let i = 0; i < n; i++) totals[i] = byGroup.get(keyOf(i)) || 0;
			}

			// As the SQL normalize: a row with no value keeps its NaN, and a band
			// with nothing to share holds emptyBandValue.
			const empty = emptyBandValue(config);
			if (isStacked) {
				// Normalize stacked data: scale y0/y1 by group total
				const newY0 = new Float32Array(n);
				const newY1 = new Float32Array(n);
				const newValue = new Float32Array(n);
				for (let i = 0; i < n; i++) {
					const total = totals[i];
					const value = Number(valueCol[i]);
					if (value !== value) {
						newY0[i] = newY1[i] = newValue[i] = NaN;
					} else if (total > 0) {
						newY0[i] = (Number(y0Col[i]) / total) * 100;
						newY1[i] = (Number(y1Col[i]) / total) * 100;
						newValue[i] = (value / total) * 100;
					} else {
						newY0[i] = newY1[i] = newValue[i] = empty;
					}
				}
				return data.withOverlays({ y0: newY0, y1: newY1, [valueField]: newValue });
			}
			// Normalize unstacked data: scale values by group total
			const newValue = new Float32Array(n);
			for (let i = 0; i < n; i++) {
				const total = totals[i];
				const value = Number(valueCol[i]);
				newValue[i] = value !== value ? NaN : total !== 0 ? (value / total) * 100 : empty;
			}
			return data.withOverlays({ [valueField]: newValue });
		},
		describe() {
			return 'Normalize to percentages (JS)';
		}
	};
}
