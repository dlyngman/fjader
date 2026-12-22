/**
 * stackY / stackX: cumulative offset stacking, in SQL or JS.
 */

import { Query, column, sql as sqlTag } from '@uwdata/mosaic-sql';
import type { ExprNode, SelectQuery } from '@uwdata/mosaic-sql';
import type { SqlTransform, JsTransform, MarkConfig } from '$lib/types';
import type { DataAccessor } from '$lib/data/DataAccessor';
import {
	CONSTANT_CHANNEL_HINT,
	FACET_CHANNEL,
	emptyBandSql,
	emptyBandValue,
	exactBandSql,
	getSelectAliases,
	passthroughSelect,
	rawSql,
	stackSeriesOf
} from './shared';

// SQL path (default): cumulative window SUM, PARTITION BY band (plus `__facet`
// when the mark is faceted — a cell is its own stack) ORDER BY the
// series channel. The series channel is whatever's already in the select — for
// an ordinal color scale on fill, that is the dim's identity id (step 3b;
// before `58b0023` it was a CASE-inlined domain-ordered index).
//
// Ordering by it still reproduces the legend's stacking order, but it is worth
// knowing WHY, because nothing here enforces it. Two independent orderings
// happen to agree:
//
//   the dim    ROW_NUMBER() OVER (ORDER BY value)     -> ids
//   the scale  SELECT DISTINCT color ORDER BY color   -> legend order
//
// Both alphabetical, so id order IS legend order. There is no colour `domain`
// prop today (MarkColor builds the scale with type/scheme/constant/exponent
// only), so a non-alphabetical legend order is unreachable.
//
// Two things would break it, and neither would fail loudly — the chart would
// stack in a different order than it lists:
//
//   - A second table appending to the dim. It is append-only, so that table's
//     new categories get ids after every existing one rather than interleaved,
//     and a stacked mark on it orders by insertion epoch.
//   - Adding an explicit colour domain. That is the feature that turns this
//     from a coincidence into a bug.
//
// Both are pinned in categorical-identity.integration.test.ts, including the
// divergence, so a change to either side fails a test rather than a chart.
//
// Deliberately NOT fixed with a rank expression in the ORDER BY: that would put
// display order back into the query text, so a legend reorder would rewrite the
// SQL and invalidate preagg cubes — the exact coupling the identity work
// removed, reintroduced for a case that does not currently exist.
//
// The legacy JS path below never looks at fill at all and instead relies on row
// encounter order (the query's plain ORDER BY on the raw fill value).
// NaN in the value column must not poison the running total for later rows
// in the partition (matches the JS path's documented gap semantics) — done
// with a FILTER clause excluding NaN rows from the SUM, and a CASE forcing
// NaN back onto the row whose own value is NaN.
// JS path (engine: 'js'): unchanged typed-array implementation, fallback.

export type StackOffset = null | 'expand' | 'center';

interface StackYOptions {
	offset?: StackOffset;
	/** Force JS execution path. Default: SQL. */
	engine?: 'sql' | 'js';
}

interface StackXOptions {
	offset?: StackOffset;
	/** Force JS execution path. Default: SQL. */
	engine?: 'sql' | 'js';
}

export function stackY(options: StackYOptions & { engine: 'js' }): JsTransform;
export function stackY(options?: StackYOptions): SqlTransform;
export function stackY(options: StackYOptions = {}): SqlTransform | JsTransform {
	if (options.engine === 'js') return stackYJS(options);
	return stackSQL('y', options);
}

export function stackX(options: StackXOptions & { engine: 'js' }): JsTransform;
export function stackX(options?: StackXOptions): SqlTransform;
export function stackX(options: StackXOptions = {}): SqlTransform | JsTransform {
	if (options.engine === 'js') return stackXJS(options);
	return stackSQL('x', options);
}

/** Resolve band (group) / value column aliases for a stack direction, validated against the select list. */
function resolveStackColumns(
	aliases: string[],
	config: MarkConfig | undefined,
	direction: 'y' | 'x',
	/** Called when there is no series column; the caller decides whether that is worth saying. */
	onNoSeries: (aliases: string[]) => void
): { band: string; value: string; series: string | null } {
	const bandAxis = direction === 'y' ? 'x' : 'y';
	const band = config?.[bandAxis] as string | undefined;
	const value = config?.[direction] as string | undefined;

	if (!band || !aliases.includes(band)) {
		throw new Error(
			`stack${direction === 'y' ? 'Y' : 'X'}: band column "${band ?? '(none)'}" not in query select [${aliases.join(', ')}].` +
				CONSTANT_CHANNEL_HINT
		);
	}
	if (!value || !aliases.includes(value)) {
		throw new Error(
			`stack${direction === 'y' ? 'Y' : 'X'}: value column "${value ?? '(none)'}" not in query select [${aliases.join(', ')}].` +
				CONSTANT_CHANNEL_HINT
		);
	}
	const fill = stackSeriesOf(config);
	const series = typeof fill === 'string' && aliases.includes(fill) ? fill : null;

	if (!series) onNoSeries(aliases);

	return { band, value, series };
}

/**
 * The order a stack takes `series` in (MarkConfig.seriesOrder), as dim ids, or
 * null for the column's own order (by id). Only while the column carries ids:
 * before identity lands it holds raw values, which ids say nothing about (and
 * the total a band reaches does not depend on the order).
 */
function seriesOrderOf(
	config: MarkConfig | undefined,
	series: string | null
): readonly number[] | null {
	// The fill's pinned order: not a `by`'s, whose ids are another field's.
	if (!series || series !== config?.fill || !config?.identity?.[series]) return null;
	const order = config.seriesOrder;
	return order && order.length > 0 ? order : null;
}

/**
 * `implicit`: added by the mark (withImplicitStack), not written by the user.
 *
 * With no series column there is one row per band, so the cumulative sum equals
 * that row's own value and the stack is arithmetically a no-op. For a stack the
 * user wrote, that is indistinguishable from a broken one on screen, so it says
 * what is missing, once per transform rather than on every query assembled. An
 * implicit stack says nothing: every bar mark without a fill gets one, and it is
 * the ordinary bar it draws, not a mistake.
 */
export function stackSQL(
	direction: 'y' | 'x',
	options: StackYOptions | StackXOptions,
	implicit = false
): SqlTransform {
	const [loName, hiName] = direction === 'y' ? ['y0', 'y1'] : ['x0', 'x1'];
	let warned = implicit;
	const onNoSeries = (aliases: string[]) => {
		if (warned) return;
		warned = true;
		console.warn(
			`stack${direction === 'y' ? 'Y' : 'X'}: no series column, so stacking has no effect ` +
				`(one row per band). Stacking groups rows within a band by the ordinal ` +
				`fill channel — add fill="<field>" to the mark. Select list: [${aliases.join(', ')}].`
		);
	};

	return {
		stage: 'sql',
		type: 'stack',
		spec: {
			transform: direction === 'y' ? 'stackY' : 'stackX',
			...(options.offset ? { offset: options.offset } : {})
		},
		channels: [loName, hiName],
		// Running sums, in DOUBLE.
		realOutputs: () => [loName, hiName],
		apply(query: SelectQuery, config?: MarkConfig) {
			const aliases = getSelectAliases(query);
			const { band, value, series } = resolveStackColumns(aliases, config, direction, onNoSeries);

			const valueCol = column(value);
			const notNaN = sqlTag`NOT isnan(${valueCol})`;

			// A facet cell is its own stack. `__facet` joins the partition key
			// whenever the mark is faceted, because a band value repeats across
			// cells — "Adelie" in every one — and partitioning on the band alone
			// pools them into a single running total. The bars in the second cell
			// then start where the first cell's ended, which reads as a stack that
			// does not touch the axis rather than as a wrong number.
			//
			// It is worse than an offset, because ORDER BY over tied series values
			// gives every peer the whole partition's sum: with one series per cell
			// EVERY bar gets the grand total and none of them is right. Verified
			// against DuckDB, not reasoned about.
			//
			// Invisible until now because every faceted bar chart in the repo sets
			// x and fx to the same field, which makes each partition a single row
			// and the pooling a no-op.
			//
			// A time bin whose exact edge the query carries is partitioned by
			// that too: far from its origin many edges share one f32, and series
			// in different bins would be stacked on one another though they are
			// drawn apart.
			const instant = exactBandSql(band, aliases);
			const cell = aliases.includes('__facet') ? sqlTag`${instant}, ${column('__facet')}` : instant;
			// And a sub-band its own: bars grouped by year stack their species
			// within each year.
			const group = config?.group;
			const partition = group && aliases.includes(group) ? sqlTag`${cell}, ${column(group)}` : cell;

			// Cumulative sum through the current row, excluding NaN rows from the
			// running total (they don't poison later segments). Without a series
			// column there's one row per band, so the "cumulative" total already
			// equals that row's own value — correct degenerate case.
			//
			// The series stack in their id order (the values' sorted order), or in
			// the fill's pinned order (seriesOrder): its first value at the base,
			// series it does not list after them, by id. An id goes through INTEGER
			// for list_position, as a numeric channel may arrive cast to REAL.
			const order = seriesOrderOf(config, series);
			const seriesKey = !series
				? null
				: order
					? sqlTag`COALESCE(list_position(${rawSql(`[${order.join(', ')}]`)}, CAST(${column(series)} AS INTEGER)), 2147483647), ${column(series)}`
					: column(series);
			const cumulative = seriesKey
				? sqlTag`SUM(${valueCol}) FILTER (WHERE ${notNaN}) OVER (PARTITION BY ${partition} ORDER BY ${seriesKey})`
				: sqlTag`SUM(${valueCol}) FILTER (WHERE ${notNaN}) OVER (PARTITION BY ${partition})`;

			// Force this row's own boundaries to NaN when its value is NaN,
			// instead of silently dropping it from the running total.
			let hi: ExprNode = sqlTag`CASE WHEN ${notNaN} THEN ${cumulative} ELSE 'NaN'::REAL END`;
			let lo: ExprNode = sqlTag`${hi} - ${valueCol}`;

			if (options.offset === 'expand' || options.offset === 'center') {
				// Same partition as the cumulative sum above: an `expand` that
				// normalised by a total pooled across cells would not reach 1.
				const total = sqlTag`SUM(${valueCol}) FILTER (WHERE ${notNaN}) OVER (PARTITION BY ${partition})`;
				if (options.offset === 'expand') {
					// A row with no value keeps its NaN (over a NULL total it would
					// be NULL), and a band that totals 0 has nothing to share:
					// emptyBandSql.
					const empty = emptyBandSql(config);
					const share = (edge: ExprNode): ExprNode =>
						sqlTag`CASE WHEN ${notNaN} THEN CASE WHEN COALESCE(${total}, 0) = 0 THEN ${empty} ELSE (${edge}) / (${total}) END ELSE 'NaN'::REAL END`;
					lo = share(lo);
					hi = share(hi);
				} else {
					lo = sqlTag`(${lo}) - (${total}) / 2`;
					hi = sqlTag`(${hi}) - (${total}) / 2`;
				}
			}

			const outSelect = passthroughSelect(aliases);
			outSelect[loName] = lo;
			outSelect[hiName] = hi;

			return Query.from({ __stack_base: query }).select(outSelect);
		},
		describe() {
			const parts = [direction === 'y' ? 'Stack Y (SQL)' : 'Stack X (SQL)'];
			if (options.offset) parts.push(`(${options.offset})`);
			return parts.join(' ');
		}
	};
}

/**
 * Stack vertically: groups on x, accumulates y values into y0/y1.
 * Follows Observable Plot's stackY convention.
 * Data must be sorted by (groupField, series) for correct results.
 */
function stackYJS(options: StackYOptions): JsTransform {
	return {
		stage: 'js',
		type: 'stack',
		spec: {
			transform: 'stackY',
			engine: 'js',
			...(options.offset ? { offset: options.offset } : {})
		},
		channels: ['y0', 'y1'],
		apply(data: DataAccessor, config: MarkConfig) {
			return computeStack(data, config.x!, config.y!, 'y0', 'y1', options.offset ?? null, config);
		},
		describe() {
			const parts = ['Stack Y (JS)'];
			if (options.offset) parts.push(`(${options.offset})`);
			return parts.join(' ');
		}
	};
}

/**
 * Stack horizontally: groups on y, accumulates x values into x0/x1.
 * Follows Observable Plot's stackX convention.
 */
function stackXJS(options: StackXOptions): JsTransform {
	return {
		stage: 'js',
		type: 'stack',
		spec: {
			transform: 'stackX',
			engine: 'js',
			...(options.offset ? { offset: options.offset } : {})
		},
		channels: ['x0', 'x1'],
		apply(data: DataAccessor, config: MarkConfig) {
			return computeStack(data, config.y!, config.x!, 'x0', 'x1', options.offset ?? null, config);
		},
		describe() {
			const parts = ['Stack X (JS)'];
			if (options.offset) parts.push(`(${options.offset})`);
			return parts.join(' ');
		}
	};
}

/**
 * Core stacking computation on DataAccessor columns: each row's `lo` and `hi`
 * in its (facet, group)'s stack, in series order (or the fill's pinned order,
 * seriesOrderOf), then the offset.
 *
 * On a padded grid (MarkConfig.rowLayout, row (f·B + b)·S + s, what dense()
 * hands the JS transforms) by index: per (facet, bin) a running sum over the
 * series lanes, one pass over typed arrays. Otherwise by a Map keyed by
 * facet and group, which works whatever the rows' order: connected marks
 * (areas, lines) arrive series first.
 */
function computeStack(
	data: DataAccessor,
	groupField: string,
	valueField: string,
	loName: string,
	hiName: string,
	offset: StackOffset,
	/** For the series and their order (seriesOrderOf), as the SQL stack reads them. */
	config?: MarkConfig
): DataAccessor {
	const n = data.length;
	if (n === 0) return data;

	const groupCol = data.getColumn(groupField);
	const valueCol = data.getColumn(valueField);
	if (!groupCol || !valueCol) return data;

	const lo = new Float32Array(n);
	const hi = new Float32Array(n);

	const fill = stackSeriesOf(config);
	const series = typeof fill === 'string' ? fill : null;
	const order = seriesOrderOf(config, series);
	const seriesCol = order && series ? data.getColumn(series) : null;
	const layout = config?.rowLayout;
	// What `expand` leaves in a band that totals 0, as the SQL stack does.
	const empty = emptyBandValue(config);

	// Not with sub-bands: the grid's series would be the stacked ones times those.
	const subBandCol = config?.group ? data.getColumn(config.group) : null;
	if (!subBandCol && layout?.kind === 'grid' && layout.facets * layout.bins * layout.series === n) {
		const { facets: F, bins: B, series: S } = layout;
		// The lanes in stacking order: by index (the series' ids, as the rows
		// are), or by the pinned order's rank, then id. The same in every bin.
		const lanes = new Uint32Array(S);
		for (let s = 0; s < S; s++) lanes[s] = s;
		if (order && seriesCol) {
			const rank = (s: number) => {
				const at = order.indexOf(Number(seriesCol[s]));
				return at === -1 ? order.length : at;
			};
			lanes.sort((a, b) => rank(a) - rank(b) || Number(seriesCol[a]) - Number(seriesCol[b]));
		}
		for (let fb = 0; fb < F * B; fb++) {
			const row = fb * S;
			let total = 0;
			for (let k = 0; k < S; k++) {
				const i = row + lanes[k];
				const v = Number(valueCol[i]);
				if (v !== v) {
					// NaN (null in Arrow): kept, so shaders draw a gap.
					lo[i] = NaN;
					hi[i] = NaN;
					continue;
				}
				lo[i] = total;
				hi[i] = total + v;
				total += v;
			}
			if (offset === 'expand') {
				for (let s = 0; s < S; s++) {
					const i = row + s;
					// A row with no value stays NaN either way.
					if (total !== 0) {
						lo[i] /= total;
						hi[i] /= total;
					} else if (hi[i] === hi[i]) lo[i] = hi[i] = empty;
				}
			} else if (offset === 'center') {
				for (let s = 0; s < S; s++) {
					lo[row + s] -= total / 2;
					hi[row + s] -= total / 2;
				}
			}
		}
		return data.withOverlays({ [loName]: lo, [hiName]: hi });
	}

	// The rows in stacking order: as they arrive (the query orders them by
	// series), or in the fill's pinned order (seriesOrder), its first value at
	// the base and unlisted series after, by id. Each row's boundaries are
	// written at its own index either way. Per result, not per frame.
	let rows: Uint32Array | null = null;
	if (order && seriesCol) {
		const position = new Map<number, number>();
		order.forEach((id, i) => position.set(id, i));
		const rank = (i: number) => position.get(Number(seriesCol[i])) ?? order.length;
		rows = new Uint32Array(n);
		for (let i = 0; i < n; i++) rows[i] = i;
		rows.sort((a, b) => rank(a) - rank(b) || Number(seriesCol[a]) - Number(seriesCol[b]) || a - b);
	}

	// Keyed by facet and group: a faceted chart's cells each stack on their own.
	const facetCol = data.getColumn(FACET_CHANNEL);
	const cellOf = facetCol
		? (i: number) => `${facetCol[i]}|${groupCol[i]}`
		: (i: number) => groupCol[i];
	const keyOf = subBandCol ? (i: number) => `${subBandCol[i]}|${cellOf(i)}` : cellOf;
	const cumulatives = new Map<unknown, number>();

	for (let k = 0; k < n; k++) {
		const i = rows ? rows[k] : k;
		const key = keyOf(i);
		const rawValue = Number(valueCol[i]);
		if (rawValue !== rawValue) {
			lo[i] = NaN;
			hi[i] = NaN;
			continue;
		}
		const cumulative = cumulatives.get(key) || 0;
		lo[i] = cumulative;
		hi[i] = cumulative + rawValue;
		cumulatives.set(key, cumulative + rawValue);
	}

	// Apply offset using group totals (cumulatives map now holds totals)
	if (offset === 'expand') {
		for (let i = 0; i < n; i++) {
			const total = cumulatives.get(keyOf(i)) || 0;
			if (total !== 0) {
				lo[i] /= total;
				hi[i] /= total;
			} else if (hi[i] === hi[i]) lo[i] = hi[i] = empty;
		}
	} else if (offset === 'center') {
		for (let i = 0; i < n; i++) {
			const total = cumulatives.get(keyOf(i)) || 0;
			lo[i] -= total / 2;
			hi[i] -= total / 2;
		}
	}

	return data.withOverlays({ [loName]: lo, [hiName]: hi });
}

/**
 * Legacy stack() — backward-compatible wrapper.
 * Prefer stackY() / stackX() for new code.
 */
interface LegacyStackOptions {
	direction?: 'vertical' | 'horizontal';
	/** Force JS execution path. Default: SQL. Required when the stacked
	 *  value/band channel is a constant (e.g. x={1}) — constants are
	 *  injected client-side after the query runs, so they don't exist yet
	 *  when a SQL transform assembles the query. */
	engine?: 'sql' | 'js';
}

export function stack(options: LegacyStackOptions & { engine: 'js' }): JsTransform;
export function stack(options?: LegacyStackOptions): SqlTransform;
export function stack(options: LegacyStackOptions = {}): SqlTransform | JsTransform {
	const { direction = 'vertical', ...rest } = options;
	if (direction === 'horizontal') {
		return rest.engine === 'js' ? stackXJS(rest) : stackSQL('x', rest);
	}
	return rest.engine === 'js' ? stackYJS(rest) : stackSQL('y', rest);
}
