/**
 * What two or more transforms share: the select's aliases, the columns the transforms name (rank, Other), the cell partition's "has a value", and raw SQL.
 */

import { column, sql as sqlTag } from '@uwdata/mosaic-sql';
import type { ExprNode, SelectQuery } from '@uwdata/mosaic-sql';
import type { MarkConfig } from '$lib/types';
import { binEdgeAlias } from '$lib/sql/bin';
import { valueAxisOf } from './value-axis';

/** Output aliases of a SelectQuery (the column names its result exposes). */
export function getSelectAliases(query: SelectQuery): string[] {
	return query._select.map((s) => s.alias).filter(Boolean);
}

/** Build a passthrough select: all aliases as column refs. */
export function passthroughSelect(aliases: string[]): Record<string, ExprNode> {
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
export function resolveValueAndBand(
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
export const CONSTANT_CHANNEL_HINT =
	" If this channel is a constant (a plain number prop), pass { engine: 'js' } — SQL transforms run before constants are injected.";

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
export const BAND_SOURCE_COLUMN = '__dplot_band_src';

/** The facet channel of a faceted mark's query: a crossed key that is not a series. */
export const FACET_CHANNEL = '__facet';

/** The channels that place a row (query-builder's isPositionalChannel). */
export const POSITIONAL_MEASURES = new Set(['x', 'x1', 'x2', 'y', 'y1', 'y2', 'spread']);

/**
 * A band channel as what to partition by (SQL): the channel, and beside it
 * its exact value where the query carries one. A time bin's edge is an f32
 * of seconds from its scale's origin, which many instants share far from
 * it: its exact edge (sql/bin's BIN_EDGE_PREFIX) tells them apart. Rows that
 * share the exact value share the f32, so the groups only ever split.
 */
export function exactBandSql(band: string, aliases: readonly string[]): ExprNode {
	const exact = binEdgeAlias(band);
	return (
		aliases.includes(exact) ? sqlTag`${column(band)}, ${column(exact)}` : column(band)
	) as ExprNode;
}

/** A JS number as a DOUBLE literal: a bare 0.1 would be read as a DECIMAL. */
export function sqlNumber(n: number): string {
	return `CAST(${JSON.stringify(n)} AS DOUBLE)`;
}

/**
 * The channel a stack sums its series by: the mark's series channel
 * (MarkConfig.series: an area's `by` beside a constant fill), else its fill.
 */
export function stackSeriesOf(config: MarkConfig | undefined): MarkConfig['fill'] | null {
	// A series that splits the band is not what is stacked in it.
	const series = config?.series === config?.group ? null : config?.series;
	return series ?? config?.fill ?? null;
}

/** Engine-built SQL text as a fragment. Never user input. */
export function rawSql(text: string) {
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
export function hasValue(expr: ExprNode) {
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
export function emptyBandValue(config: MarkConfig | undefined): number {
	return config?.path ? NaN : 0;
}

/** emptyBandValue as SQL: never a NULL, which an Arrow column would carry as one. */
export function emptyBandSql(config: MarkConfig | undefined): ExprNode {
	return (config?.path ? sqlTag`'NaN'::REAL` : sqlTag`0`) as ExprNode;
}

/** An ORDER BY key that puts rows with no value (NULL or NaN) last. */
export function noValueLast(expr: ExprNode) {
	return sqlTag`(NOT ${hasValue(expr)}) ASC`;
}
