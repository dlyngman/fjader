/**
 * binStat: a total over bins as a rate or a density (a histogram's `stat`).
 */

import { Query, column, sql as sqlTag } from '@uwdata/mosaic-sql';
import type { ExprNode, SelectQuery } from '@uwdata/mosaic-sql';
import type { SqlTransform, Transform, MarkConfig } from '$lib/types';
import { binEdgeAlias } from '$lib/sql/bin';
import { valueAxisOf } from './value-axis';
import { getSelectAliases, passthroughSelect, rawSql, stackSeriesOf } from './shared';

/** What a histogram's bins show: the total, the total per unit of the binned axis, or a density. */
export type BinStat = 'count' | 'density' | 'rate';

/** A binStat() transform, with what the axis rules need of it (distribution-axis.ts). */
export interface BinStatTransform extends SqlTransform {
	readonly binStat: {
		readonly stat: 'density' | 'rate';
		/** As it is now: a getter's value (an adopted kde()'s, which the palette may flip). */
		readonly common: boolean;
		/** The value axis, as the mark that adds it says (a RectXMark's is x); else the config's. */
		readonly axis?: 'x' | 'y';
	};
}

/** The channels it divides: the value axis's, or a violin's spread. */
const measuresOf = (config: MarkConfig | undefined, valueAxis: 'x' | 'y') =>
	config?.bandSpread ? ['spread'] : [valueAxis, `${valueAxis}1`, `${valueAxis}2`];

export function isBinStatTransform(t: Transform): t is BinStatTransform {
	return t.type === 'binStat';
}

/**
 * A mark's totals over bins (a `count()` or a `sum()`) divided by each bin's
 * width (`rate`), or by its width and the total of every bin (`density`: area
 * 1). `common` (default true): one total for the facet, so stacked series add
 * up to the whole's density; false: each series its own, area 1 each.
 *
 * A violin's (MarkConfig.bandSpread) total is its `spread`, across its bands: its
 * mark gives `common: false` by default, area 1 a shape, as a kde()'s are.
 *
 * The SQL on the grouped (and padded) result, so a preagg table answers it as
 * the base table does. Mark-agnostic: the value axis is the mark's
 * (`valueAxisOf`), its channels (`y`, `y1`, `y2`) are scaled where the select
 * has them, and the width is the binned axis's extent channels' (`x1` to
 * `x2`): each bin's own, so calendar bins of unequal length are right, from
 * the exact DOUBLE edges a time bin carries (seconds from its origin: an f32
 * difference far from it rounds), else the channels as DOUBLE.
 *
 * A density's total is of every bin: under a bin window the result holds the
 * window's only, so a mark with one is not windowed (needsWholeExtent). A row
 * with no total or no width (a series a brush emptied) is 0, as in kde().
 *
 * Placed after topN() and dense() and before stack() (withBinStat,
 * withDenseCategories): ranked and gathered into Other as totals, padded with
 * zeros, then divided, then stacked.
 */
export function binStat(
	stat: 'density' | 'rate',
	options: { common?: boolean | (() => boolean); axis?: 'x' | 'y' } = {}
): BinStatTransform {
	const given = options.axis;
	const commonOf = options.common;
	/** `common` as it is now: a getter (a sibling kde()'s, adopted) read each time. */
	const readCommon = (): boolean =>
		(typeof commonOf === 'function' ? commonOf() : commonOf) ?? true;
	return {
		stage: 'sql',
		type: 'binStat',
		// A getter, so reading it from a reactive context (the lifecycle's
		// TransformCompiler.specs) tracks `common`: a getter's change re-queries
		// the mark, as topN's count does, rather than rebuilding it.
		get spec() {
			return { transform: 'binStat', stat, ...(readCommon() ? {} : { common: false }) };
		},
		binStat: {
			stat,
			get common() {
				return readCommon();
			},
			...(given ? { axis: given } : {})
		},
		paramKey: () => (readCommon() ? '' : 'per-series'),
		// The value channels it divides, in DOUBLE.
		realOutputs(aliases: string[], config?: MarkConfig) {
			const valueAxis = given ?? (valueAxisOf(config) === 'x' ? 'x' : 'y');
			return measuresOf(config, valueAxis).filter((ch) => aliases.includes(ch));
		},
		apply(query: SelectQuery, config?: MarkConfig) {
			const aliases = getSelectAliases(query);
			const spread = config?.bandSpread ?? null;
			const valueAxis = spread?.band ?? given ?? (valueAxisOf(config) === 'x' ? 'x' : 'y');
			const bandAxis = valueAxis === 'x' ? 'y' : 'x';
			const value = spread ? 'spread' : config?.[valueAxis];
			// The bins' extent channels by axis, whichever of them the config names
			// (a rect's names x2).
			const lower = `${bandAxis}1`;
			const upper = `${bandAxis}2`;
			if (!value || !aliases.includes(value)) {
				throw new Error(
					`binStat: value column "${value ?? '(none)'}" not in query select [${aliases.join(', ')}].`
				);
			}
			if (!aliases.includes(lower) || !aliases.includes(upper)) {
				throw new Error(
					`binStat: a bin's extent ("${lower}" to "${upper}") not in query select [${aliases.join(', ')}].`
				);
			}
			const edge = (channel: string) =>
				aliases.includes(binEdgeAlias(channel))
					? column(binEdgeAlias(channel))
					: sqlTag`CAST(${column(channel)} AS DOUBLE)`;
			const width = sqlTag`(${edge(upper)} - ${edge(lower)})`;

			let denominator = width;
			if (stat === 'density') {
				const common = readCommon();
				// What has a total of its own: a series, and of a violin each shape, by
				// its band, its colour and its group (some of them one channel).
				const own = spread
					? [spread.band, 'fill', config?.series, spread.group]
					: [stackSeriesOf(config)];
				const keys = new Set(
					['__facet', ...(common ? [] : own)].filter(
						(ch): ch is string => typeof ch === 'string' && aliases.includes(ch)
					)
				);
				const over =
					keys.size === 0
						? sqlTag`OVER ()`
						: rawSql(`OVER (PARTITION BY ${[...keys].map((ch) => `${column(ch)}`).join(', ')})`);
				const v = sqlTag`CAST(${column(value)} AS DOUBLE)`;
				const total = sqlTag`SUM(${v}) FILTER (WHERE NOT isnan(${v})) ${over}`;
				denominator = sqlTag`(${total} * ${width})`;
			}

			const out = passthroughSelect(aliases);
			for (const channel of measuresOf(config, valueAxis)) {
				if (!aliases.includes(channel)) continue;
				out[channel] =
					sqlTag`COALESCE(CAST(${column(channel)} AS DOUBLE) / NULLIF(${denominator}, 0), 0)`;
			}
			return Query.from({ __binstat_base: query }).select(out);
		},
		describe() {
			return stat === 'rate' ? 'Totals per unit of the bins (SQL)' : 'Density over the bins (SQL)';
		}
	};
}

/**
 * `transforms` with a mark's `stat` in place: none for `count`; else a binStat()
 * ahead of the first SQL stack or normalize, or of the first JS transform, or
 * last. A topN the author put first stays first; withDenseCategories then pads
 * ahead of it.
 */
export function withBinStat(
	transforms: Transform[],
	stat: BinStat | null | undefined,
	common?: boolean | (() => boolean),
	/** The mark's value axis: y for RectYMark (bins on x), x for RectXMark. */
	axis?: 'x' | 'y'
): Transform[] {
	if (!stat || stat === 'count' || transforms.some(isBinStatTransform)) return transforms;
	const t = binStat(stat, { common, axis });
	const at = transforms.findIndex(
		(x) => (x.stage === 'sql' && (x.type === 'stack' || x.type === 'normalize')) || x.stage === 'js'
	);
	return at === -1 ? [...transforms, t] : [...transforms.slice(0, at), t, ...transforms.slice(at)];
}
