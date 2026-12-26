/**
 * topN: keep the top N categories by an aggregate, and the rest as Other when asked.
 */

import { Query, column, sql as sqlTag } from '@uwdata/mosaic-sql';
import type { ExprNode, SelectQuery } from '@uwdata/mosaic-sql';
import type { SqlTransform, MarkConfig } from '$lib/types';
import { exactAlias } from '$lib/sql/double-column';
import {
	BAND_SOURCE_COLUMN,
	OTHER_IDS_COLUMN,
	OTHER_VALUES_COLUMN,
	RANK_COLUMN,
	getSelectAliases,
	hasValue,
	noValueLast,
	passthroughSelect,
	rawSql,
	resolveValueAndBand
} from './shared';

// SQL only. Ranks, then filters to the top N or collapses the rest into Other.
// Runs in the database like every category-reducing step, and — unlike a
// client-side pass — ahead of `dense()`, which is what lets it animate.

interface TopNOptions {
	/** Value channel to rank by. Default: the mark's value axis (y, or x for barx). */
	by?: string;
	/** Collapse everything past the cutoff into one Other row per series. */
	includeOthers?: boolean;
}

/**
 * Keep the top `n` categories by value.
 *
 * `n` may be a getter — `topN(() => count)` — read each time the query is
 * assembled. That is what lets a changing count animate: `topN(count)` with a
 * different number is a different transform, and a mark handed different
 * transforms is rebuilt, which throws away the bars on screen. A getter keeps the
 * transform, and the mark re-queries when what it reads changes, the way it does
 * for `limit`.
 */
export function topN(n: number | (() => number), options: TopNOptions = {}): SqlTransform {
	return topNSQL(n, options);
}

/** Warned once per page: topN's Other on a line or an area. */
let warnedSeriesOther = false;

/** Warned once per page: topN on a line or an area with no series. */
let warnedPathNoSeries = false;

/**
 * topN on a line or an area (MarkConfig.rankedSeries): the top `n` SERIES,
 * each whole, ranked by its total across the bins of `by` (the value channel
 * by default). A line's series is in `stroke` or `by`, which the bar path's
 * `fill` lookup never saw, and an area's band is its x bins: ranking rows or
 * bins kept points, not lines.
 *
 * The total is a SUM over the series' rows, whatever the channel aggregates:
 * natural for a count or a sum. For a mean it favours a series covering more
 * bins over one with higher means; `by` names another channel to rank by.
 * NaN (a mean over no rows) is left out of it. Ties break on the series id,
 * so every read of the same rows (base table, preagg) keeps the same series.
 *
 * Faceted, the series are ranked across every facet together: the same n in
 * each facet, as one legend names them. A kept series with no data in a facet
 * is a line at zero there.
 *
 * Publishes no rank column: a path has no band axis to order, and a padded
 * row's NaN rank must not reach any ordering. `dense()` pads the series left
 * out as gaps, so no line at zero stands in for them. `includeOthers` is not
 * supported here: an Other line would need an id reserved in the series' dim.
 */
function topSeries(
	query: SelectQuery,
	aliases: string[],
	n: number,
	series: string,
	options: TopNOptions,
	config: MarkConfig | undefined
): SelectQuery {
	if (options.includeOthers && !warnedSeriesOther) {
		warnedSeriesOther = true;
		console.warn(
			'fjader: topN({ includeOthers }) on a line or an area keeps the top series without an Other line.'
		);
	}
	const { by } = resolveValueAndBand(aliases, options, config, 'topN');
	const total = sqlTag`SUM(${column(by)}) FILTER (WHERE ${hasValue(column(by))}) OVER (PARTITION BY ${column(series)})`;
	const totals = Query.from({ __topn_base: query }).select({
		...passthroughSelect(aliases),
		__dplot_topn_total: total
	});
	const ranked = Query.from({ __topn_totals: totals }).select({
		...passthroughSelect(aliases),
		__dplot_topn_series_rank: sqlTag`DENSE_RANK() OVER (ORDER BY "__dplot_topn_total" DESC NULLS LAST, ${column(series)})`
	});
	return Query.from({ __topn: ranked })
		.select(passthroughSelect(aliases))
		.where(sqlTag`"__dplot_topn_series_rank" <= ${n}`) as SelectQuery;
}

/** topN also needs the series (fill) channel, when present in the select list. */
function resolveTopNColumns(
	aliases: string[],
	options: TopNOptions,
	config: MarkConfig | undefined
): { by: string; band: string; series: string | null } {
	const { by, band } = resolveValueAndBand(aliases, options, config, 'topN');
	const fill = config?.fill;
	const series = typeof fill === 'string' && aliases.includes(fill) ? fill : null;
	return { by, band, series };
}

function topNSQL(count: number | (() => number), options: TopNOptions): SqlTransform {
	const current = typeof count === 'number' ? () => count : count;
	return {
		stage: 'sql',
		type: 'topN',
		baseN: current,
		// A getter, so it states the authored count as it is now — and so reading
		// it from a reactive context tracks whatever a getter count reads.
		get spec() {
			return {
				transform: 'topN',
				n: current(),
				...(options.by ? { by: options.by } : {}),
				...(options.includeOthers ? { includeOthers: true } : {})
			};
		},
		// The count as apply reads it, an override included.
		paramKey(config?: MarkConfig) {
			const baseN = current();
			return String(config?.getParam ? config.getParam('topN.n', baseN) : baseN);
		},
		apply(query: SelectQuery, config?: MarkConfig) {
			// Read once per query: every use below must agree on it.
			// ChartConfig param override ('topN.n') takes precedence while base matches.
			const baseN = current();
			const n = config?.getParam ? config.getParam('topN.n', baseN) : baseN;
			const aliases = getSelectAliases(query);
			const ranked = config?.rankedSeries;
			if (ranked && aliases.includes(ranked)) {
				return topSeries(query, aliases, n, ranked, options, config);
			}
			if (config?.path) {
				// A line or an area with no series: ranking its rows or bins keeps n
				// points or n spikes, which is no top n of anything.
				if (!warnedPathNoSeries) {
					warnedPathNoSeries = true;
					console.warn(
						'fjader: topN on a line or an area with no series (stroke, by or fill) keeps every row: there is no series to rank.'
					);
				}
				return query;
			}
			const { by, band, series } = resolveTopNColumns(aliases, options, config);

			let rankedRows: SelectQuery;
			if (series) {
				// Grouped: rank CATEGORIES by their total across every series, so
				// every row of a category shares its rank.
				//
				// Published as a column like the simple path, and for the same two
				// reasons. The axis reads its order from it — row order does not
				// survive the stack wrapping this. And a padded row from `dense()`
				// is kept off the axis by its rank being NaN, which only works if
				// there is a rank to be NaN.
				//
				// DENSE_RANK over (total, band) so a tie still yields exactly n
				// categories, deterministically.
				//
				// A cell with no value is left out of its category's total, and a
				// category with no value at all ranks last (hasValue): it has
				// nothing to be in the top n by, and is on the axis, or in Other,
				// only where n reaches it.
				const totals = Query.from({ __topn_base: query }).select({
					...passthroughSelect(aliases),
					__dplot_topn_total: sqlTag`SUM(${column(by)}) FILTER (WHERE ${hasValue(column(by))}) OVER (PARTITION BY ${column(band)})`
				});
				rankedRows = Query.from({ __topn_totals: totals }).select({
					...passthroughSelect(aliases),
					[RANK_COLUMN]: sqlTag`DENSE_RANK() OVER (ORDER BY ${noValueLast(column('__dplot_topn_total'))}, "__dplot_topn_total" DESC, ${column(band)})`
				});
			} else {
				// Simple: rank rows by value, ties broken on the band, as the grouped
				// path above and rank() do. Without it the top n among equal values is
				// whichever rows the window sees first, so two reads of the same data
				// (base and preagg, before and after a window move) could disagree and
				// a category swap in and out of the top and Other on an update.
				// A row with no value ranks last, as a category does above.
				rankedRows = Query.from({ __topn_base: query }).select({
					...passthroughSelect(aliases),
					[RANK_COLUMN]: sqlTag`ROW_NUMBER() OVER (ORDER BY ${noValueLast(column(by))}, ${column(by)} DESC, ${column(band)})`
				});
			}

			// The rank stays in the output, and that is the whole mechanism: the
			// band axis reads it as a VALUE instead of inferring the ranking from
			// the order the rows happen to arrive in.
			//
			// An earlier attempt ordered the rows instead (`40e4132`). It could
			// not work, and the reason generalises: a bar mark stacks by default,
			// so this query is immediately wrapped by stackSQL, and an ORDER BY in
			// a subquery does not bind the outer query — which here is a window
			// PARTITIONed by the band column, so the surviving order was the
			// window operator's, keyed by dim id. That commit's claim that
			// "connected marks keep their x-ordering as that secondary key" was
			// wrong too: ranks are unique, so a secondary key never fires.
			//
			// A value survives all of it. stackSQL projects
			// passthroughSelect(getSelectAliases(query)), so it carries this
			// column through without knowing it exists, and the same holds for any
			// future wrapping transform.
			//
			// The `__dplot_` prefix is load-bearing: #writeTooltipTable filters
			// exactly that prefix, so the rank cannot leak into a tooltip.
			//
			// Not densified here. Keeping a row for every category is not topN's
			// business — an ordinary bar chart under a crossfilter loses rows the
			// same way, when a category filters down to nothing and drops out of
			// the GROUP BY. `dense()` does it for both, and runs after this.
			const otherId = config?.identity?.[band]?.otherId;
			if (options.includeOthers && otherId != null) {
				return collapseIntoOther(rankedRows, aliases, { n, by, band, series, otherId, config });
			}
			// No reserved id yet — identity setup reserves it asynchronously — so
			// there is nothing to call Other, and the rows past the cutoff are
			// simply left out, as the JS path does. The query is rebuilt once the id
			// exists.
			return Query.from({ __topn: rankedRows })
				.select({ ...passthroughSelect(aliases), [RANK_COLUMN]: column(RANK_COLUMN) })
				.where(sqlTag`${column(RANK_COLUMN)} <= ${n}`);
		},
		describe() {
			return `Top ${current()}${options.includeOthers ? ' + Other' : ''} (SQL)`;
		}
	};
}

/**
 * Everything ranked past `n` becomes one Other row per remaining group key.
 *
 * Two steps. BUCKET relabels a row past the cutoff — its band becomes the
 * reserved id and its rank n + 1, so Other sorts after every real category.
 * COLLAPSE groups by the band and every other group key (a series, a facet),
 * so Other gets one row per series:
 *
 * | channel | top row | Other row |
 * |---|---|---|
 * | band, or an id from the band's own dim | itself | the reserved id |
 * | another group key | itself | itself |
 * | the value ranked by, and its exact twin | itself | summed |
 * | anything else | itself | 0 |
 * | rank | itself | n + 1 |
 *
 * An id from the band's own dim — colour by category — gets the reserved id so
 * Other is coloured as Other. The JS path gives it 0, which is category 0's
 * colour; that is its bug and not copied here.
 *
 * The reserved id can be a REAL category ("Other" in the data: the reservation
 * reuses it). If that category makes the cut, bucketing gives its row and the
 * excluded rows the same band, and the GROUP BY folds them — summed value, its
 * own values elsewhere, its own rank via MIN. No special case.
 */
function collapseIntoOther(
	ranked: SelectQuery,
	aliases: string[],
	o: {
		n: number;
		by: string;
		band: string;
		series: string | null;
		otherId: number;
		config: MarkConfig | undefined;
	}
): SelectQuery {
	const { n, by, band, otherId } = o;
	const rank = column(RANK_COLUMN);
	const kept = sqlTag`${rank} <= ${n}`;
	const identity = o.config?.identity;
	const bandDim = identity?.[band]?.dim;
	const sameAsBand = (alias: string) =>
		alias === band || (!!bandDim && identity?.[alias]?.dim === bandDim);
	const groupKeys = o.config?.groupKeys ?? (o.series ? [o.series] : []);
	const isKey = (alias: string) => sameAsBand(alias) || groupKeys.includes(alias);
	// The same measure as a DOUBLE, for a tooltip (sql/double-column.ts).
	const exactBy = exactAlias(by);
	const isValue = (alias: string) => alias === by || alias === exactBy;

	const bucket: Record<string, ExprNode> = {};
	for (const alias of aliases) {
		const col = column(alias);
		if (sameAsBand(alias)) {
			bucket[alias] = sqlTag`CASE WHEN ${kept} THEN ${col} ELSE ${otherId} END` as ExprNode;
		} else if (isKey(alias) || isValue(alias)) {
			bucket[alias] = col;
		} else {
			bucket[alias] = sqlTag`CASE WHEN ${kept} THEN ${col} END` as ExprNode;
		}
	}
	bucket[RANK_COLUMN] = sqlTag`CASE WHEN ${kept} THEN ${rank} ELSE ${n + 1} END` as ExprNode;
	// The band column is rewritten to the Other id above, so the category each
	// folded row came from is carried beside it for the member lists.
	bucket[BAND_SOURCE_COLUMN] = column(band);
	const bucketed = Query.from({ __topn_ranked: ranked }).select(bucket);

	// PER MEMBER first: one row per group key and folded category. A grouped mark
	// already has one row per (category, series), so this changes nothing there;
	// an ungrouped one (raw rows, no groupKeys) would otherwise list one entry per
	// RAW ROW past the cutoff — ids repeated, and a list that grows with the table
	// rather than the field. Every aggregate below (SUM, MAX, MIN) gives the same
	// answer over these rows as over the raw ones, so Other's values are unchanged.
	//
	// The value sums what has a value: a member with none (it ranks last, so it
	// is in Other whenever anything is) would turn Other's bar into NaN. Where
	// nothing summed has a value the result is what the rows hold, by MAX: the
	// NaN of the mark's own read, the NULL of a read without the casts.
	const valuedSum = (col: ExprNode) =>
		sqlTag`COALESCE(SUM(${col}) FILTER (WHERE ${hasValue(col)}), MAX(${col}))` as ExprNode;
	const src = column(BAND_SOURCE_COLUMN);
	const member: Record<string, ExprNode> = {};
	const memberKeys: ExprNode[] = [src];
	for (const alias of aliases) {
		const col = column(alias);
		if (isKey(alias)) {
			member[alias] = col;
			memberKeys.push(col);
		} else if (isValue(alias)) {
			// Not cast yet: members are summed again below, at full precision.
			// A member with no value keeps what its rows hold (the MAX), for the
			// step below to pass on.
			member[alias] = valuedSum(col);
		} else {
			member[alias] = sqlTag`MAX(${col})` as ExprNode;
		}
	}
	member[RANK_COLUMN] = sqlTag`MIN(${rank})` as ExprNode;
	member[BAND_SOURCE_COLUMN] = src;
	const members = Query.from({ __topn_bucketed: bucketed })
		.select(member)
		.groupby(...memberKeys);

	const collapse: Record<string, ExprNode> = {};
	const keys: ExprNode[] = [];
	for (const alias of aliases) {
		const col = column(alias);
		if (isKey(alias)) {
			collapse[alias] = col;
			keys.push(col);
		} else if (isValue(alias)) {
			collapse[alias] =
				sqlTag`CAST(${valuedSum(col)} AS ${rawSql(alias === by ? 'REAL' : 'DOUBLE')})`;
		} else {
			collapse[alias] = sqlTag`COALESCE(MAX(${col}), 0)` as ExprNode;
		}
	}
	collapse[RANK_COLUMN] = sqlTag`MIN(${rank})` as ExprNode;
	// Other's members, from the rows the bucket step moved past the cutoff (their
	// rank is n + 1 there): one entry per folded category, from the step above. A
	// kept row's group has none, so its lists are NULL. Cast so they arrive as
	// Int32Array and Float64Array children: ids are REAL in the channel, and a
	// COUNT measure is BIGINT, which would arrive as BigInt64Array.
	const past = sqlTag`${rank} > ${n}`;
	collapse[OTHER_IDS_COLUMN] =
		sqlTag`list(CAST(${src} AS INTEGER) ORDER BY ${src}) FILTER (WHERE ${past})` as ExprNode;
	// A member with no value adds nothing to the bucket: 0 in its list, which
	// is added up to split Other's bar.
	collapse[OTHER_VALUES_COLUMN] =
		sqlTag`list(CASE WHEN ${hasValue(column(by))} THEN CAST(${column(by)} AS DOUBLE) ELSE 0 END ORDER BY ${src}) FILTER (WHERE ${past})` as ExprNode;
	return Query.from({ __topn_members: members })
		.select(collapse)
		.groupby(...keys);
}
