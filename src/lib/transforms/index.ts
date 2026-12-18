/**
 * Transform Pipeline for Mosaic-based visualizations
 *
 * Transforms are divided into two stages:
 * - SQL: Modify the Query AST (WHERE, HAVING, LIMIT, ORDER BY, CTE wrapping)
 * - JS: Process data via the DataAccessor interface (zero-copy on Arrow data)
 */

import { Query, column, sql as sqlTag } from '@uwdata/mosaic-sql';
import type { ExprNode, SelectQuery } from '@uwdata/mosaic-sql';
import type {
	BinPadding,
	BinWindow,
	NumericBinPadding,
	TimeBinPadding,
	ChannelIdentity,
	SqlTransform,
	JsTransform,
	Transform,
	MarkConfig,
	NormalizedSortConfig,
	ScaleMap
} from '$lib/types';
import type { DataAccessor } from '$lib/data/DataAccessor';
import {
	binEdgeAlias,
	binEdgeChannel,
	binEdgeExactSQL,
	binEdgeSQL,
	binKeySQL,
	isBinEdgeColumn,
	numericBinEdgeSQL
} from '$lib/sql/bin';
import { isWindowTimeColumn, windowTimeChannel } from '$lib/sql/window-time';
import { valueAxisOf } from './value-axis';

// =============================================================================
// SQL TRANSFORMS (Query Modifiers)
// =============================================================================

export function filter(condition: ExprNode): SqlTransform {
	return {
		stage: 'sql',
		type: 'filter',
		spec: { transform: 'filter', condition: condition.toString() },
		where: condition,
		apply(query: SelectQuery) {
			return query.where(condition);
		},
		describe() {
			return `Filter: ${condition.toString()}`;
		}
	};
}

export function having(condition: ExprNode): SqlTransform {
	return {
		stage: 'sql',
		type: 'having',
		spec: { transform: 'having', condition: condition.toString() },
		apply(query: SelectQuery) {
			return query.having(condition);
		},
		describe() {
			return `Having: ${condition.toString()}`;
		}
	};
}

export function limit(n: number): SqlTransform {
	return {
		stage: 'sql',
		type: 'limit',
		spec: { transform: 'limit', value: n },
		apply(query: SelectQuery) {
			return query.limit(n);
		},
		describe() {
			return `Limit: ${n}`;
		}
	};
}

export function orderby(...expressions: ExprNode[]): SqlTransform {
	return {
		stage: 'sql',
		type: 'orderby',
		spec: { transform: 'orderby', fields: expressions.map((e) => e.toString()) },
		apply(query: SelectQuery) {
			return query.orderby(...expressions);
		},
		describe() {
			return `Order by: ${expressions.map((e) => e.toString()).join(', ')}`;
		}
	};
}

// =============================================================================
// JS TRANSFORMS (DataAccessor → DataAccessor)
// =============================================================================

// -----------------------------------------------------------------------------
// topN — filter to top N categories by aggregate value
//
// SQL only. Ranks, then filters to the top N or collapses the rest into Other.
// Runs in the database like every category-reducing step, and — unlike a
// client-side pass — ahead of `dense()`, which is what lets it animate.
// -----------------------------------------------------------------------------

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

/** Output aliases of a SelectQuery (the column names its result exposes). */
function getSelectAliases(query: SelectQuery): string[] {
	return query._select.map((s) => s.alias).filter(Boolean);
}

/** Build a passthrough select: all aliases as column refs. */
function passthroughSelect(aliases: string[]): Record<string, ExprNode> {
	const sel: Record<string, ExprNode> = {};
	for (const a of aliases) sel[a] = column(a);
	return sel;
}

/**
 * Resolve the value/band aliases for a channel-aware SQL transform from the
 * mark config, validated against the query's own select list. Mirrors the
 * JS path: the value axis is the mark's (value-axis.ts): y for vertical
 * marks, x for horizontal ones, bars by type and other marks by scale; the
 * mark lifecycle has already resolved y → y2 etc. for extent-based marks.
 * Shared by topN and normalize — the two transforms that need "which
 * channel is the measure, which is the group".
 */
function resolveValueAndBand(
	aliases: string[],
	options: { by?: string },
	config: MarkConfig | undefined,
	transformName: string
): { by: string; band: string } {
	const isHorizontal = valueAxisOf(config) === 'x';
	const by = options.by ?? (isHorizontal ? config?.x : config?.y);
	const band = isHorizontal ? config?.y : config?.x;

	if (!by || !aliases.includes(by)) {
		throw new Error(
			`${transformName}: value column "${by ?? '(none)'}" not in query select [${aliases.join(', ')}].` +
				CONSTANT_CHANNEL_HINT
		);
	}
	if (!band || !aliases.includes(band)) {
		throw new Error(
			`${transformName}: band column "${band ?? '(none)'}" not in query select [${aliases.join(', ')}].` +
				CONSTANT_CHANNEL_HINT
		);
	}
	return { by, band };
}

/** A resolved channel missing from the query select is usually a constant
 *  (e.g. x={1}) — constants are injected client-side after the query runs,
 *  so a SQL transform can never see them. Force the JS fallback instead. */
const CONSTANT_CHANNEL_HINT =
	" If this channel is a constant (a plain number prop), pass { engine: 'js' } — SQL transforms run before constants are injected.";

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

/**
 * The column a ranking transform uses to tell the band axis what its ranking
 * was: topN's, and the `sort` prop's through `rank()`. One column, so the axis
 * has one reader whichever transform ranked; when both run, `rank()` runs last
 * and its order wins while topN's membership stands.
 *
 * Display order is a property of the DATA, not of the order rows arrive in.
 * Row order is not preserved through a wrapping subquery, and it is also
 * already spoken for: a connected mark needs rows ordered by x to draw its
 * polyline, and `domain-registration.ts` says as much where it declines to
 * treat row order as a sort order. Carrying the rank as a value lets both
 * consumers have what they need at once.
 *
 * `__dplot_`-prefixed so #writeTooltipTable's existing filter hides it, like
 * the identity index columns in the same result.
 */
export const RANK_COLUMN = '__dplot_rank';

/**
 * The Other row's members: the ids of the categories folded into it, and each
 * one's measure, as two aligned lists ordered by id. NULL on every other row.
 *
 * Returned by the query rather than worked out on the client, because only the
 * query knows exactly what Other summed: under every filter the chart receives,
 * NULL (`-1`) included when it was folded. Clicking Other selects these, and
 * its selected share is computed from them.
 *
 * `__dplot_`-prefixed, like the rank, so tooltips never show them; and the SQL
 * tooltip table leaves out every `OTHER_MEMBER_PREFIX` column, so a hover never
 * ships them back.
 */
export const OTHER_MEMBER_PREFIX = '__dplot_other_';
export const OTHER_IDS_COLUMN = `${OTHER_MEMBER_PREFIX}ids`;
export const OTHER_VALUES_COLUMN = `${OTHER_MEMBER_PREFIX}values`;

/**
 * `sql` without Other's member lists, for tables queried on every hover. A
 * COLUMNS filter rather than EXCLUDE, which errors on a column that is absent,
 * as it is on every mark without an Other bucket.
 *
 * The `lambda c:` form, not `c ->`: DuckDB deprecated the arrow lambda in 1.3,
 * and every SQL tooltip table goes through this, so an upgrade dropping it would
 * break tooltips on every mark. Both DuckDB-WASM 1.30 (DuckDB 1.3.2) and the
 * DuckDB the tests run accept it.
 */
export function withoutOtherMembers(sql: string): string {
	return `SELECT COLUMNS(lambda c: NOT starts_with(c, '${OTHER_MEMBER_PREFIX}')) FROM (${sql})`;
}

/** The original band id, carried through bucketing, which rewrites the band column. */
const BAND_SOURCE_COLUMN = '__dplot_band_src';

/** The facet channel of a faceted mark's query: a crossed key that is not a series. */
const FACET_CHANNEL = '__facet';

/** The channels that place a row (query-builder's isPositionalChannel). */
const POSITIONAL_MEASURES = new Set(['x', 'x1', 'x2', 'y', 'y1', 'y2']);

/**
 * The channels of a padded result that hold measures: what `densify` pads
 * with a value (0, or NaN for a gap), as opposed to the bins, the band, the
 * crossed keys and the id, member and rank columns it fills by other rules.
 */
function measureAliases(aliases: string[], plan: DensePlan): string[] {
	const binned = new Set((plan.bins ?? []).map(([channel]) => channel));
	const crossed = new Set(plan.cross.map(([key]) => key));
	return aliases.filter(
		(alias) =>
			!binned.has(alias) &&
			alias !== plan.band &&
			!crossed.has(alias) &&
			alias !== RANK_COLUMN &&
			!alias.startsWith(OTHER_MEMBER_PREFIX) &&
			// A window's exact order value: a date, not a measure.
			!isWindowTimeColumn(alias) &&
			!plan.identity[alias]
	);
}

/**
 * Leave out the absent series when it is empty (MarkConfig.absentSeriesGap).
 *
 * Padding crosses each series key with its dim's ids and -1, the id of a value
 * the dim does not hold (a NULL series, or one not folded in yet). When no row
 * carries it, that series is zero in every bin: on a bar chart nothing, on a
 * line chart a line along the baseline that no legend names. Its measures
 * become NaN, which a path breaks on.
 *
 * Decided from the VALUES, zero in every bin of the series (per facet), not
 * from which rows the join added: a preagg table holds its padding rows as
 * rows like any other, and a read of one must give what a read of the base
 * table gives. A series -1 with data keeps it. A window over the padded
 * result, which is bins × series: bounded by the padding row limit.
 *
 * -1 is still crossed in, always, so the number of series per bin does not
 * change with the data: the row layout stays what it was.
 *
 * Only the positional measures, which decide whether a point is drawn: a
 * colour or a size is left as it is.
 *
 * WITHIN THE WINDOW. With windowed padding the result holds the window's bins
 * only, so "empty" is "empty in the bins returned": an absent series with data
 * outside the window is left out until a pan brings its data in, where a
 * series of the dim that is zero in the window draws along the baseline.
 */
function hideEmptyAbsentSeries(
	padded: SelectQuery,
	aliases: string[],
	plan: DensePlan,
	gaps: readonly string[]
): SelectQuery {
	const series = plan.cross.map(([key]) => key).filter((key) => key !== FACET_CHANNEL);
	// A gap channel is already NaN wherever the series has no data.
	const zeroed = measureAliases(aliases, plan).filter(
		(alias) => POSITIONAL_MEASURES.has(alias) && !gaps.includes(alias)
	);
	if (series.length === 0 || zeroed.length === 0) return padded;
	const absent = series.map((key) => `${column(key)} = -1`).join(' OR ');
	const partition = plan.cross.map(([key]) => `${column(key)}`).join(', ');
	const select: Record<string, ExprNode> = {};
	for (const alias of aliases) {
		select[alias] = zeroed.includes(alias)
			? (rawSql(
					`CASE WHEN (${absent}) AND MAX(ABS(${column(alias)})) OVER (PARTITION BY ${partition}) = 0 ` +
						`THEN 'NaN'::REAL ELSE ${column(alias)} END`
				) as ExprNode)
			: (column(alias) as ExprNode);
	}
	return Query.from({ __padded: padded }).select(select) as SelectQuery;
}

/**
 * Give every category in the dim a row, at zero past the cutoff.
 *
 * This is what makes a departing category animate instead of disappearing: it
 * still has a row, its measure runs to 0, and enter/leave becomes an ordinary
 * value change on a channel that already exists — which is what the animation
 * contract says it should be.
 *
 * **The cutoff stays INSIDE the join.** The join restores ROWS, not VALUES, so
 * an excluded category comes back at 0 rather than at its real aggregate. That
 * is what makes a leaving bar shrink to nothing, and it is also why
 * `includeOthers` cannot double-count: Other carries the sum, and the
 * categories folded into it carry zero.
 *
 * Column rules, and each one is load-bearing:
 * - the band channel becomes `d.id`, so it is present for every category;
 * - a channel carrying a category id from the SAME dim as the band is filled
 *   from the dim, because its value is that category's own id — which is what
 *   keeps a departing bar its colour while it shrinks;
 * - another group key (a series, a facet) is enumerated from its own dim, so a
 *   missing PAIR is padded too, under its real id;
 * - a category id from another field that is not a key gets -1, the absent
 *   sentinel, never 0, which is a real category;
 * - the rank becomes NaN on every padded row, which is how a topN axis knows
 *   that row is not displayed;
 * - every other channel is COALESCEd to 0, so a padded row has zero extent
 *   rather than a NaN one, which would be discarded rather than shrunk.
 *
 * Written with `sqlTag` because mosaic-sql's SelectQuery has no join — `from()`
 * takes table expressions and a multi-expression `from` is a cross join, which
 * is an INNER semantic and drops precisely the rows this exists to keep. A raw
 * FROM inside a transform's `apply()` body is safe by construction — it is not a
 * channel expression, so nothing downstream tries to analyse it. The unaliased
 * `Query.from(sqlTag...)` form is deliberate, because the object form appends
 * `AS "<key>"` after the ON clause and produces a syntax error.
 *
 * NOT ORDERED HERE. A bar mark stacks by default, so this is wrapped, and a
 * subquery's ORDER BY does not bind the outer query. It publishes `alignment`
 * instead, and the query assembler orders the outermost query by it.
 */
function densify(
	inner: SelectQuery,
	aliases: string[],
	plan: DensePlan,
	window: BinWindow | null = null,
	gaps: readonly string[] = [],
	/** An alias to write the band bin's key under (MarkConfig.padKey), or null. */
	keyAlias: string | null = null,
	/**
	 * The series a path mark's topN ranked (MarkConfig.rankedSeries), or null:
	 * a series of it with no row in the aggregate was left out by the topN, and
	 * is padded as a gap, not as a line at zero.
	 */
	rankedSeries: string | null = null
): SelectQuery {
	const { band, dim, cross, bins } = plan;
	const crossAlias = new Map(cross.map(([key], i) => [key, `k${i}`]));
	const binOf = new Map(bins);
	const select: Record<string, ExprNode> = {};
	for (const alias of aliases) {
		const crossed = crossAlias.get(alias);
		const bin = binOf.get(alias);
		if (alias === keyAlias) {
			// The bin's key itself: what a table keyed by its bin is grouped by.
			select[alias] = rawSql('d.k') as ExprNode;
		} else if (isWindowTimeColumn(alias)) {
			// A window's exact order value (sql/window-time.ts): a date or a
			// timestamp, so never a measure coalesced to 0, which is a type error
			// on one. Beside a channel of the padded time bins it is the bucket's
			// start, `d.k`, for a real row and a padded one alike: a padded bucket
			// stands in the window where its bucket is. Beside any other channel
			// no row is padded along it: as the row has it.
			const of = binOf.get(windowTimeChannel(alias));
			const padded = binOf.get(band);
			select[alias] = (
				of?.kind === 'time' && padded?.kind === 'time' && binKeySQL(of) === binKeySQL(padded)
					? rawSql('d.k')
					: rawSql(`a.${column(alias)}`)
			) as ExprNode;
		} else if (isBinEdgeColumn(alias)) {
			// A time bin's exact edge (sql/bin's BIN_EDGE_PREFIX): of the slot's
			// bucket, real row and padded alike, as the edge beside it. Of
			// another bin than the padded one, no row is padded along it: as the
			// row has it. Never a measure coalesced to 0.
			const of = binOf.get(binEdgeChannel(alias));
			const padded = binOf.get(band);
			select[alias] = (
				of?.kind === 'time' && padded?.kind === 'time' && binKeySQL(of) === binKeySQL(padded)
					? rawSql(binEdgeExactSQL(of, 'd.k'))
					: rawSql(`a.${column(alias)}`)
			) as ExprNode;
		} else if (bin) {
			// Every row's edge from its bin index, real and padded alike, so the
			// edges are the same bits on every update: they are what tells the
			// renderer the row set has not changed (alignmentKey).
			select[alias] = rawSql(binEdgeSQL(bin, 'd.k')) as ExprNode;
		} else if (alias === band) {
			// REAL, as the inner query's id columns are: an INTEGER column would
			// reach the GPU through a copy, and hand the renderer other bits than
			// a preagg read, which keeps the REAL ids.
			select[alias] = rawSql(`CAST(d."id" AS REAL)`) as ExprNode;
		} else if (crossed) {
			// Another group key, enumerated from its own dim: the padded row for a
			// missing (category, series) pair carries that series' real id.
			select[alias] = rawSql(`CAST(${crossed}."id" AS REAL)`) as ExprNode;
		} else if (alias.startsWith(OTHER_MEMBER_PREFIX)) {
			// Other's member lists: NULL on a padded row, as on every row but
			// Other's. Never COALESCEd to 0 like a measure, which is a type error on
			// a list.
			select[alias] = rawSql(`a.${column(alias)}`) as ExprNode;
		} else if (!bins && plan.identity[alias]?.dim === dim) {
			// Same dim as the band, so this channel IS the category — the ordinary
			// "colour the bars by their own category" chart. Its value for a row
			// with no data is not unknown, it is that category's id, so take it
			// from the dim like the band does.
			//
			// This is what keeps a DEPARTING bar its colour. It is still on screen
			// while it shrinks, and a sentinel would turn it grey on the frame its
			// data disappeared — the one frame where the colour matters most.
			select[alias] = rawSql(`CAST(d."id" AS REAL)`) as ExprNode;
		} else if (plan.identity[alias]) {
			// A category id from some OTHER field that is not a group key — an
			// aggregate over ids. There is no correct value for a row with no data,
			// so the absent sentinel it is. Never 0, which is a real category: it
			// would enter the colour scale's domain, shift every palette rank after
			// it, and repaint bars that had not changed.
			select[alias] = sqlTag`COALESCE(a.${column(alias)}, CAST(-1 AS REAL))` as ExprNode;
		} else if (gaps.includes(alias)) {
			// A measure with no value over no rows (a mean, a minimum), on a mark
			// that draws rows as points along a path: a gap, which the path
			// renderers break on. 0 there is a point at zero that no data put there.
			select[alias] = sqlTag`COALESCE(a.${column(alias)}, 'NaN'::REAL)` as ExprNode;
		} else {
			// A measure. 0 is the point: it is what makes a departing bar shrink to
			// nothing rather than vanish.
			select[alias] = sqlTag`COALESCE(a.${column(alias)}, 0)` as ExprNode;
		}
	}
	// Only when a ranking transform actually published one. Most marks have no
	// rank column, and projecting it unconditionally is a binder error.
	//
	// It cannot be left to the loop above either: that coalesces to 0, and 0 is
	// the BEST rank, so every padded row would sort to the front.
	if (aliases.includes(RANK_COLUMN)) {
		// NaN, not NULL and not 0, for a padded row — "returned but not displayed".
		//
		// This is the ONLY thing that keeps a padded row off a topN axis: past the
		// cutoff, a synthetic id another mark reserved, an id from another table
		// sharing the field's dim. All three are rows the join added, and all
		// three get NaN here. It survives to JS because every channel coalesces
		// NULL to NaN: DataAccessor's zero-copy path requires nullCount == 0, and a
		// nullable column would arrive with whatever its values buffer holds —
		// usually 0, the best rank.
		select[RANK_COLUMN] = sqlTag`COALESCE(CAST(a.${column(
			RANK_COLUMN
		)} AS REAL), 'NaN'::REAL)` as ExprNode;
	}

	// Every other group key is crossed in, so a missing PAIR comes back, not only
	// a missing category. Each key's ids get -1 appended: a row whose series is
	// NULL carries -1, and a join over the dim's ids alone would drop it.
	const joins = cross
		.map(
			([key, keyDim], i) =>
				` CROSS JOIN (SELECT "id" FROM ${padIds(plan.identity[key], keyDim)} UNION ALL SELECT -1) AS k${i}`
		)
		.join('');
	const bandBin = binOf.get(band);
	const bandExact = binEdgeAlias(band);
	const bandOn = !bandBin
		? `a.${column(band)} = d."id"`
		: bandBin.kind === 'time' && aliases.includes(bandExact)
			? // By the band's exact edge, not its f32: far from the origin many
				// buckets share an edge's f32. The slot's edge by the same SQL as
				// the row's (from the instant's microseconds, so a bucket of a
				// column WITH TIME ZONE beside a slot's plain TIMESTAMP is the same
				// instant), the same double to the bit (docs/duckdb-upgrade.md).
				`a.${column(bandExact)} = ${binEdgeExactSQL(bandBin, 'd.k')}`
			: binMatch(bandBin, `a.${column(band)}`);
	const on = [bandOn, ...cross.map(([key], i) => `a.${column(key)} = k${i}."id"`)].join(' AND ');
	// A binned axis with a window pads only the window's bins, and the LEFT JOIN
	// from them returns only those: the result is the window.
	const source = bandBin ? binSource(bandBin, window) : `${padIds(plan.identity[band], dim)} AS d`;

	// The series a path's topN left out: padded as gaps in their positional
	// measures, so no line or stack band at zero stands in for them. Decided
	// from the aggregate the padding joins (every row the topN kept), not from
	// the bins returned: a topN mark reads its whole extent before padding
	// (QueryEngine drops its window's source filter), so a series kept but
	// without data in the window stays a line at zero. A preagg table under a
	// topN is never padded (TransformCompiler.padRows), so its reads decide the
	// same. A CTE, read by the join and by this, so the aggregate runs once.
	const rankedAt = rankedSeries ? crossAlias.get(rankedSeries) : undefined;
	if (rankedAt) {
		const kept = `${rankedAt}."id" IN (SELECT ${column(rankedSeries!)} FROM __dense_in)`;
		for (const alias of measureAliases(aliases, plan)) {
			if (!POSITIONAL_MEASURES.has(alias)) continue;
			select[alias] =
				sqlTag`CASE WHEN ${rawSql(kept)} THEN ${select[alias]} ELSE 'NaN'::REAL END` as ExprNode;
		}
		return Query.from(rawSql(`${source}${joins} LEFT JOIN __dense_in AS a ON ${on}`))
			.select(select)
			.with({ __dense_in: inner }) as SelectQuery;
	}
	return Query.from(rawSql(`${source}${joins} LEFT JOIN (${inner}) AS a ON ${on}`)).select(select);
}

/**
 * Every bin, as `d.k`: an index for numeric bins, a bucket start for time
 * buckets. Time buckets come from `time_bucket` itself over the field's
 * extent, so they are exactly the buckets the query's own expression makes,
 * months and years included, which are not a fixed width.
 */
function binSource(bin: BinPadding, window: BinWindow | null = null): string {
	if (bin.kind === 'number') {
		const [k0, k1] = numericWindowBins(bin, window);
		return `range(${k0}, ${k1 + 1}) AS d(k)`;
	}
	const [lo, hi] = timeWindowMs(bin, window);
	const first = `time_bucket(${bin.interval}, epoch_ms(${lo}))`;
	const last = `time_bucket(${bin.interval}, epoch_ms(${hi}))`;
	return `range(${first}, ${last} + ${bin.interval}, ${bin.interval}) AS d(k)`;
}

/**
 * The first and last numeric bin index a window touches, clipped to the bins
 * that exist. Bin k spans [min + alpha·k, min + alpha·(k + 1)); no window: all.
 */
function numericWindowBins(bin: NumericBinPadding, window: BinWindow | null): [number, number] {
	const last = bin.count - 1;
	if (!window) return [0, last];
	const clamp = (k: number) => Math.min(last, Math.max(0, k));
	const k0 = clamp(Math.floor((window[0] - bin.min) / bin.alpha));
	const k1 = clamp(Math.ceil((window[1] - bin.min) / bin.alpha) - 1);
	return [k0, Math.max(k0, k1)];
}

/**
 * A time window clipped to the field's extent, in whole ms: the bucket of each
 * end is taken in SQL (`time_bucket`), so months and years stay exact.
 */
function timeWindowMs(bin: TimeBinPadding, window: BinWindow | null): [number, number] {
	if (!window) return [Math.round(bin.minMs), Math.round(bin.maxMs)];
	const lo = Math.max(bin.minMs, Math.min(bin.maxMs, window[0]));
	const hi = Math.max(lo, Math.min(bin.maxMs, window[1]));
	return [Math.round(lo), Math.round(hi)];
}

/**
 * About how many bins a window holds: exact for numeric bins; for time, the
 * extent's estimate scaled to the window (months and years are not a fixed
 * width), plus the two buckets an end can straddle. What the row limit is
 * checked against, and so what a path's bin cap must bound (windowPaddedBins).
 */
export function windowBinCount(bin: BinPadding, window: BinWindow | null): number {
	if (!window) return bin.count;
	if (bin.kind === 'number') {
		const [k0, k1] = numericWindowBins(bin, window);
		return k1 - k0 + 1;
	}
	const span = bin.maxMs - bin.minMs;
	if (!(span > 0)) return bin.count;
	const [lo, hi] = timeWindowMs(bin, window);
	return Math.min(bin.count, Math.ceil((bin.count * (hi - lo)) / span) + 2);
}

/**
 * The bins a window is on: x's when x is binned (a mark binned on both axes
 * windows x), else the only binned axis's.
 */
function windowedBin(bins: Record<string, BinPadding>): BinPadding | undefined {
	return bins.x1 ?? bins.x2 ?? bins.x ?? Object.values(bins)[0];
}

/**
 * A row filter on the bin source for a base read over a window: aggregate only
 * the rows the window's bins can hold, rather than every row of the extent and
 * then drop the rest at the padding's join. One bin WIDER than the window on
 * each side, so no row of a window's bin is cut by rounding at an edge; the
 * LEFT JOIN from the window's bins drops the extra bins anyway. Snapped with
 * the padding's own arithmetic (index for numeric, `time_bucket` for time).
 *
 * Base reads only: a preagg table holds bins, not the source column (its reads
 * keep the window's bins at the padding instead). Null without a window or
 * bins.
 */
export function binWindowSourceFilter(
	bins: Record<string, BinPadding> | null | undefined,
	window: BinWindow | null | undefined
): ExprNode | null {
	if (!bins || !window) return null;
	const bin = windowedBin(bins);
	if (!bin) return null;
	if (bin.kind === 'number') {
		const [k0, k1] = numericWindowBins(bin, window);
		const lo = numericBinEdgeSQL(bin.min, bin.alpha, 0, String(k0 - 1));
		const hi = numericBinEdgeSQL(bin.min, bin.alpha, 0, String(k1 + 2));
		return rawSql(`(${bin.source} >= ${lo} AND ${bin.source} < ${hi})`) as ExprNode;
	}
	const [lo, hi] = timeWindowMs(bin, window);
	const first = `time_bucket(${bin.interval}, epoch_ms(${lo})) - ${bin.interval}`;
	const last = `time_bucket(${bin.interval}, epoch_ms(${hi})) + (${bin.interval}) * 2`;
	return rawSql(`(${bin.source} >= ${first} AND ${bin.source} < ${last})`) as ExprNode;
}

/**
 * Keep a padded table's rows to the window's bins: `edge` is the row's bin
 * edge as the table holds it. Numeric bins by index, recovered from the edge
 * as binMatch does; time bins by the edges of the window's first and last
 * buckets, computed by the same expression as the rows', so the REALs compare
 * exactly.
 */
function binWindowFilter(
	bin: BinPadding,
	edge: string,
	window: BinWindow,
	/** The row's exact edge (sql/bin's BIN_EDGE_PREFIX), where the table's read has it. */
	exactEdge: string | null = null
): string {
	if (bin.kind === 'number') {
		const [k0, k1] = numericWindowBins(bin, window);
		const k = `round((CAST(${edge} AS DOUBLE) - ${sqlNumber(bin.min)}) / ${sqlNumber(bin.alpha)} - ${bin.offset})`;
		return `${k} BETWEEN ${k0} AND ${k1}`;
	}
	const [lo, hi] = timeWindowMs(bin, window);
	const firstBucket = `time_bucket(${bin.interval}, epoch_ms(${lo}))`;
	const lastBucket = `time_bucket(${bin.interval}, epoch_ms(${hi}))`;
	if (exactEdge) {
		// By the exact edges: far from the origin the buckets either side of
		// the window share its ends' f32, and would be kept with it.
		return `${exactEdge} BETWEEN ${binEdgeExactSQL(bin, firstBucket)} AND ${binEdgeExactSQL(bin, lastBucket)}`;
	}
	return `${edge} BETWEEN ${binEdgeSQL(bin, firstBucket)} AND ${binEdgeSQL(bin, lastBucket)}`;
}

/**
 * A band channel as what to partition by (SQL): the channel, and beside it
 * its exact value where the query carries one. A time bin's edge is an f32
 * of seconds from its scale's origin, which many instants share far from
 * it: its exact edge (sql/bin's BIN_EDGE_PREFIX) tells them apart. Rows that
 * share the exact value share the f32, so the groups only ever split.
 */
function exactBandSql(band: string, aliases: readonly string[]): ExprNode {
	const exact = binEdgeAlias(band);
	return (
		aliases.includes(exact) ? sqlTag`${column(band)}, ${column(exact)}` : column(band)
	) as ExprNode;
}

/**
 * Whether the result row's edge `edge` is bin `d.k`. Numeric bins match by
 * index, recovered from the edge: the edge is a REAL in the result (and in a
 * preagg table), so comparing it to an edge computed here could miss by a
 * rounding. A time edge is computed by the same expression on both sides, so
 * the REALs are equal.
 */
function binMatch(bin: BinPadding, edge: string): string {
	if (bin.kind === 'number') {
		// The offset inside the round: a centre's (0.5) index is round(i + 0.5 − 0.5),
		// where round(i + 0.5) − 0.5 is never a whole k.
		return `round((CAST(${edge} AS DOUBLE) - ${sqlNumber(bin.min)}) / ${sqlNumber(bin.alpha)} - ${bin.offset}) = d.k`;
	}
	return `${edge} = ${binEdgeSQL(bin, 'd.k')}`;
}

/** A JS number as a DOUBLE literal: a bare 0.1 would be read as a DECIMAL. */
function sqlNumber(n: number): string {
	return `CAST(${JSON.stringify(n)} AS DOUBLE)`;
}

/**
 * Most padded rows `dense()` will produce before refusing.
 *
 * The result is band x every other key's dim, so it multiplies. Measured on
 * native DuckDB over a 1M-row fact table: 10k padded rows cost under ~10 ms more
 * than the sparse query, 50k about 50 ms, and 1M (5000 categories x 20 series x
 * 10 facets) over a second. 10k covers a 5000-category topN and 500 categories
 * x 20 series. Past it the mark snaps instead of morphing, which is what it did
 * before any of this existed.
 */
export const DENSE_ROW_LIMIT = 10_000;

interface DensePlan {
	/**
	 * The channel joined against its dim, and that dim. For a binned axis, the
	 * first of its bin channels, and no dim.
	 */
	band: string;
	dim: string;
	/** A binned axis: its bin channels (the band first) and their bins. */
	bins: [string, BinPadding][] | null;
	/** Every other group key with a dim of its own, crossed in: [channel, dim]. */
	cross: [string, string][];
	identity: Record<string, ChannelIdentity>;
}

/**
 * The ids a channel pads from: the real ids its mark's own table holds (the
 * dim's real rows, every table's, before that table's are recorded), and its
 * own Other bucket.
 *
 * The dim spans every table and every mark registering the field. Padding from
 * all of it gave a chart a zero row, and a slot on its axis, for every
 * category only another table has, and for every other mark's Other bucket: a
 * sorted mark with no topN ranked another mark's bucket like a category, and
 * drew an empty "Other" once that mark had reserved it (timing-dependent: it
 * depends on which mark's query ran first). A bucket is a synthetic row
 * (`label` set); the mark's own is `otherId`, which its Other row needs a
 * padding row for. A real category labelled "Other" is a real row.
 */
function padIds(id: ChannelIdentity | undefined, dim: string): string {
	// A mark that drops NULL pads no row for it: its rows were filtered out.
	const notNull = id?.dropNullId != null ? ` AND "id" <> ${id.dropNullId}` : '';
	const real = id?.present
		? `SELECT "id" FROM ${quoteTable(id.present)} WHERE TRUE${notNull}`
		: `SELECT "id" FROM ${quoteTable(dim)} WHERE "label" IS NULL${notNull}`;
	if (id?.otherId == null) return `(${real})`;
	return `(${real} UNION ALL SELECT "id" FROM ${quoteTable(dim)} WHERE "id" = ${id.otherId})`;
}

/**
 * Whether `dense()` applies to a query with these aliases, and how.
 *
 * The one place its conditions live. Refuses — returns null — when padding
 * would make a claim that is false:
 *
 * - **Not grouped.** A raw mark has many rows per category; padding it aligns
 *   nothing. Raw marks show rows of a static file and have nothing to morph.
 * - **Not exactly one dimmed positional axis** among the aliases. A heatmap
 *   would need both, which is the cross product again, and is not built.
 * - **A group key with no dim.** Its values cannot be enumerated, so its
 *   missing combinations cannot be padded; padding it as a measure would
 *   misalign rather than align.
 * - **Too many rows.** See DENSE_ROW_LIMIT.
 */
function densePlan(
	aliases: string[],
	config: MarkConfig | undefined,
	enabled: boolean,
	reported?: Set<string>
): DensePlan | null {
	// Say once, per mark, why a mark that LOOKS like it should morph will not.
	//
	// A refusal is silent on screen: the bars still draw, with the right
	// values, and simply snap between updates instead of travelling. That is
	// the failure this whole line of work is easiest to miss — safer than
	// wrong numbers and much harder to notice — so the reason is stated rather
	// than left to be re-derived from these conditions.
	//
	// Only for a mark that plainly meant to: one dimmed positional axis, and
	// then something else in the way. The silent returns below are the cases
	// where padding was never on the table — a scatter with two continuous
	// axes, a raw ungrouped mark, a mark whose identity has not landed yet —
	// and announcing those would be noise on every chart in the library.
	const say = (reason: string) => {
		if (!reported) return;
		const key = `${config?.table ?? '?'}:${reason}`;
		if (reported.has(key)) return;
		reported.add(key);
		console.info(
			`[dense] ${reason} Categories or bins on this mark will snap between updates ` +
				`rather than morphing, and one leaving will vanish rather than shrink out.`
		);
	};

	if (!enabled) return null;

	// Stated by whoever built the select, because it cannot be recovered from
	// the query by the time this runs: topN has already wrapped it, and the
	// GROUP BY is several levels down.
	const groupKeys = config?.groupKeys;
	if (!groupKeys) return null;

	// A histogram: its bins are enumerable like a dim's ids.
	const binned = binPlan(aliases, groupKeys, config, say);
	if (binned !== undefined) return binned;

	const identity = config?.identity;
	if (!identity) return null;

	const candidates = aliases.filter((ch) => identity[ch]?.positional);
	if (candidates.length !== 1) {
		if (candidates.length > 1) {
			say(
				`${candidates.length} categorical positional axes (${candidates.join(', ')}), and ` +
					`padding is defined for one.`
			);
		}
		return null;
	}
	const band = candidates[0];
	const { dim, size } = identity[band];
	if (!dim || !groupKeys.includes(band)) {
		if (!dim) say(`"${band}" has no dim to join against.`);
		else say(`"${band}" is not a GROUP BY key, so its rows are not one per category.`);
		return null;
	}

	const cross: [string, string][] = [];
	// Padded rows: the band's categories, times each crossed key's ids plus -1.
	let rows = size;
	for (const key of groupKeys) {
		if (key === band || !aliases.includes(key)) continue;
		const keyIdentity = identity[key];
		if (!keyIdentity) {
			say(`the group key "${key}" has no dim, so its missing combinations cannot be enumerated.`);
			return null;
		}
		// A key from the band's own dim is the category again, not a new axis.
		if (keyIdentity.dim === dim) continue;
		cross.push([key, keyIdentity.dim]);
		rows *= keyIdentity.size + 1;
	}
	if (rows > DENSE_ROW_LIMIT) {
		say(
			`padding would produce about ${rows} rows, over the ${DENSE_ROW_LIMIT} limit ` +
				`(${size} categories${cross.length > 0 ? ` across ${cross.length + 1} group keys` : ''}).`
		);
		return null;
	}

	return { band, dim, cross, bins: null, identity };
}

/**
 * What a binned axis's bins are crossed with when padded: every other group
 * key, each with its dim, and the rows that makes per bin (each key's ids plus
 * the absent one). `missing` names a key with no dim, which cannot be
 * enumerated; null before identity setup, when a key that will have a dim has
 * none yet.
 *
 * One derivation for `dense()`'s row limit and for the bound a path mark's
 * lifecycle puts on its bins (`binLimit`), so the two cannot disagree.
 */
export function binCross(
	groupKeys: readonly string[],
	aliases: readonly string[],
	identity: Record<string, ChannelIdentity> | null | undefined,
	binned: ReadonlySet<string>
): { cross: [string, string][]; rowsPerBin: number } | { missing: string } | null {
	const cross: [string, string][] = [];
	let rowsPerBin = 1;
	for (const key of groupKeys) {
		if (binned.has(key) || !aliases.includes(key)) continue;
		if (!identity) return null;
		const keyIdentity = identity[key];
		if (!keyIdentity) return { missing: key };
		cross.push([key, keyIdentity.dim]);
		rowsPerBin *= keyIdentity.size + 1;
	}
	return { cross, rowsPerBin };
}

/**
 * The most bins a binned axis can have and still be padded, with these group
 * keys beside it: the row limit over the rows per bin. Infinity when nothing
 * says (no identity yet, a key with no dim: padding refuses those by itself),
 * and when the cross product alone passes the limit, where no bin count helps.
 */
export function binLimit(
	groupKeys: readonly string[],
	identity: Record<string, ChannelIdentity> | null | undefined,
	binned: ReadonlySet<string>
): number {
	const crossed = binCross(groupKeys, groupKeys, identity, binned);
	if (crossed === null || 'missing' in crossed) return Infinity;
	const limit = Math.floor(DENSE_ROW_LIMIT / crossed.rowsPerBin);
	return limit >= 1 ? limit : Infinity;
}

/**
 * The plan for a binned axis: one row per bin, from the bins `bin()`
 * resolved, crossed with each other group key's ids as for a categorical band.
 * Null with nothing binned. Refuses, saying why, what it cannot enumerate: bins
 * on both axes (a 2D histogram) or beside a categorical axis, a group key with
 * no dim, and too many rows. Silent while identity has not landed for a group
 * key that will get it.
 */
function binPlan(
	aliases: string[],
	groupKeys: string[],
	config: MarkConfig | undefined,
	say: (reason: string) => void
): DensePlan | null | undefined {
	const specs = config?.bins;
	if (!specs) return undefined;
	const bins = aliases
		.filter((ch) => specs[ch] && groupKeys.includes(ch))
		.map((ch) => [ch, specs[ch]] as [string, BinPadding])
		.sort((a, b) => a[1].offset - b[1].offset);
	if (bins.length === 0) return undefined;

	const identity = config?.identity ?? null;
	if (new Set(bins.map(([ch]) => ch[0])).size > 1) {
		say('Bins on both axes (a 2D histogram), and padding is defined for one.');
		return null;
	}
	const categorical = identity ? aliases.filter((ch) => identity[ch]?.positional) : [];
	if (categorical.length > 0) {
		say(`A binned axis beside a categorical one (${categorical.join(', ')}).`);
		return null;
	}

	const binned = new Set(bins.map(([ch]) => ch));
	const window = config?.binWindow ?? null;
	const binCount = windowBinCount(bins[0][1], window);
	const crossed = binCross(groupKeys, aliases, identity, binned);
	// Before identity setup a series has no dim yet; it will.
	if (crossed === null) return null;
	if ('missing' in crossed) {
		say(
			`the group key "${crossed.missing}" has no dim, so its missing combinations cannot be enumerated.`
		);
		return null;
	}
	const { cross } = crossed;
	const rows = binCount * crossed.rowsPerBin;
	if (rows > DENSE_ROW_LIMIT) {
		say(
			`padding would produce about ${rows} rows, over the ${DENSE_ROW_LIMIT} limit ` +
				`(${binCount} bins${window ? ' in the window' : ''}${cross.length > 0 ? ` across ${cross.length + 1} group keys` : ''}).`
		);
		return null;
	}
	return { band: bins[0][0], dim: '', cross, bins, identity: identity ?? {} };
}

/**
 * Most rows `dense()` will produce when it pads a stack's band from the
 * band's own values (`stackBandPlan`). Its own limit, above DENSE_ROW_LIMIT:
 * such a result is drawn as runs and morphs by resampling, so it is not
 * bound by what a grid's row-for-row morph was measured for, and five years
 * of days by ten series (18 250 rows) is an ordinary stacked area. Padding
 * was measured at about 50 ms more than the sparse query at 50 000 rows.
 * Tested IN the query: the rows are the data's distinct band values times
 * its series, which nothing knows before it runs.
 */
export const STACK_BAND_ROW_LIMIT = 50_000;

/** A stack's band padded from its own values: the band, the series, and whether cells are stacks of their own. */
interface StackBandPlan {
	band: string;
	series: string;
	faceted: boolean;
}

/**
 * The channel a stack sums its series by: the mark's series channel
 * (MarkConfig.series: an area's `by` beside a constant fill), else its fill.
 */
function stackSeriesOf(config: MarkConfig | undefined): MarkConfig['fill'] | null {
	return config?.series ?? config?.fill ?? null;
}

/**
 * Whether a STACK's rows are padded from the band's own values, and how.
 *
 * A stack is a running sum over the rows a band value HAS. `dense()` gives a
 * categorical band every series from its dim, and a binned band from its
 * bins; a band grouped on as it is (a date, a number: `x="date"`,
 * `y={sum(…)}`) is neither, so it was not padded at all, and a series with no
 * row at a band value had no vertex there: its band ran straight from its
 * last row to its next and did not sit on the bands under it.
 *
 * So, for a mark that stacks, and only then (an unstacked line has no
 * observation where it has no row, and must not be given one at zero): the
 * band values and the series the AGGREGATE has, crossed. Not the series'
 * dim: a series a filter or a topN left out has no row at all and stays out.
 *
 * Null when it does not apply: no stack, the band or the series not group
 * keys of this select, a band that IS categorical or binned (the other plans'
 * business, refused or not), or another group key in the rows.
 */
function stackBandPlan(
	aliases: string[],
	config: MarkConfig | undefined,
	stack: 'y' | 'x' | null
): StackBandPlan | null {
	if (!stack) return null;
	const groupKeys = config?.groupKeys;
	if (!groupKeys) return null;
	const band = config?.[stack === 'y' ? 'x' : 'y'];
	const series = stackSeriesOf(config);
	if (typeof band !== 'string' || typeof series !== 'string' || band === series) return null;
	if (!aliases.includes(band) || !aliases.includes(series)) return null;
	if (!groupKeys.includes(band) || !groupKeys.includes(series)) return null;
	if (config?.identity?.[band]?.positional) return null;
	const bins = config?.bins;
	if (bins && aliases.some((alias) => bins[alias])) return null;
	for (const key of groupKeys) {
		if (key !== band && key !== series && key !== FACET_CHANNEL && aliases.includes(key))
			return null;
	}
	return { band, series, faceted: aliases.includes(FACET_CHANNEL) };
}

/**
 * `inner` with a row for every (band value, series) it has, within a facet:
 * a missing one's measures 0, so the stack over them is whole.
 *
 * One statement, whichever way the limit goes: the padded rows when there
 * are at most STACK_BAND_ROW_LIMIT of them, `inner`'s own rows otherwise.
 * The aggregate is a materialized CTE, read by both branches and by the
 * count, so it runs once. Keys are matched with IS NOT DISTINCT FROM: a NULL
 * band or series is a value here, and `=` would drop its rows and pad it
 * again beside them.
 *
 * Not ordered here: this plan publishes no alignment, so the rows keep the
 * mark's own order (series, then band) and are read as runs.
 */
function padStackBand(
	inner: SelectQuery,
	aliases: string[],
	plan: StackBandPlan,
	identity: Record<string, ChannelIdentity> | null | undefined
): SelectQuery {
	const band = column(plan.band).toString();
	const series = column(plan.series).toString();
	const facet = plan.faceted ? column(FACET_CHANNEL).toString() : null;
	const seriesDim = identity?.[plan.series]?.dim;
	const select = aliases.map((alias) => {
		const col = column(alias).toString();
		if (alias === plan.band) return `d.${col}`;
		if (alias === plan.series) return `k.${col}`;
		if (alias === FACET_CHANNEL) return `d.${col}`;
		if (alias === RANK_COLUMN) return `COALESCE(CAST(a.${col} AS REAL), 'NaN'::REAL) AS ${col}`;
		// Other's member lists: NULL on a padded row, never 0 (a list).
		if (alias.startsWith(OTHER_MEMBER_PREFIX)) return `a.${col}`;
		// The series again under another channel (a stroke by the same field).
		if (seriesDim && identity?.[alias]?.dim === seriesDim) return `k.${series} AS ${col}`;
		// A category id from another field: no value over no rows, never 0.
		if (identity?.[alias]) return `COALESCE(a.${col}, CAST(-1 AS REAL)) AS ${col}`;
		// A measure: nothing there, so the band has no thickness there.
		return `COALESCE(a.${col}, 0) AS ${col}`;
	});
	const keys = (table: string, key: string) =>
		`(SELECT DISTINCT ${facet ? `${facet}, ` : ''}${key} FROM __dense_in) AS ${table}`;
	const sameCell = facet ? `d.${facet} IS NOT DISTINCT FROM k.${facet}` : 'TRUE';
	const on = [
		`a.${band} IS NOT DISTINCT FROM d.${band}`,
		`a.${series} IS NOT DISTINCT FROM k.${series}`,
		...(facet ? [`a.${facet} IS NOT DISTINCT FROM d.${facet}`] : [])
	].join(' AND ');
	// A cell's rows are its band values times its series: summed over cells.
	const rows = facet
		? `(SELECT COALESCE(SUM(bx.n * bs.n), 0) FROM ` +
			`(SELECT ${facet}, count(*) AS n FROM (SELECT DISTINCT ${facet}, ${band} FROM __dense_in) GROUP BY ${facet}) AS bx ` +
			`JOIN (SELECT ${facet}, count(*) AS n FROM (SELECT DISTINCT ${facet}, ${series} FROM __dense_in) GROUP BY ${facet}) AS bs ` +
			`ON bx.${facet} IS NOT DISTINCT FROM bs.${facet})`
		: `((SELECT count(*) FROM (SELECT DISTINCT ${band} FROM __dense_in)) * ` +
			`(SELECT count(*) FROM (SELECT DISTINCT ${series} FROM __dense_in)))`;
	const fits = `${rows} <= ${STACK_BAND_ROW_LIMIT}`;
	const all = aliases.map((alias) => column(alias).toString()).join(', ');
	const body =
		`WITH __dense_in AS MATERIALIZED (${inner}) ` +
		`SELECT ${select.join(', ')} FROM ${keys('d', band)} JOIN ${keys('k', series)} ON ${sameCell} ` +
		`LEFT JOIN __dense_in AS a ON ${on} WHERE ${fits} ` +
		`UNION ALL SELECT ${all} FROM __dense_in WHERE NOT (${fits})`;
	return Query.from(rawSql(`(${body}) AS __dense_out`)).select(
		Object.fromEntries(aliases.map((alias) => [alias, column(alias)]))
	) as SelectQuery;
}

/**
 * Return a row for every category, not only the ones that survived.
 *
 * Added automatically to any mark with a categorical axis, and the reason it is
 * a default rather than an opt-in is that the alternative is a silent
 * discontinuity: a category filtered down to no rows simply drops out of the
 * GROUP BY, so its bar disappears between one update and the next with nothing
 * to animate and no way for a consumer to tell it apart from a category that
 * was never there.
 *
 * With it, absence is a VALUE — zero — so a bar shrinks to nothing and a
 * returning one grows back, and the row set is the same size and in the same
 * order on every update. That second property is what lets a mark hand its rows
 * to the GPU as an array indexed by category and morph between two of them.
 *
 * With a series or a facet, "every category" means every COMBINATION of group
 * key values, since those are what the rows are. When it refuses and why is
 * `densePlan`.
 *
 * `stack`: the direction of the stack that follows (`withDenseCategories`
 * says). A stack's band that is neither categorical nor binned is then
 * padded from its own values (`stackBandPlan`): for the stack to be whole,
 * not for rows to correspond, so that plan publishes no alignment and holds
 * no preagg table's padding.
 */
export function dense(options: { enabled?: boolean; stack?: 'y' | 'x' | null } = {}): SqlTransform {
	const enabled = options.enabled !== false;
	const stack = options.stack ?? null;
	// Per transform instance, so per mark: a refusal is reported once, not once
	// per query assembled. Both entry points below share it.
	const reported = new Set<string>();
	return {
		stage: 'sql',
		type: 'dense',
		spec: { transform: 'dense', ...(enabled ? {} : { enabled: false }) },
		/**
		 * The band, then every crossed key: the rows are exactly their cross
		 * product. Decided by the same plan `apply()` joins on, so a mark asking
		 * and the query agreeing are one derivation, not two.
		 */
		alignment(aliases: string[], config?: MarkConfig): string[] | null {
			const plan = densePlan(aliases, config, enabled, reported);
			return plan ? [plan.band, ...plan.cross.map(([key]) => key)] : null;
		},
		apply(query: SelectQuery, config?: MarkConfig) {
			// A preagg table built with padRows() below: its rows are already one
			// per category or bin, and only the order is left, which the query's
			// ORDER BY takes from alignment() as for any other read.
			const aliases = getSelectAliases(query);
			const window = config?.binWindow ?? null;
			const gaps = config?.gaps ?? [];
			// On a path, an empty absent series is left out: on either read, so a
			// preagg table's rows give what the base table's give.
			const finish = (padded: SelectQuery, plan: DensePlan | null) =>
				plan && config?.absentSeriesGap
					? hideEmptyAbsentSeries(padded, aliases, plan, gaps)
					: padded;
			if (config?.padded) {
				// Holding every bin of the extent: a window keeps its bins only.
				const plan =
					window || config.absentSeriesGap ? densePlan(aliases, config, enabled, reported) : null;
				const bandBin = window ? plan?.bins?.[0] : undefined;
				if (!bandBin) return finish(query, plan);
				const [alias, bin] = bandBin;
				const exact = binEdgeAlias(alias);
				const windowed = Query.from({ __window: query })
					.select(aliases)
					.where(
						rawSql(
							binWindowFilter(
								bin,
								column(alias).toString(),
								window!,
								aliases.includes(exact) ? column(exact).toString() : null
							)
						)
					) as SelectQuery;
				return finish(windowed, plan);
			}
			const plan = densePlan(aliases, config, enabled, reported);
			if (plan) {
				return finish(
					densify(query, aliases, plan, window, gaps, null, config?.rankedSeries ?? null),
					plan
				);
			}
			// Neither a categorical band nor a binned one. Before a stack, the
			// band's own values: see stackBandPlan.
			const own = enabled ? stackBandPlan(aliases, config, stack) : null;
			return own ? padStackBand(query, aliases, own, config?.identity) : query;
		},
		/**
		 * The rows apply() would add, as the padding of an empty result: the same
		 * join and the same rules for every channel, so a table built with them
		 * holds exactly what padding its reads would have added.
		 */
		padRows(aliases: string[], config?: MarkConfig) {
			// Silent: a table that cannot hold the whole extent's padding is not a
			// snap. Its reads pad themselves (over their window), and say so if
			// they cannot.
			const padKey = config?.padKey ?? null;
			const plan = densePlan(aliases, config, enabled);
			if (!plan) return null;
			// The key is of the bin the padding enumerates, or the rows cannot
			// carry it.
			const bandBin = padKey ? plan.bins?.find(([alias]) => alias === plan.band)?.[1] : null;
			if (padKey && (!bandBin || binKeySQL(bandBin) !== padKey.sql)) return null;
			const all = padKey ? [...aliases, padKey.alias] : aliases;
			const empty = Query.select(
				Object.fromEntries(all.map((alias) => [alias, rawSql('NULL')]))
			).where(rawSql('false')) as SelectQuery;
			return String(densify(empty, all, plan, null, [], padKey?.alias ?? null));
		},
		describe() {
			return 'Dense categories';
		}
	};
}

/**
 * Insert `dense()` where it has to run: after anything that drops categories,
 * before anything that wraps the result.
 *
 * Before a stack in particular. Stacking after densifying is correct — a zero
 * row contributes zero to a cumulative sum — while densifying after stacking
 * would join one row per category onto a result that has one row per category
 * PER SERIES, and collapse the series.
 */
export function withDenseCategories(transforms: Transform[], enabled = true): Transform[] {
	if (!enabled) return transforms;
	if (transforms.some((t) => t.type === 'dense')) return transforms;

	// A SQL stack: a JS one (engine: 'js') runs after the padding like any JS transform.
	const stackAt = transforms.findIndex((t) => t.type === 'stack' && t.stage === 'sql');
	// A binStat divides the padded grid's totals: the padding goes ahead of it
	// (and of a stack after it), with the stack's direction when there is one.
	const statAt = transforms.findIndex(isBinStatTransform);
	if (statAt !== -1 && (stackAt === -1 || statAt < stackAt)) {
		const stack = stackAt === -1 ? null : transforms[stackAt];
		const d = stack ? dense({ stack: stack.spec?.transform === 'stackX' ? 'x' : 'y' }) : dense();
		return [...transforms.slice(0, statAt), d, ...transforms.slice(statAt)];
	}
	if (stackAt === -1) {
		// Ahead of the JS transforms, which then see the padded grid: a smoothing
		// pass (kde) needs every bin, and a JS stack sums a missing row as none,
		// a padded one as zero, the same. SQL precedes JS, so this is the last
		// SQL step.
		const jsAt = transforms.findIndex((t) => t.stage === 'js');
		if (jsAt === -1) return [...transforms, dense()];
		return [...transforms.slice(0, jsAt), dense(), ...transforms.slice(jsAt)];
	}
	// Which way the stack runs: its band is the other axis's channel.
	const direction = transforms[stackAt].spec?.transform === 'stackX' ? 'x' : 'y';
	const d = dense({ stack: direction });
	return [...transforms.slice(0, stackAt), d, ...transforms.slice(stackAt)];
}

// -----------------------------------------------------------------------------
// rank — order a band axis by a measure, published as a column
// -----------------------------------------------------------------------------

/**
 * Rank every category of a band axis by a measure, in the query that draws it.
 *
 * This is what a mark's `sort` prop becomes. It used to be a sidecar: a second
 * query against the unfiltered base table, whose result was handed to the
 * scale as a preferred order. That ranked the whole table while the chart
 * showed a filtered one — a racing bar chart ordered by all-time totals rather
 * than by the step on screen — and it was a second route for display order to
 * reach the axis, beside the one topN already used: a rank column in the
 * result, read by the axis as a value. This is that route, for `sort`.
 *
 * The measure is aggregated per category first, so a category gets one rank
 * however many rows it has. SUM over a grouped query, because a series splits a
 * category across rows and its total is what should rank it. MIN or MAX over an
 * ungrouped one, because those rows are raw values and the extreme is what an
 * ORDER BY would have put first. Ties break on the band id, so the order is
 * deterministic.
 *
 * Runs LAST, after `dense()` and any stack. A padded row is a real category at
 * zero and belongs on a sorted axis exactly as on an unsorted one, so it is
 * ranked with the rest. When topN has already ranked and `dense()` has marked
 * the rows past its cutoff NaN, those stay NaN: rows are partitioned by whether
 * they are displayed and only the displayed partition is re-ranked, so
 * membership stays topN's and order becomes the sort's. An Other bucket ranks
 * last whatever its total; it is a remainder, not a category.
 *
 * `sort` may be a getter, read when the query is assembled, so changing it
 * re-queries instead of rebuilding the mark — the contract `topN(() => k)` set.
 * With no sort, or on an axis that carries no identity (a continuous x on a
 * line, or an axis whose dim has not arrived), the query passes through
 * untouched.
 */
export function rank(sort: NormalizedSortConfig | (() => NormalizedSortConfig)): SqlTransform {
	const current = typeof sort === 'function' ? sort : () => sort;
	return {
		stage: 'sql',
		type: 'rank',
		// A getter, so reading it from a reactive context tracks the sort.
		get spec() {
			const s = current();
			return s
				? { transform: 'rank', axis: s.axis, by: s.channel, direction: s.direction }
				: { transform: 'rank' };
		},
		apply(query: SelectQuery, config?: MarkConfig) {
			const s = current();
			if (!s) return query;
			const aliases = getSelectAliases(query);
			const band = s.axis;
			// Only a band axis with identity has categories to rank. Before the
			// dim arrives the channel carries raw values, and a continuous axis
			// carries no categories at all; both pass through.
			if (!aliases.includes(band) || !config?.identity?.[band]?.positional) return query;
			// The sort channel resolved the way the mark lifecycle resolves an
			// axis: a point mark has y, an extent mark y2 or y1.
			const by = [s.channel, `${s.channel}2`, `${s.channel}1`].find((a) => aliases.includes(a));
			if (!by) return query;

			const bandCol = column(band);
			const grouped = !!config.groupKeys;
			// Over the rows that have a value (hasValue): NULL for a category
			// with none, which ranks last in either direction, below.
			const valued = sqlTag`FILTER (WHERE ${hasValue(column(by))}) OVER (PARTITION BY ${bandCol})`;
			const perCategory = grouped
				? sqlTag`SUM(${column(by)}) ${valued}`
				: s.direction === 'desc'
					? sqlTag`MAX(${column(by)}) ${valued}`
					: sqlTag`MIN(${column(by)}) ${valued}`;
			const totals = Query.from({ __rank_base: query }).select({
				...passthroughSelect(aliases),
				__dplot_rank_measure: perCategory as ExprNode
			});

			const measure = column('__dplot_rank_measure');
			const otherId = config.identity[band].otherId;
			const order = [
				// Other last, whatever it sums to.
				...(otherId != null ? [sqlTag`(${bandCol} = ${otherId}) ASC`] : []),
				noValueLast(measure),
				s.direction === 'desc' ? sqlTag`${measure} DESC` : sqlTag`${measure} ASC`,
				sqlTag`${bandCol} ASC`
			];
			const orderBy = rawSql(order.map((o) => String(o)).join(', '));

			// A rank already in the result is topN's, and a NaN there is a row
			// dense() padded past the cutoff: returned so its bar can shrink out,
			// never displayed. That stays NaN, and the displayed rows are ranked
			// among themselves.
			const prior = aliases.includes(RANK_COLUMN) ? column(RANK_COLUMN) : null;
			const ranked = prior
				? sqlTag`CASE WHEN isnan(CAST(${prior} AS REAL)) THEN 'NaN'::REAL ELSE CAST(DENSE_RANK() OVER (PARTITION BY isnan(CAST(${prior} AS REAL)) ORDER BY ${orderBy}) AS REAL) END`
				: sqlTag`CAST(DENSE_RANK() OVER (ORDER BY ${orderBy}) AS REAL)`;

			return Query.from({ __rank_measured: totals }).select({
				...passthroughSelect(aliases),
				[RANK_COLUMN]: ranked as ExprNode
			});
		},
		describe() {
			const s = current();
			return s ? `Sort ${s.axis} by ${s.channel} ${s.direction}` : 'Sort (none)';
		}
	};
}

/**
 * Give a mark's `sort` prop its transform. Placed last among the SQL
 * transforms — after topN, `dense()` and a SQL stack, whose output it ranks —
 * and ahead of any JS transform, which the staging rule requires.
 */
export function withRanking(
	transforms: Transform[],
	sort: NormalizedSortConfig | (() => NormalizedSortConfig)
): Transform[] {
	if (transforms.some((t) => t.type === 'rank')) return transforms;
	const r = rank(sort);
	const jsAt = transforms.findIndex((t) => t.stage === 'js');
	if (jsAt === -1) return [...transforms, r];
	return [...transforms.slice(0, jsAt), r, ...transforms.slice(jsAt)];
}

// -----------------------------------------------------------------------------
// fitExtent — a fitted axis's extent, computed with the rows that draw it
// -----------------------------------------------------------------------------

/** The fitted axis's extent, low and high, on every row (`fitExtent`). */
export const FIT_LO_COLUMN = '__dplot_fit_lo';
export const FIT_HI_COLUMN = '__dplot_fit_hi';

/**
 * The extent of a fitted axis (`fitDomain`) over the rows the chart draws, as
 * two columns on every row of the mark's own query: the fit reads one value,
 * with no query of its own and no pass over the rows on the main thread.
 *
 * For a grouped mark whose driving axis is a band (bars on categories, a topN
 * or a sort): its result is the handful of rows it draws, and their extent is
 * its fit. Runs LAST among the SQL transforms, after `dense()` and `rank()`: a
 * row a topN padded past its cutoff carries a NaN rank and is not drawn, so it
 * is left out; a NaN value (a gap) is left out per channel, as DuckDB orders
 * NaN above every number. NaN where no row has a value.
 *
 * `channels` is a getter, read when the query is assembled: the channels to
 * fit (stack's base and top included), or null for no fit. Passes through for
 * an ungrouped mark (its rows are raw values: the fit's own query answers it)
 * and for channels the query does not select.
 */
export function fitExtent(channels: () => readonly string[] | null): SqlTransform {
	return {
		stage: 'sql',
		type: 'fitExtent',
		// A getter, so reading it from a reactive context tracks the channels. Not
		// the fit's mode: when it refits is no reason to query again.
		get spec() {
			const c = channels();
			return c ? { transform: 'fitExtent', channels: [...c] } : { transform: 'fitExtent' };
		},
		apply(query: SelectQuery, config?: MarkConfig) {
			const wanted = channels();
			if (!wanted || !config?.groupKeys) return query;
			const aliases = getSelectAliases(query);
			const fitted = wanted.filter((c) => aliases.includes(c));
			if (fitted.length === 0) return query;
			const drawn = aliases.includes(RANK_COLUMN)
				? sqlTag`NOT isnan(CAST(${column(RANK_COLUMN)} AS REAL))`
				: null;
			const lows: string[] = [];
			const highs: string[] = [];
			for (const c of fitted) {
				const v = sqlTag`CAST(${column(c)} AS DOUBLE)`;
				const keep = drawn ? sqlTag`${drawn} AND NOT isnan(${v})` : sqlTag`NOT isnan(${v})`;
				lows.push(String(sqlTag`MIN(CASE WHEN ${keep} THEN ${v} END) OVER ()`));
				highs.push(String(sqlTag`MAX(CASE WHEN ${keep} THEN ${v} END) OVER ()`));
			}
			return Query.from({ __fit_base: query }).select({
				...passthroughSelect(aliases),
				[FIT_LO_COLUMN]: rawSql(`COALESCE(LEAST(${lows.join(', ')}), 'NaN'::DOUBLE)`) as ExprNode,
				[FIT_HI_COLUMN]: rawSql(
					`COALESCE(GREATEST(${highs.join(', ')}), 'NaN'::DOUBLE)`
				) as ExprNode
			});
		},
		describe() {
			const c = channels();
			return c ? `Fit extent of ${c.join(', ')}` : 'Fit extent (none)';
		}
	};
}

/**
 * Give a mark's fit its extent step: last among the SQL transforms (after
 * `rank()`, whose NaN it reads), ahead of any JS transform.
 */
export function withFitExtent(
	transforms: Transform[],
	channels: () => readonly string[] | null
): Transform[] {
	if (transforms.some((t) => t.type === 'fitExtent')) return transforms;
	const f = fitExtent(channels);
	const jsAt = transforms.findIndex((t) => t.stage === 'js');
	if (jsAt === -1) return [...transforms, f];
	return [...transforms.slice(0, jsAt), f, ...transforms.slice(jsAt)];
}

/** A bare table name, quoted. The dim name comes from the engine, not a user. */
function quoteTable(name: string): string {
	return `"${name.replace(/"/g, '""')}"`;
}

/** Engine-built SQL text as a fragment. Never user input. */
function rawSql(text: string) {
	return sqlTag([text] as unknown as TemplateStringsArray);
}

/**
 * Whether a value is NaN, for a value of any type. A mark's own read casts a
 * NULL measure to NaN (castReal), which DuckDB orders above every number and
 * which turns any sum it is part of into NaN. TRY_CAST, because the value a
 * mark ranks by need not be a number (a MAX of a date, a string): what does
 * not convert is NULL here, so not NaN, where a plain cast or a bare isnan()
 * fails the query.
 */
function isNaNValue(expr: ExprNode) {
	return sqlTag`(isnan(TRY_CAST(${expr} AS DOUBLE)) IS TRUE)`;
}

/**
 * Whether a measure has a value: neither NULL (a read without the casts, as a
 * tooltip table's or a fit's) nor NaN. Never NULL itself, so it filters.
 */
function hasValue(expr: ExprNode) {
	return sqlTag`(${expr} IS NOT NULL AND NOT ${isNaNValue(expr)})`;
}

/**
 * What a row holds as its share of a band that totals 0 (normalize, a stack's
 * `expand`): 0 on a mark whose rows span their band (a bar shrinks to
 * nothing), a gap on one that joins its rows into a path (MarkConfig.path),
 * where a 0 would draw a point no data put there. The same in SQL and in JS.
 *
 * A row with no value of its own is a gap on any mark, before this is asked.
 */
function emptyBandValue(config: MarkConfig | undefined): number {
	return config?.path ? NaN : 0;
}

/** emptyBandValue as SQL: never a NULL, which an Arrow column would carry as one. */
function emptyBandSql(config: MarkConfig | undefined): ExprNode {
	return (config?.path ? sqlTag`'NaN'::REAL` : sqlTag`0`) as ExprNode;
}

/** An ORDER BY key that puts rows with no value (NULL or NaN) last. */
function noValueLast(expr: ExprNode) {
	return sqlTag`(NOT ${hasValue(expr)}) ASC`;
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
 * | the value ranked by | itself | summed |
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

	const bucket: Record<string, ExprNode> = {};
	for (const alias of aliases) {
		const col = column(alias);
		if (sameAsBand(alias)) {
			bucket[alias] = sqlTag`CASE WHEN ${kept} THEN ${col} ELSE ${otherId} END` as ExprNode;
		} else if (isKey(alias) || alias === by) {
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
		sqlTag`CAST(COALESCE(SUM(${col}) FILTER (WHERE ${hasValue(col)}), MAX(${col})) AS REAL)` as ExprNode;
	const src = column(BAND_SOURCE_COLUMN);
	const member: Record<string, ExprNode> = {};
	const memberKeys: ExprNode[] = [src];
	for (const alias of aliases) {
		const col = column(alias);
		if (isKey(alias)) {
			member[alias] = col;
			memberKeys.push(col);
		} else if (alias === by) {
			// Not cast yet: members are summed again below, at full precision.
			// A member with no value keeps what its rows hold (the MAX), as
			// valuedSum does, for the step below to pass on.
			member[alias] =
				sqlTag`COALESCE(SUM(${col}) FILTER (WHERE ${hasValue(col)}), MAX(${col}))` as ExprNode;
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
		} else if (alias === by) {
			collapse[alias] = valuedSum(col);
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

// -----------------------------------------------------------------------------
// stackY / stackX — cumulative offset stacking
//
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
// -----------------------------------------------------------------------------

type StackOffset = null | 'expand' | 'center';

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
function stackSQL(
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
			const bandCol = column(band);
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
			const partition = aliases.includes('__facet')
				? sqlTag`${instant}, ${column('__facet')}`
				: instant;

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

	if (layout?.kind === 'grid' && layout.facets * layout.bins * layout.series === n) {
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
	const keyOf = facetCol
		? (i: number) => `${facetCol[i]}|${groupCol[i]}`
		: (i: number) => groupCol[i];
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

// -----------------------------------------------------------------------------
// normalize — rescale values to percentages within each group
//
// SQL path (default): window aggregate, value * 100 / SUM(value) OVER (band).
// Operates on the raw (pre-stack) value column, so it must precede stackY/
// stackX in the transforms array — normalize-then-stack commutes with
// stack-then-normalize (scaling by a constant commutes with cumulative sum),
// so this produces identical y0/y1 to the old stack-then-normalize order.
// JS path (engine: 'js'): legacy post-query behavior, including the
// stacked-data (y0/y1) special case, kept for callers that still order
// [stack(), normalize()].
// -----------------------------------------------------------------------------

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

// -----------------------------------------------------------------------------
// binStat — a total over bins as a rate or a density (a histogram's `stat`)
// -----------------------------------------------------------------------------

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

export function isBinStatTransform(t: Transform): t is BinStatTransform {
	return t.type === 'binStat';
}

/**
 * A mark's totals over bins (a `count()` or a `sum()`) divided by each bin's
 * width (`rate`), or by its width and the total of every bin (`density`: area
 * 1). `common` (default true): one total for the facet, so stacked series add
 * up to the whole's density; false: each series its own, area 1 each.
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
		// The value channels it divides, in DOUBLE.
		realOutputs(aliases: string[], config?: MarkConfig) {
			const valueAxis = given ?? (valueAxisOf(config) === 'x' ? 'x' : 'y');
			return [valueAxis, `${valueAxis}1`, `${valueAxis}2`].filter((ch) => aliases.includes(ch));
		},
		apply(query: SelectQuery, config?: MarkConfig) {
			const aliases = getSelectAliases(query);
			const valueAxis = given ?? (valueAxisOf(config) === 'x' ? 'x' : 'y');
			const bandAxis = valueAxis === 'x' ? 'y' : 'x';
			const value = config?.[valueAxis];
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
				const keys: ExprNode[] = [];
				if (aliases.includes('__facet')) keys.push(column('__facet') as unknown as ExprNode);
				const series = stackSeriesOf(config);
				if (!common && typeof series === 'string' && aliases.includes(series)) {
					keys.push(column(series) as unknown as ExprNode);
				}
				const over =
					keys.length === 0
						? sqlTag`OVER ()`
						: keys.length === 1
							? sqlTag`OVER (PARTITION BY ${keys[0]})`
							: sqlTag`OVER (PARTITION BY ${keys[0]}, ${keys[1]})`;
				const v = sqlTag`CAST(${column(value)} AS DOUBLE)`;
				const total = sqlTag`SUM(${v}) FILTER (WHERE NOT isnan(${v})) ${over}`;
				denominator = sqlTag`(${total} * ${width})`;
			}

			const out = passthroughSelect(aliases);
			for (const channel of [valueAxis, `${valueAxis}1`, `${valueAxis}2`]) {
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

// -----------------------------------------------------------------------------
// dodge — offset items within groups (row-level operation)
// -----------------------------------------------------------------------------

interface DodgeOptions {
	bandwidth?: number;
}

export function dodge(options: DodgeOptions = {}): JsTransform {
	return {
		stage: 'js',
		type: 'dodge',
		spec: { transform: 'dodge', ...(options.bandwidth ? { bandwidth: options.bandwidth } : {}) },
		apply(data: DataAccessor, config: MarkConfig, scales?: ScaleMap) {
			if (data.length === 0) return data;

			const n = data.length;
			const xField = config.x!;
			const xCol = data.getColumn(xField);
			if (!xCol) return data;

			const bandwidth = scales?.x?.bandwidth?.() || options.bandwidth || 20;

			const x0 = new Float32Array(n);
			const x1 = new Float32Array(n);

			// Detect groups and compute dodge offsets
			let groupStart = 0;
			for (let i = 0; i <= n; i++) {
				if (i === n || (i > 0 && xCol[i] !== xCol[i - 1])) {
					// Process group [groupStart, i)
					const groupSize = i - groupStart;
					const offset = bandwidth / groupSize;
					const xVal = Number(xCol[groupStart]) || 0;
					for (let j = groupStart; j < i; j++) {
						const idx = j - groupStart;
						x0[j] = xVal + idx * offset;
						x1[j] = xVal + (idx + 1) * offset;
					}
					groupStart = i;
				}
			}

			return data.withOverlays({ x0, x1 });
		},
		channels: ['x0', 'x1'],
		describe() {
			return 'Dodge by group';
		}
	};
}

// -----------------------------------------------------------------------------
// withImplicitStack — Observable Plot's maybeStackY/maybeStackX pattern
// -----------------------------------------------------------------------------

/**
 * Auto-inject a stack transform when the mark uses shorthand (y/x) without
 * explicit bounds (y1/y2 or x1/x2). Appends stack at end of the transforms
 * array so user transforms like topN run first, then stacking runs on the
 * filtered result.
 *
 * Mirrors Observable Plot's maybeStackY/maybeStackX: marks that specify only
 * `y` (not `y1`/`y2`) get automatic stacking. Specifying explicit bounds
 * opts out.
 *
 * Stack defaults to SQL, but appending it after a JS-stage transform (e.g.
 * topN with includeOthers) would violate "SQL must precede JS" — and
 * correctly so: stacking has to run on the JS-transformed result in that
 * case, which only JS can do. Force the JS engine when a JS transform
 * already precedes it; otherwise take the SQL default.
 */
export function withImplicitStack(
	transforms: Transform[],
	hasExplicitBounds: boolean,
	direction: 'x' | 'y'
): Transform[] {
	if (hasExplicitBounds) return transforms;
	if (transforms.some((t) => t.type === 'stack')) return transforms;
	const needsJS = transforms.some((t) => t.stage === 'js');
	const implicitStack = needsJS
		? direction === 'y'
			? stackY({ engine: 'js' })
			: stackX({ engine: 'js' })
		: stackSQL(direction, {}, true);
	return [...transforms, implicitStack];
}

export { TransformCompiler } from './TransformCompiler';
export { kde, type KdeOptions } from './kde';
