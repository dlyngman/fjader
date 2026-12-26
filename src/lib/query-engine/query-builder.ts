import {
	isNode,
	isAggregateExpression,
	isColumnRef,
	isColumnParam,
	column as sqlColumn,
	cast,
	coalesce,
	collectColumns,
	walk,
	rewrite,
	sql,
	isNotNull,
	neq,
	literal,
	and,
	sum,
	avg,
	min,
	max,
	Query,
	WindowNode,
	type AggregateNode,
	type ExprNode,
	type SelectQuery
} from '@uwdata/mosaic-sql';
import {
	channelExprKind,
	isComputedChannel,
	isVerbatimWindowExpression,
	isWindowExpression
} from '$lib/sql/expression-utils';
import { isMeanOfGroups } from '$lib/sql/rolling-avg';
import type { TransformCompiler } from '$lib/transforms/TransformCompiler';
import type { ColumnSchema } from '$lib/query-engine/QueryEngine';
import {
	binEdgeAlias,
	binEdgeExactSQL,
	binEdgeSQL,
	binKeySQL,
	isBinExpression
} from '$lib/sql/bin';
import { WINDOW_TIME_PREFIX, isWindowTimeColumn } from '$lib/sql/window-time';
import type { BinPadding, BinWindow } from '$lib/types';
import { binWindowSourceFilter } from '$lib/transforms';
import { castDouble, castExact, isDoubleColumn, isExactColumn } from '$lib/sql/double-column';
import { dimMatch, ident } from '$lib/sql/text';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface OrderConfig {
	/** The band axis a violin's curves stand on: its rows are a curve a (band, series). */
	bandChannel?: string | null;
	seriesChannel: string | null;
	dimensionChannel: string;
}

export interface QueryParts {
	selectDef: Record<string, unknown>;
	nonAggregateGroupBy: unknown[];
	/**
	 * The channel each `nonAggregateGroupBy` entry groups by, in the same order.
	 * With it a bin's edge channels can be taken out of the GROUP BY and derived
	 * from one key (`sharedBinKeys`); without it the query groups by every entry.
	 */
	groupByChannels?: string[];
	/**
	 * The bin keys the table read already holds as columns (a preagg table keyed
	 * by them): grouped by as they are, in place of `sharedBinKeys`' own, which
	 * compute each from the source rows.
	 */
	binKeys?: BinKey[];
	hasAggregates: boolean;
	hasWindowAggregates: boolean;
	hasSQLTransforms: boolean;
	/**
	 * Channels that are GROUP BY keys, or null when the query does not
	 * aggregate. With keys, a result has one row per combination of their values
	 * — which is what a transform needs to know to pad a result to every
	 * combination, and cannot recover from a query topN has already wrapped.
	 */
	groupKeys: string[] | null;
	/**
	 * The numeric `bin()` channels and their bins, set by the mark from the
	 * same resolution its bin expressions came from. With them `dense()` pads a
	 * histogram to every bin; preagg reads copy them, so both paths pad alike.
	 */
	bins?: Record<string, BinPadding> | null;
	/**
	 * `bins` as one comparable string (`binSpecKey`), built once with the parts:
	 * a result's rebin test compares it with the last result's, per result.
	 */
	binKey?: string | null;
	/** The query reads a preagg table that already holds its padding rows. */
	padded?: boolean;
	orderChannels: string[] | null;
	aliasMap: Map<string, string>;
	/** Channels whose raw config value was a column-name passthrough (string
	 *  or plain ColumnRefNode). For these, the channel alias is provably 1:1
	 *  with the source column under Fjader's automatic wrappings (epoch /
	 *  CAST for ORDER BY, ordinal CASE for PARTITION BY). Used by preagg to
	 *  fold redundant window col refs into channel aliases. */
	passthroughChannels: Map<string, string>;
	/**
	 * The columns the mark BINS, each with the channel that carries its bins
	 * (source column → channel; `binColumnsOf`). A window that orders or
	 * partitions by such a column reads the channel instead
	 * (`windowColumnChannels`): the column itself is not in what a window
	 * runs over. Absent or empty for a mark with no bin of a plain column.
	 */
	binColumns?: Map<string, string>;
	/**
	 * The channels drawn on a time axis, each with its value as the table has
	 * it (a column, an expression): the exact date or timestamp, before it is
	 * made seconds from the scale's origin in f32, which is what the channel
	 * holds. Read only for a window that needs the exact value (`exactOrder`).
	 */
	timeChannels?: Map<string, ExprNode>;
	/**
	 * What each axis's time channels are counted from, in seconds from the
	 * scale's origin t0, where the mark counts them from an origin of its own
	 * near the view (TimeScaleState.queryOrigin): the channel holds
	 * `epoch(value) - (t0 + origin)` as f32. An axis absent counts from t0.
	 * Read with the result it produced (MarkHandle.resultParts): what the
	 * mark's positions on that axis are counted from on the GPU, and what is
	 * added back wherever its values are read as the scale's own seconds.
	 */
	timeOrigins?: { x?: number; y?: number };
	/**
	 * `nulls="drop"`: the categorical channels whose NULL the mark leaves out.
	 * Stated by CHANNEL, not by source column, so every path filters in the
	 * terms of its own select: `assembleQuery` reads each channel's expression
	 * from the `selectDef` it is given — the id column on the base table, the
	 * preagg table's column when preagg rewrote it — and ANDs the predicate
	 * into the base scan, before any transform.
	 */
	nullDrops?: readonly NullDrop[];
	/**
	 * The channels that hold a categorical field's dim ids, each with that
	 * field's identity key (channel → key): set by the mark where it selects
	 * the id column, which is where the pairing is known. Preagg planning reads
	 * it to tell a field's id channel (a selection on the field filters it by
	 * id, and it is a group key sized by the dim) from any other expression,
	 * one over an id column included. Absent for a mark with none.
	 */
	categoricalKeys?: ReadonlyMap<string, string>;
	/**
	 * The categorical channels whose ids are joined AFTER grouping: in
	 * `selectDef` such a channel is the field's VALUE (what the mark groups
	 * by), and the query's result holds the field's id, from the dim joined to
	 * the groups (`groupedBase`). A join over the groups costs nothing beside
	 * one over every source row, which is what reading an id column through
	 * the identity view is. Measured on DuckDB-WASM, 2.31M rows, a count per
	 * combination of 1, 2 and 3 fields: 46, 87 and 132 ms through the view,
	 * 31, 51 and 71 ms this way, within 1 ms of selecting no id at all.
	 *
	 * Set by a mark that aggregates and whose dims hold every value of its
	 * table (so no value is left without an id; several would each come back
	 * as a row of -1, where the view gives one group). Every such channel is in
	 * `categoricalKeys` too. Absent: the channels read id columns, from a view.
	 */
	idJoins?: readonly IdJoin[];
}

/** A channel whose id is joined to the grouped rows: the dim it is joined from. */
export interface IdJoin {
	channel: string;
	/** The field's dim table (value, label, id). */
	dim: string;
	/**
	 * Only rows whose id is below this: an inner join, so a row past it is not
	 * read at all (labels one an entity, as many as a chart's atlas holds).
	 * Absent: every row, a value the dim does not hold given -1.
	 */
	below?: number;
}

/** The hidden channel that holds a row's entity, as its slot (`by`). */
export const ENTITY_CHANNEL = '__by';

/**
 * The channel a series' ids travel on when the series is the colour channel
 * and the colour is continuous (a numeric `stroke`): the colour channel keeps
 * its raw values for the ramp, and this one carries the same field's dim ids,
 * 0..N-1, which grouping by series reads (decimation, path transitions, the
 * series count). No select holds it: the colour channel's field is its source.
 * Defined here, beside ENTITY_CHANNEL, so the query engine reads it without
 * importing from the marks (channel-roles.ts re-exports it).
 */
export const SERIES_CHANNEL = '__series';

/**
 * `select` with the entity as one more group key (`by`), for every query of a
 * mark that aggregates by it: its own, and the one its axes' extents are read
 * from, which must see an aggregate an entity too and not one over all rows.
 */
export function groupedByEntity(
	select: Record<string, unknown>,
	by: string
): Record<string, unknown> {
	return { ...select, [ENTITY_CHANNEL]: sqlColumn(by) };
}

/**
 * The channels that are keys beside the entity, each with one row's own SQL:
 * where an entity has two values of one, it has two rows. A `bin()`'s SQL is
 * not known here (null): an entity may always be in two bins.
 */
export function keysBesideEntity(
	select: Record<string, unknown>,
	by: string
): { channel: string; sql: string | null }[] {
	const entity = sqlColumn(by).toString();
	const keys: { channel: string; sql: string | null }[] = [];
	for (const [channel, value] of Object.entries(select)) {
		const kind = channelExprKind(value);
		if (channel === ENTITY_CHANNEL || kind === null || isComputedChannel(value)) continue;
		if (kind === 'bin') {
			keys.push({ channel, sql: null });
			continue;
		}
		const own = typeof value === 'string' ? sqlColumn(value).toString() : String(value);
		if (own !== entity) keys.push({ channel, sql: own });
	}
	return keys;
}

/**
 * One channel whose NULL a mark drops. With `nullId`, the channel carries dim
 * ids and the NULL category is that id: `<channel> <> nullId`. Without (a raw
 * value, or a dim with no NULL row): `<channel> IS NOT NULL`. A channel whose
 * id is joined after grouping (QueryParts.idJoins) is a raw value where the
 * filter applies, on the base scan, whatever its `nullId`: IS NOT NULL there,
 * and `<> nullId` in a read of a table that holds its ids (a preagg table).
 */
export interface NullDrop {
	channel: string;
	nullId: number | null;
}

/**
 * The predicates for `drops`, each on its channel's expression in `selectDef`.
 * A dropped channel must be a row-level group key of the query; one the query
 * does not select would be left unfiltered, so that is an error, not a skip.
 */
export function nullDropPredicates(
	drops: readonly NullDrop[],
	selectDef: Record<string, unknown>,
	idJoins: readonly IdJoin[] = []
): ExprNode[] {
	const out: ExprNode[] = [];
	for (const { channel, nullId } of drops) {
		const value = selectDef[channel];
		if (value === undefined) {
			throw new Error(
				`nulls="drop" filters the "${channel}" channel, which this query does not select.`
			);
		}
		const expr = (typeof value === 'string' ? sqlColumn(value) : value) as ExprNode;
		const raw = nullId === null || idJoins.some((join) => join.channel === channel);
		out.push(raw ? isNotNull(expr) : neq(expr, literal(nullId)));
	}
	return out;
}

/** Window functions to apply in an outer CTE over the assembled inner query. */
export interface WindowWrap {
	/** channel → outer WindowNode (already rewritten to reference channel aliases). */
	channels: Record<string, WindowNode>;
	cteName: string;
}

/**
 * The row filter a windowed binned mark's query adds on its bin source, or
 * null: it aggregates only the rows its window can hold. The padding's join
 * keeps the window's bins either way, but filtering first saves the GROUP BY
 * over the rest of the extent. Not when a transform reads the whole extent:
 * the filter is a row filter, so it precedes every transform. A topN would
 * rank series over the window (its top and its Other changing as the view
 * pans, and differing from a preagg read, which ranks the whole extent), and a
 * window aggregate would lose the rows before the window's edge. Those keep
 * the windowed padding over the full aggregate: correct, without the speed-up.
 *
 * One rule for every query built from a mark: the engine's (QueryEngine
 * #baseSQL) and the lifecycle's own (MarkLifecycleV2.buildQuery, which the
 * tooltip table and the viewport count read).
 */
export function windowSourceFilter(
	parts: QueryParts,
	transformCompiler: TransformCompiler,
	window: BinWindow | null | undefined
): ExprNode | null {
	if (
		transformCompiler.hasCategoryReducingTransforms() ||
		transformCompiler.needsWholeExtent() ||
		parts.hasWindowAggregates
	) {
		return null;
	}
	return binWindowSourceFilter(parts.bins, window);
}

export interface AssembleOptions {
	table: string;
	parts: QueryParts;
	/** Per-call filter predicates (crossfilter, bin filters). */
	filter?: unknown[];
	transformCompiler: TransformCompiler;
	limit?: number | null;
	/** The table already has the mark's row filters (`filter()`) applied: a preagg table. */
	skipRowFilters?: boolean;
	/** When set, the inner query is wrapped in a CTE and these window
	 *  functions are applied in the outer SELECT. ORDER BY / LIMIT move to
	 *  the outer query. */
	window?: WindowWrap | null;
	/** A binned mark's window (QueryParams.binWindow): `dense()` pads only its bins. */
	binWindow?: BinWindow | null;
	/**
	 * A mark's own read: the measures its transforms computed in DOUBLE
	 * (TransformCompiler.realOutputs) are cast to REAL in one last projection,
	 * as its other numeric channels are in the select. Not for a read
	 * something else takes (a tooltip, a fit), which wants the values as they
	 * are.
	 */
	realOutputs?: boolean;
}

// ---------------------------------------------------------------------------
// Numeric CAST policy (single rule for every assembly path)
// ---------------------------------------------------------------------------

/**
 * Wrap an expression so DuckDB returns a Float32-compatible REAL with NULLs
 * mapped to NaN: COALESCE(CAST(expr AS REAL), 'NaN'::REAL). Arrow columns then
 * have nullCount=0 and clean Float32 buffers that upload to the GPU as they are,
 * with no per-row JS pass; shaders detect NaN and discard.
 */
export function castReal(expr: unknown): ExprNode {
	return coalesce(cast(expr as ExprNode, 'REAL'), sql`'NaN'::REAL`) as ExprNode;
}

/**
 * A measure as its channel's column holds it: a REAL, or a DOUBLE where only JS
 * reads it (isDoubleColumn, isExactColumn).
 */
export function castMeasure(channel: string | undefined, expr: unknown): ExprNode {
	if (channel !== undefined) {
		if (isDoubleColumn(channel)) return castDouble(expr);
		if (isExactColumn(channel)) return castExact(expr);
	}
	return castReal(expr);
}

/**
 * The one rule for which select expressions get CAST-wrapped:
 * - aggregates and window functions: always numeric
 * - non-column SQL nodes (CASE from scale inlining, bin expressions): numeric
 * - column references: only when the schema says the column is numeric
 * - anything else (string columns, params): passthrough
 *
 * Every assembly path (flat, window CTE, preagg cube, preagg query) uses
 * this so the GPU sees one consistent column shape.
 */
export function castNumeric(
	expr: unknown,
	schema: Map<string, ColumnSchema> | null,
	/**
	 * The channel the expression is selected as. A BOOLEAN column on a channel
	 * the GPU reads as a number (a position, a radius) is cast too, to 0 and 1:
	 * it would arrive as an array of booleans, which nothing draws. On any
	 * other channel (a label, a tip) it stays true and false; on a band axis or
	 * an ordinal colour the channel selects the column's ids, not the column.
	 */
	channel?: string
): unknown {
	if (expr == null) return expr;
	if (isAggregateExpression(expr as ExprNode) || isWindowExpression(expr)) {
		return castMeasure(channel, expr);
	}
	if (isNode(expr) && !isColumnRef(expr)) {
		return castReal(expr);
	}
	if (isColumnRef(expr)) {
		const jsType = schema?.get(expr.column)?.jsType;
		if (jsType === 'number') return castReal(expr);
		if (jsType === 'boolean' && channel !== undefined && isNumberChannel(channel)) {
			return castReal(expr);
		}
	}
	return expr;
}

/** The channels the GPU reads as a number whatever their column is: a position, a radius. */
function isNumberChannel(channel: string): boolean {
	return isPositionalChannel(channel) || channel === 'r';
}

// ---------------------------------------------------------------------------
// Window splitting (shared by the base path and the preagg analysis)
// ---------------------------------------------------------------------------

/**
 * Outer-CTE aggregate for each inner aggregate. AVG maps to AVG-of-per-group-
 * means, NOT a pooled mean: for a rolling-average overlay the user expects
 * the smoothed line to track the rendered per-group means, weighting every
 * group equally regardless of row count. COUNT maps to SUM (sum of per-group
 * counts, not count of CTE rows). Both the base path and the preagg path use
 * this mapping so they produce identical results — guarded by
 * window-correctness.integration.test.ts.
 */
export const outerAggBuilders: Record<string, typeof sum> = { count: sum, sum, avg, min, max };

/**
 * Build the outer window node for a channel: outerAgg(column(channel)) OVER
 * (def), with column refs inside the window def rewritten via `rewriteMap`
 * (source field → channel alias) so they resolve against the inner CTE.
 * Returns null when the inner aggregate has no outer counterpart.
 */
export function buildOuterWindow(
	channel: string,
	windowNode: WindowNode,
	rewriteMap: Map<ExprNode, ExprNode>
): WindowNode | null {
	const innerFunc = windowNode.func as AggregateNode;
	// A rolling average's window: the mean of the groups' values, whatever
	// the inner aggregate (rolling-avg.ts, MEANS_OF_GROUPS).
	const builder = isMeanOfGroups(windowNode) ? avg : outerAggBuilders[innerFunc.name.toLowerCase()];
	if (!builder) return null;
	const outerFunc = builder(sqlColumn(channel)) as AggregateNode;
	const rewrittenDef =
		rewriteMap.size > 0
			? (rewrite(
					windowNode.def as unknown as ExprNode,
					rewriteMap
				) as unknown as typeof windowNode.def)
			: windowNode.def;
	return new WindowNode(outerFunc, rewrittenDef);
}

/**
 * Which channel carries each source column a window may order or partition
 * by (source column → channel). A window is written over the table's columns
 * (`ORDER BY "ts"`), but runs over the mark's grouped rows, which hold only
 * its channels: each column it names is read as the channel that carries it.
 *
 * - A channel that IS the column (`passthroughChannels`): 1:1 with it under
 *   the automatic wrappings, so it orders and partitions as the column does.
 * - A channel that BINS the column (`binColumns`): a bin's edge is monotonic
 *   in the column, so it orders as the column does, and partitions by the
 *   bin, which is the grain of the mark's rows.
 *
 * The plain channel wins where a column is both. One lookup, for the base
 * read's split and the preagg's rewrite, so the two cannot name a column
 * differently.
 */
export function windowColumnChannels(
	passthroughChannels: Map<string, string> | undefined,
	binColumns: Map<string, string> | undefined
): Map<string, string> {
	const fieldToChannel = new Map<string, string>(binColumns ?? []);
	if (passthroughChannels) {
		for (const [channel, field] of passthroughChannels) fieldToChannel.set(field, channel);
	}
	return fieldToChannel;
}

/** What a window's columns resolve to over a mark's grouped rows (`resolveWindowColumns`). */
export interface WindowColumns {
	/** Each column ref of the window's definition, to the column of the grouped rows it reads. */
	rewrites: Map<ExprNode, ExprNode>;
	/** The exact time values it orders by (`exactOrder`), which the grouped rows must carry. */
	exactOrders: ExactOrder[];
	/** The first column it names that no channel carries, or null: the window cannot run. */
	unselected: string | null;
}

/**
 * The columns a window orders and partitions by, resolved against the mark's
 * channels. ONE reading, for the base read's split and the preagg's rewrite:
 * each used to walk the window itself, and they came to name a column
 * differently (a preagg read left alone a name that an earlier channel
 * shared, whatever column that channel carried).
 *
 * In this order, for each column:
 * - Ordered by, and drawn on a time axis: its exact value (`exactOrder`).
 * - Carried by a channel (`fieldToChannel`: as it is, or binned): that
 *   channel.
 * - Named as a channel of the mark (`selectDef`): that channel, as it is.
 *   An expression channel is a column of nothing, so its name is all a
 *   window can say.
 * - Else `unselected`.
 */
export function resolveWindowColumns(
	windowNode: WindowNode,
	selectDef: Record<string, unknown>,
	fieldToChannel: Map<string, string>,
	time?: { channels?: Map<string, ExprNode>; bins?: Record<string, BinPadding> | null }
): WindowColumns {
	const rewrites = new Map<ExprNode, ExprNode>();
	const exactOrders: ExactOrder[] = [];
	let unselected: string | null = null;
	const ordered = orderColumns(windowNode);
	for (const col of collectColumns(windowNode.def as unknown as ExprNode)) {
		const exact = ordered.has(col)
			? exactOrder(windowNode, col.column, fieldToChannel, time?.channels, time?.bins)
			: null;
		if (exact) {
			exactOrders.push(exact);
			rewrites.set(col, sqlColumn(exact.alias) as ExprNode);
			continue;
		}
		const alias = fieldToChannel.get(col.column);
		if (alias) rewrites.set(col, sqlColumn(alias) as ExprNode);
		else if (!(col.column in selectDef)) unselected ??= col.column;
	}
	return { rewrites, exactOrders, unselected };
}

/**
 * The columns a mark bins, each with the channel that carries its bins, from
 * the mark's select as it was given (its `bin()` nodes). The lower edge or
 * the position where a column has both edges (`x`, `x1` before `x2`): the
 * edge a row is ordered by. Only a bin of a plain column: an expression's
 * has no column for a window to name.
 */
export function binColumnsOf(select: Record<string, unknown>): Map<string, string> {
	const columns = new Map<string, string>();
	const channels = Object.keys(select).sort(
		(a, b) => Number(a.endsWith('2')) - Number(b.endsWith('2'))
	);
	for (const channel of channels) {
		const value = select[channel];
		if (!isBinExpression(value) || typeof value.field !== 'string') continue;
		if (!columns.has(value.field)) columns.set(value.field, channel);
	}
	return columns;
}

/**
 * Said when a window names a column the mark's rows do not hold: it would
 * reach the database as a column missing from the mark's own subquery, which
 * says nothing of what to do about it.
 */
export function unselectedWindowColumn(
	channel: string,
	column: string,
	channels: readonly string[]
): string {
	return (
		`The window on its ${channel} channel orders or partitions by "${column}", which is not ` +
		`one of its channels (${channels.join(', ')}). A window runs over the mark's own rows: ` +
		`give "${column}" a channel, as it is or binned.`
	);
}

/**
 * Whether a window's frame is a RANGE with a plain number for a bound
 * (`RANGE BETWEEN 7 PRECEDING AND CURRENT ROW`): an offset in the units of
 * the ORDER BY value, which only a number has. Ordered by a time channel's
 * exact value (a timestamp), the database refuses it; ordered by the channel
 * (seconds from an origin), it is a span of seconds.
 */
function hasNumericRange(windowNode: WindowNode): boolean {
	const frame = (windowNode.def as unknown as { framedef?: unknown }).framedef as
		| { frameType?: string; extent?: unknown }
		| null
		| undefined;
	if (!frame || frame.frameType !== 'RANGE' || !Array.isArray(frame.extent)) return false;
	return frame.extent.some((bound) => {
		// mosaic-sql keeps a bound given as a bare number as it is
		// (`frameRange([-604800, 0])`): an offset, except 0, the current row.
		if (typeof bound === 'number') return bound !== 0;
		const expr = (bound as { expr?: { type?: string } | number | null } | null)?.expr;
		return expr != null && (typeof expr !== 'object' || expr.type !== 'INTERVAL');
	});
}

/** What a window over a time channel orders by, in place of the channel. */
export interface ExactOrder {
	/** The time channel that carries the window's order column. */
	channel: string;
	/** The helper column: `WINDOW_TIME_PREFIX` + channel. */
	alias: string;
	/**
	 * `bucket`: the channel is a time bin's, and the helper is its bucket's
	 * start, `time_bucket(interval, source)`: a function of the group, so a
	 * group key that changes no group (the bin's own key, where the query has
	 * one). `exact`: the channel is the column (or an expression) itself, and
	 * the helper is its exact value, a group key: the group (exactTimeKeys).
	 */
	kind: 'bucket' | 'exact';
	/** The helper over the source rows (SQL). */
	sql: string;
}

/**
 * The exact value a window orders by when its order column is drawn on a
 * time axis: that channel holds seconds in f32 from an origin, which ten
 * years out steps 32 seconds, so rows a second apart tie, and which an
 * INTERVAL cannot be subtracted from. For any frame of rows, an unbounded
 * one, or a span of time.
 *
 * Null when the window needs none: a RANGE of plain numbers, an offset in
 * seconds that only the channel can take (a timestamp refuses it); a numeric
 * bin; an order column no time channel carries. It then orders by its
 * channel as before.
 */
export function exactOrder(
	windowNode: WindowNode,
	column: string,
	fieldToChannel: Map<string, string>,
	timeChannels: Map<string, ExprNode> | undefined,
	bins: Record<string, BinPadding> | null | undefined
): ExactOrder | null {
	if (!timeChannels || hasNumericRange(windowNode)) return null;
	const channel = fieldToChannel.get(column);
	if (channel === undefined) return null;
	return exactTimeKey(channel, timeChannels, bins);
}

/**
 * The exact value a time channel stands for, as a helper column of a
 * grouped query (`WINDOW_TIME_PREFIX` + channel): its bin's bucket, or the
 * value itself where it is not binned. Null for a channel on no time axis,
 * or binned by number (no bucket to name).
 */
export function exactTimeKey(
	channel: string,
	timeChannels: Map<string, ExprNode> | undefined,
	bins: Record<string, BinPadding> | null | undefined
): ExactOrder | null {
	const exact = timeChannels?.get(channel);
	if (exact === undefined) return null;
	const alias = `${WINDOW_TIME_PREFIX}${channel}`;
	const bin = bins?.[channel];
	if (bin?.kind === 'time') return { channel, alias, kind: 'bucket', sql: binKeySQL(bin) };
	if (bin) return null;
	return { channel, alias, kind: 'exact', sql: String(exact) };
}

/**
 * The exact values an aggregate query groups by beside its unbinned time
 * channels (SQL), each once. A time channel is an f32 of seconds from an
 * origin: ten years out it steps 32 seconds, and grouped by it alone, rows a
 * second apart would merge. The channel is a function of its exact value,
 * so grouped by both, a group is one instant. Binned channels have their
 * buckets (timeBuckets, sharedBinKeys); a channel whose exact value the query
 * carries as a column of its own (a window's helper) is grouped by that.
 */
function exactTimeKeys(parts: QueryParts): string[] {
	const { timeChannels, groupByChannels } = parts;
	if (!timeChannels || !groupByChannels) return [];
	const keys = new Set<string>();
	for (const channel of groupByChannels) {
		if (groupByChannels.includes(`${WINDOW_TIME_PREFIX}${channel}`)) continue;
		const key = exactTimeKey(channel, timeChannels, parts.bins);
		if (key?.kind === 'exact') keys.add(key.sql);
	}
	return [...keys];
}

/** The columns a window ORDERs BY, as the nodes its definition holds. */
export function orderColumns(windowNode: WindowNode): Set<unknown> {
	const order = (windowNode.def as unknown as { order?: unknown[] }).order ?? [];
	const nodes = new Set<unknown>();
	for (const entry of order) {
		for (const col of collectColumns(entry as ExprNode)) nodes.add(col);
	}
	return nodes;
}

export interface WindowSplit {
	/** Inner CTE select: dims (CAST if numeric) + raw aggregates (CAST). */
	innerSelect: Record<string, unknown>;
	/** Inner GROUP BY: one column ref per dimension channel. */
	innerGroupBy: ExprNode[];
	/** The channel of each `innerGroupBy` entry (QueryParts.groupByChannels). */
	innerGroupChannels: string[];
	/** Outer window functions keyed by channel. */
	windowChannels: Record<string, WindowNode>;
}

/**
 * Split a selectDef containing window aggregates (e.g. a smooth overlay)
 * into an inner GROUP BY query and outer window functions. DuckDB requires
 * the inner aggregate's columns to be in GROUP BY or inside an aggregate,
 * so the window cannot sit directly on the grouped query.
 *
 * Window defs reference raw source columns (PARTITION BY "region"); they are
 * rewritten to channel aliases when a passthrough channel covers the column.
 * Throws when a window's inner aggregate has no outer counterpart, since
 * that would silently produce wrong numbers.
 */
export function splitWindowSelect(
	selectDef: Record<string, unknown>,
	passthroughChannels: Map<string, string>,
	schema: Map<string, ColumnSchema> | null,
	binColumns?: Map<string, string>,
	/** For a window over a span of time (`exactOrder`): the mark's time channels and its bins. */
	time?: { channels?: Map<string, ExprNode>; bins?: Record<string, BinPadding> | null }
): WindowSplit {
	const innerSelect: Record<string, unknown> = {};
	const innerGroupBy: ExprNode[] = [];
	const innerGroupChannels: string[] = [];
	const windowChannels: Record<string, WindowNode> = {};
	// The exact order values the windows need, each once: added after the
	// channels, so the select's own order is as it was.
	const exactOrders = new Map<string, ExactOrder>();

	const fieldToChannel = windowColumnChannels(passthroughChannels, binColumns);

	for (const [ch, expr] of Object.entries(selectDef)) {
		if (expr == null) continue;

		if (isWindowExpression(expr)) {
			const windowNode = expr as unknown as WindowNode;
			innerSelect[ch] = castReal(windowNode.func);

			// A span of time, ordered by a time channel's column: by its exact
			// value, carried beside the channel, not by the channel's f32.
			const columns = resolveWindowColumns(windowNode, selectDef, fieldToChannel, time);
			const { unselected } = columns;
			for (const exact of columns.exactOrders) exactOrders.set(exact.alias, exact);
			const outer = buildOuterWindow(ch, windowNode, columns.rewrites);
			if (!outer) {
				throw new Error(
					`splitWindowSelect: no outer aggregate for window on channel "${ch}" ` +
						`(inner ${(windowNode.func as AggregateNode).name})`
				);
			}
			if (unselected !== null) {
				throw new Error(unselectedWindowColumn(ch, unselected, Object.keys(selectDef)));
			}
			windowChannels[ch] = outer;
		} else if (isAggregateExpression(expr as ExprNode)) {
			innerSelect[ch] = castMeasure(ch, expr);
		} else {
			innerSelect[ch] = castNumeric(expr, schema, ch);
			innerGroupBy.push(sqlColumn(ch));
			innerGroupChannels.push(ch);
			// An unbinned time channel's exact value beside it, grouped by: the
			// f32 it is drawn as merges rows far from its origin (exactTimeKeys).
			const key = exactTimeKey(ch, time?.channels, time?.bins);
			if (key?.kind === 'exact') exactOrders.set(key.alias, key);
		}
	}

	for (const exact of exactOrders.values()) {
		// As it is: a date or a timestamp, never cast to REAL. A group key:
		// the bucket a bin's rows are grouped by, or the value itself.
		innerSelect[exact.alias] = sql([exact.sql] as unknown as TemplateStringsArray);
		innerGroupBy.push(sqlColumn(exact.alias));
		innerGroupChannels.push(exact.alias);
	}

	return { innerSelect, innerGroupBy, innerGroupChannels, windowChannels };
}

// ---------------------------------------------------------------------------
// Query parts
// ---------------------------------------------------------------------------

/**
 * Classify select expressions and build the SQL alias map + query parts.
 * The selectDef uses channel names as keys (internal convention).
 * The aliasMap records what SQL alias each channel gets:
 *   simple field ref -> field name; expressions -> channel name.
 */
export function buildQueryParts(
	select: Record<string, unknown>,
	orderConfig: OrderConfig | undefined | null,
	hasSQLTransforms: boolean,
	passthroughChannels: Map<string, string> = new Map()
): QueryParts {
	const selectDef: Record<string, unknown> = {};
	const nonAggregateGroupBy: unknown[] = [];
	const groupByChannels: string[] = [];
	const groupByKeys = new Set<string>();
	let hasAggregates = false;
	let hasWindowAggregates = false;
	const aliasMap = new Map<string, string>();

	const keyChannels: string[] = [];
	for (const channel in select) {
		const expr = select[channel];
		if (expr == null) continue;

		const exprNode = isNode(expr) ? expr : sqlColumn(String(expr));

		// SQL alias: field name for simple column refs, channel name
		// for expressions. Matches Mosaic's PreAggregator expectations.
		const sqlAlias = isColumnRef(exprNode) && !isColumnParam(exprNode) ? exprNode.column : channel;

		aliasMap.set(channel, sqlAlias);
		selectDef[channel] = exprNode;

		// A verbatim fragment containing a window reads as aggFlag 0 — the same
		// value a plain column ref gives — so it would fall into the GROUP BY
		// branch below and produce invalid SQL. It cannot be routed to the
		// window path either: splitWindowSelect only destructures real WINDOW
		// nodes and would group by it one layer down. Refuse it here, where the
		// mistake is made, rather than surfacing as a confusing database error.
		if (isVerbatimWindowExpression(exprNode)) {
			throw new Error(
				`buildQueryParts: channel "${channel}" is a verbatim SQL fragment containing a ` +
					`window function, which the query engine cannot analyze. Build it as a ` +
					`structured window node, or move it into a transform's apply() where it ` +
					`wraps the query instead of becoming a channel.`
			);
		}

		if (isAggregateExpression(exprNode)) {
			hasAggregates = true;
		} else if (!isWindowExpression(exprNode)) {
			keyChannels.push(channel);
			// Dedup: multiple channels may reference the same column
			if (!groupByKeys.has(sqlAlias)) {
				groupByKeys.add(sqlAlias);
				nonAggregateGroupBy.push(exprNode);
				groupByChannels.push(channel);
			}
		} else {
			// Window expressions: skip GROUP BY but flag for preagg routing
			hasWindowAggregates = true;
		}
	}

	// A preference about row order, leading term first. A facet leads so each
	// cell's rows stay contiguous. Row ALIGNMENT is not decided here: that is a
	// guarantee only the transforms can make, and assembleQuery puts it ahead of
	// this — see outerOrder.
	const chans: string[] = [];
	if (aliasMap.has('__facet')) chans.push('__facet');

	if (orderConfig) {
		const { bandChannel, dimensionChannel } = orderConfig;
		if (bandChannel && aliasMap.has(bandChannel)) chans.push(bandChannel);
		// The series by its ids where it has a channel of its own for them (a
		// continuous colour's field, SERIES_CHANNEL): the order the GPU groups
		// rows by, NULL last as its dim has it.
		const seriesChannel = aliasMap.has(SERIES_CHANNEL) ? SERIES_CHANNEL : orderConfig.seriesChannel;
		if (seriesChannel && aliasMap.has(seriesChannel) && !chans.includes(seriesChannel)) {
			chans.push(seriesChannel);
		}
		if (dimensionChannel && aliasMap.has(dimensionChannel) && !chans.includes(dimensionChannel)) {
			chans.push(dimensionChannel);
		}
	}

	const orderChannels = chans.length > 0 ? chans : null;

	return {
		selectDef,
		nonAggregateGroupBy,
		groupByChannels,
		hasAggregates,
		groupKeys: hasAggregates ? keyChannels : null,
		hasWindowAggregates,
		hasSQLTransforms,
		orderChannels,
		aliasMap,
		passthroughChannels
	};
}

// ---------------------------------------------------------------------------
// Bins — grouped once, by a key
// ---------------------------------------------------------------------------

/** A bin that several of a mark's channels are edges of, and the key it is grouped by. */
export interface BinKey {
	/** The key's column in the grouped query. */
	alias: string;
	/** The key as SQL over the source rows (`binKeySQL`). */
	sql: string;
	/** The channels that are edges of this bin, each with its own offset. */
	channels: [channel: string, bin: BinPadding][];
}

/**
 * The bins a query groups by ONCE: each bin that two or more group channels are
 * edges of (a histogram's `x1` and `x2`; a binned path's `x`, `x1` and `x2`).
 * Grouping by every edge evaluates every edge's expression for every source
 * row, to arrive at the same groups; measured on native DuckDB, a histogram's
 * query costs 1.5 to 1.8 times the keyed form for numeric bins, 2.3 to 2.8 for
 * time bins.
 *
 * Channels share a bin when their padding has the same source and the same
 * bins, whatever their offsets. A NUMERIC bin with one channel is left as it
 * is: its edge is one expression either way. A TIME bin is keyed whatever
 * number of channels it has: its edge is an f32 of seconds from the scale's
 * origin, and far from it many buckets share one, so grouping by the edge
 * would merge them. Empty when the parts do not say which
 * channel each GROUP BY entry is (`groupByChannels`).
 */
export function sharedBinKeys(parts: QueryParts): BinKey[] {
	const { bins, groupByChannels } = parts;
	if (!bins || !groupByChannels) return [];
	// A window-only mark is grouped too: its inner query (splitWindowSelect).
	if (!parts.hasAggregates && !parts.hasWindowAggregates) return [];
	const idOf = (bin: BinPadding) =>
		bin.kind === 'number'
			? `n|${bin.source}|${bin.min}|${bin.alpha}`
			: `t|${bin.source}|${bin.interval}|${bin.t0}`;
	// A channel dropped for NULLs (`nulls="drop"`) is filtered by its own
	// expression on the base scan, where a keyed bin's edges are not: its bin
	// keeps the one-level form. Marks drop categorical channels only, so this
	// takes a binned channel on a band scale.
	const dropped = new Set<string>();
	for (const { channel } of parts.nullDrops ?? []) {
		if (bins[channel]) dropped.add(idOf(bins[channel]));
	}
	const byBin = new Map<string, BinKey>();
	for (const channel of groupByChannels) {
		const bin = bins[channel];
		if (!bin) continue;
		const id = idOf(bin);
		if (dropped.has(id)) continue;
		let key = byBin.get(id);
		if (!key) byBin.set(id, (key = { alias: '', sql: binKeySQL(bin), channels: [] }));
		key.channels.push([channel, bin]);
	}
	const shared = [...byBin.values()].filter(
		(key) => key.channels.length > 1 || key.channels[0][1].kind === 'time'
	);
	shared.forEach((key, i) => (key.alias = `${BIN_KEY_PREFIX}${i}`));
	return shared;
}

/** The bucket (`binKeySQL`) of each time bin a query groups by, each once. */
function timeBuckets(parts: QueryParts): string[] {
	const { bins, groupByChannels } = parts;
	if (!bins || !groupByChannels) return [];
	const keys = new Set<string>();
	for (const channel of groupByChannels) {
		const bin = bins[channel];
		if (bin?.kind === 'time') keys.add(binKeySQL(bin));
	}
	return [...keys];
}

/** The prefix of a bin key's column, in a grouped query and in a preagg table. */
export const BIN_KEY_PREFIX = '__bin';

/**
 * The grouped base of a query in two levels, for what is cheaper computed once
 * per group than once per source row:
 *
 *   SELECT edge(k) AS x1, edge(k) AS x2, id AS fill, y       -- over the groups
 *   FROM (SELECT <key> AS k, <value> AS fill, <aggregates> AS y
 *         FROM t WHERE ... GROUP BY <key>, <value>) AS __binned
 *   LEFT JOIN <dim> AS __d0 ON __binned.fill IS NOT DISTINCT FROM __d0.value ...
 *
 * - Bins grouped by key (`binKeys`): the edges are `binEdgeSQL` of the key,
 *   the formula `dense()` writes a padded row's with, so a row's edges are
 *   the same bits as before and as its padding.
 * - Ids joined after grouping (`parts.idJoins`): the inner level groups by the
 *   field's value and the outer maps it to its id, exactly as the identity
 *   view does per row (IS NOT DISTINCT FROM, so NULL gets its id; real rows
 *   only, so an Other bucket's row, whose value is NULL too, does not match;
 *   -1 for a value the dim does not hold), as REAL like every id channel.
 *
 * The outer level has exactly the select's aliases, in its order, so the
 * transforms that wrap it see what they saw. A query that does not aggregate
 * is not grouped: its ids are then joined per row, with the same result.
 */
function groupedBase(
	table: string,
	parts: QueryParts,
	binKeys: BinKey[],
	filters: ExprNode[]
): SelectQuery {
	const { selectDef, nonAggregateGroupBy, groupByChannels = [], idJoins = [] } = parts;
	const edgeOf = new Map<string, string>();
	const inner: Record<string, ExprNode> = {};
	const groupBy: ExprNode[] = [];
	// A key's column, by the key's own SQL: a select entry that IS a key (a
	// window's exact order value, the bucket its bins are grouped by) reads the
	// key's column, and is neither computed nor grouped by a second time.
	const keyColumn = new Map<string, string>();
	for (const key of binKeys) {
		const keyExpr = sql([key.sql] as unknown as TemplateStringsArray) as ExprNode;
		inner[key.alias] = keyExpr;
		groupBy.push(keyExpr);
		const k = sqlColumn(key.alias).toString();
		keyColumn.set(key.sql, k);
		for (const [channel, bin] of key.channels) edgeOf.set(channel, binEdgeSQL(bin, k));
	}
	const isKey = (channel: string) =>
		isWindowTimeColumn(channel) && keyColumn.has(String(selectDef[channel]));
	nonAggregateGroupBy.forEach((expr, i) => {
		if (!edgeOf.has(groupByChannels[i]) && !isKey(groupByChannels[i])) {
			groupBy.push(expr as ExprNode);
		}
	});
	// An unbinned time channel's exact value, beside the f32 it is drawn as.
	if (parts.hasAggregates || binKeys.length > 0) {
		for (const key of exactTimeKeys(parts)) {
			groupBy.push(sql([key] as unknown as TemplateStringsArray) as ExprNode);
		}
	}
	// With a dim joined, a channel is named through the grouped rows' alias: a
	// dim has columns of its own (value, label, id), and a channel may be
	// called the same.
	const joined = new Map(idJoins.map((join, i) => [join.channel, i]));
	const fromGroups = (channel: string): ExprNode =>
		joined.size === 0
			? (sqlColumn(channel) as ExprNode)
			: (sql([`${GROUPED}.${ident(channel)}`] as unknown as TemplateStringsArray) as ExprNode);
	const outer: Record<string, ExprNode> = {};
	for (const [channel, expr] of Object.entries(selectDef)) {
		if (expr == null) continue;
		if (isKey(channel)) {
			outer[channel] = sql([keyColumn.get(String(expr))!] as unknown as TemplateStringsArray);
			continue;
		}
		const edge = edgeOf.get(channel);
		if (edge !== undefined) {
			// NULL (a NULL source) to NaN, as castReal gives every channel.
			outer[channel] = sql([
				`coalesce(${edge}, 'NaN'::REAL)`
			] as unknown as TemplateStringsArray) as ExprNode;
			continue;
		}
		inner[channel] = (typeof expr === 'string' ? sqlColumn(expr) : expr) as ExprNode;
		const join = joined.get(channel);
		outer[channel] =
			join === undefined
				? fromGroups(channel)
				: (sql([
						`CAST(COALESCE(${ID_JOIN}${join}.id, -1) AS REAL)`
					] as unknown as TemplateStringsArray) as ExprNode);
	}
	// Each time bin's edges exactly, beside their channels (sql/bin's
	// BIN_EDGE_PREFIX): of the key, as the edges are.
	for (const key of binKeys) {
		const k = sqlColumn(key.alias).toString();
		for (const [channel, bin] of key.channels) {
			if (bin.kind !== 'time' || !(channel in outer)) continue;
			outer[binEdgeAlias(channel)] = sql([
				binEdgeExactSQL(bin, k)
			] as unknown as TemplateStringsArray) as ExprNode;
		}
	}
	const grouped = Query.from(table).select(inner);
	if (parts.hasAggregates || binKeys.length > 0) grouped.groupby(groupBy);
	if (filters.length > 0) grouped.where(and(filters));
	if (idJoins.length === 0) return Query.from({ [GROUPED]: grouped }).select(outer);
	const joins = idJoins
		.map(
			(join, i) =>
				`${join.below === undefined ? 'LEFT JOIN' : 'JOIN'} ${ident(join.dim)} AS ${ID_JOIN}${i} ` +
				`ON ${dimMatch(`${GROUPED}.${ident(join.channel)}`, `${ID_JOIN}${i}`)}` +
				(join.below === undefined ? '' : ` AND ${ID_JOIN}${i}.id < ${Math.floor(join.below)}`)
		)
		.join(' ');
	return Query.from(
		sql([`(${grouped}) AS ${GROUPED} ${joins}`] as unknown as TemplateStringsArray)
	).select(outer);
}

/** The grouped rows' alias in `groupedBase`, and the prefix of a joined dim's. */
const GROUPED = '__binned';
const ID_JOIN = '__d';

// ---------------------------------------------------------------------------
// Measures — what a row with no data holds
// ---------------------------------------------------------------------------

/** Aggregates whose value over no rows is zero. */
const ZERO_OVER_NOTHING = new Set(['count', 'sum']);

/**
 * The measure channels of `select` whose value over no rows is NO VALUE, where
 * a count or a sum of none is 0: a mean, a minimum, a maximum, a median, and
 * any expression over aggregates (a ratio of sums is a mean). For a mark that
 * draws rows as points along a path, a padded row is a gap in these channels
 * (MarkConfig.gaps).
 *
 * "No value" is the safe reading of an expression that cannot be classified:
 * a gap where a zero was meant shows less than there is, a zero where a gap
 * was meant shows something false.
 */
export function gapChannels(select: Record<string, unknown>): string[] {
	const gaps: string[] = [];
	for (const channel of measureChannels(select)) {
		const aggregate = unwrapCast(select[channel]) as { type?: string; name?: string };
		const zero =
			aggregate.type === 'AGGREGATE' &&
			typeof aggregate.name === 'string' &&
			ZERO_OVER_NOTHING.has(aggregate.name.toLowerCase());
		if (!zero) gaps.push(channel);
	}
	return gaps;
}

/**
 * `expr` without the numeric wrapping a channel may already carry: a CAST, and
 * `castReal`'s COALESCE of one to NaN. What is inside is still the aggregate.
 */
function unwrapCast(expr: unknown): unknown {
	let node = expr as { type?: string; name?: string; expr?: unknown; args?: unknown[] };
	for (;;) {
		if (node?.type === 'CAST' && node.expr) node = node.expr as typeof node;
		else if (
			node?.type === 'FUNCTION' &&
			node.name?.toLowerCase() === 'coalesce' &&
			node.args?.length === 2
		)
			node = node.args[0] as typeof node;
		else return node;
	}
}

/** The channels that place a row: where its point is drawn (`spread`: how far across its band). */
const POSITIONAL = new Set(['x', 'x1', 'x2', 'y', 'y1', 'y2', 'spread']);

/** Whether `channel` places a row, as opposed to colouring or sizing it. */
export function isPositionalChannel(channel: string): boolean {
	return POSITIONAL.has(channel);
}

/**
 * The gap channels of a mark that draws rows as points along a path: the
 * POSITIONAL measures with no value over no rows (`gapChannels`). Only those
 * decide whether a point is drawn. A colour that is a mean keeps its padded 0:
 * a count line coloured by a mean still draws its padded points, at 0, and
 * a NaN colour on a drawn point is nothing the colour scale has an answer for.
 */
export function pathGapChannels(select: Record<string, unknown>): string[] {
	return gapChannels(select).filter(isPositionalChannel);
}

/**
 * The gap channels of a mark that draws each row on its own (a dot, a tick, a
 * whisker, a box): a mean, a median or an extreme of no rows is nowhere, not
 * at 0. Not the far end of a length from 0, whose other end is no channel: a
 * bar of a mean over no rows shrinks to nothing, as a bar of a count does.
 */
export function rowGapChannels(select: Record<string, unknown>): string[] {
	const OTHER_END: Record<string, string> = { x1: 'x2', x2: 'x1', y1: 'y2', y2: 'y1' };
	return pathGapChannels(select).filter((c) => !(c in OTHER_END) || OTHER_END[c] in select);
}

/** The channels of `select` that are aggregates: its measures, in select order. */
export function measureChannels(select: Record<string, unknown>): string[] {
	const measures: string[] = [];
	for (const channel in select) {
		const expr = select[channel];
		if (expr == null || !isNode(expr)) continue;
		if (isAggregateExpression(expr as ExprNode) && !isWindowExpression(expr))
			measures.push(channel);
	}
	return measures;
}

// ---------------------------------------------------------------------------
// Assembly — the one sequence every query path follows
// ---------------------------------------------------------------------------

/** Output aliases a query exposes to whatever wraps it. */
function selectAliases(query: Query): string[] {
	const sel = (query as unknown as { _select?: { alias?: string }[] })._select;
	if (!Array.isArray(sel)) return [];
	return sel.map((s) => s.alias).filter((a): a is string => !!a);
}

/**
 * The outermost ORDER BY: a leading facet, then the transforms' alignment, then
 * the mark's preference, each channel once.
 *
 * ALIGNMENT AHEAD OF PREFERENCE. A mark handing its rows to the GPU as an array
 * indexed by category needs row `i` to be the same category on every update,
 * and only the leading terms decide that; everything after is a tiebreaker. An
 * earlier version put alignment LAST, reasoning that a connected mark's order
 * should win and that for these marks the two could not disagree. Both halves
 * were wrong: a bar mark with a series emits `fill, x`, so rows came back grouped
 * by colour, and because a padded row's `fill` is a sentinel the permutation
 * changed with whichever categories a filter emptied. The tiebreakers still
 * keep series segments contiguous WITHIN a category, which is what stacking
 * needs.
 *
 * A facet still leads, so each cell's rows stay contiguous; the alignment within
 * a cell is unchanged by it.
 *
 * ON THE OUTERMOST QUERY, never inside a transform. A bar mark stacks by default,
 * so the aligned result is wrapped, and a subquery's ORDER BY does not bind the
 * outer one — the stack's window PARTITIONs by the same column, the optimiser
 * re-partitions, and the surviving order is the window operator's. An inner
 * ORDER BY looks right, verifies right against the database in isolation, and is
 * discarded one level up.
 */
export function outerOrder(
	preference: string[] | null,
	alignment: string[] | null
): string[] | null {
	if (!alignment || alignment.length === 0) return preference;
	const order: string[] = [];
	const add = (channel: string) => {
		if (!order.includes(channel)) order.push(channel);
	};
	if (preference?.[0] === '__facet') add('__facet');
	for (const channel of alignment) add(channel);
	for (const channel of preference ?? []) add(channel);
	return order;
}

/**
 * Assemble a Query from cached parts + per-call filter.
 *
 * Order is fixed and shared by the flat, window-CTE, and preagg paths:
 *
 *   SELECT parts.selectDef FROM table [GROUP BY dims]
 *   WHERE filter AND nullDrops      — on the base scan, so transform CTEs
 *                                     (topN ranking etc.) see filtered rows
 *   → SQL transforms (CTE wrapping)
 *   → [window CTE: outer SELECT applies window fns over the inner result]
 *   → ORDER BY outerOrder(...)      — alignment, then orderChannels; outermost
 *   → LIMIT
 *
 * Callers decide what is CAST-wrapped by preparing parts.selectDef with
 * castNumeric(); assembly never inspects expression types.
 */
export function assembleQuery(opts: AssembleOptions): Query {
	const {
		table,
		parts,
		filter = [],
		transformCompiler,
		limit,
		window,
		skipRowFilters,
		binWindow = null
	} = opts;
	const { selectDef, nonAggregateGroupBy, hasAggregates, hasSQLTransforms, orderChannels } = parts;

	const idJoins = parts.idJoins ?? [];
	const allFilters = [
		...(filter as ExprNode[]),
		...nullDropPredicates(parts.nullDrops ?? [], selectDef, idJoins)
	];

	// A having() names aggregates over the source rows and is added to the query
	// it is handed: it needs the one-level form.
	const binKeys = transformCompiler.hasHaving() ? [] : (parts.binKeys ?? sharedBinKeys(parts));
	let q: SelectQuery;
	// The row filters are in the query already: inside, with the other filters.
	let rowFiltersApplied = skipRowFilters;
	if (idJoins.length > 0 && transformCompiler.hasHaving()) {
		// The condition would land on the joined level, over the groups.
		throw new Error('A query with having() cannot join its ids after grouping.');
	}
	if (binKeys.length > 0 || idJoins.length > 0) {
		// Inside, with the other filters: the outer level has no source columns.
		if (!skipRowFilters) allFilters.push(...transformCompiler.rowFilters());
		rowFiltersApplied = true;
		q = groupedBase(table, parts, binKeys, allFilters);
	} else {
		// The one-level form: a time bin's exact edges are of its bucket, which
		// the query is grouped by (below), so they are of a group's key.
		const exactEdges: Record<string, ExprNode> = {};
		if (hasAggregates && nonAggregateGroupBy.length > 0) {
			for (const channel of parts.groupByChannels ?? []) {
				const bin = parts.bins?.[channel];
				if (bin?.kind !== 'time' || selectDef[channel] == null) continue;
				exactEdges[binEdgeAlias(channel)] = sql([
					binEdgeExactSQL(bin, binKeySQL(bin))
				] as unknown as TemplateStringsArray) as ExprNode;
			}
		}
		q = Query.from(table).select({ ...(selectDef as Record<string, ExprNode>), ...exactEdges });
		if (hasAggregates && nonAggregateGroupBy.length > 0) {
			// The one-level form (a having()): grouped by every edge, and by
			// each time bin's bucket beside them. The edges are functions of
			// the bucket, so the groups are the buckets; by the edges alone,
			// buckets that share an edge's f32 far from the origin would merge.
			q.groupby([
				...(nonAggregateGroupBy as ExprNode[]),
				...[...timeBuckets(parts), ...exactTimeKeys(parts)].map((key) =>
					sql([key] as unknown as TemplateStringsArray)
				)
			]);
		}
		if (allFilters.length > 0) {
			q.where(and(allFilters));
		}
	}

	let result: Query = q;
	if (hasSQLTransforms) {
		result = transformCompiler.applyToQuery(
			q,
			{
				groupKeys: parts.groupKeys,
				bins: parts.bins ?? null,
				padded: parts.padded ?? false,
				binWindow
			},
			{ skipRowFilters: rowFiltersApplied }
		);
	}

	if (window) {
		const outerSelect: Record<string, unknown> = {};
		// Project what the CTE ACTUALLY exposes, not only what selectDef declared.
		// A SQL transform can add columns — stack's y0/y1, topN's rank — and
		// rebuilding the projection from selectDef alone silently drops them, so a
		// transform's output would survive every other assembly path and vanish in
		// this one. Purely additive: every selectDef key is still projected
		// exactly as before, including the window channels, which are computed
		// out here and so are not aliases of the inner query.
		const exposed = new Set(Object.keys(selectDef));
		if (hasSQLTransforms) {
			for (const alias of selectAliases(result)) exposed.add(alias);
		}
		for (const ch of exposed) {
			// A declared-but-null channel stays dropped; a transform-added one has
			// no selectDef entry at all and must not be caught by the same test.
			if (ch in selectDef && selectDef[ch] == null) continue;
			// A window's exact order value is the CTE's own: the window reads it
			// there, and no result holds it.
			if (isWindowTimeColumn(ch)) continue;
			outerSelect[ch] = ch in window.channels ? castReal(window.channels[ch]) : sqlColumn(ch);
		}
		result = Query.from(window.cteName)
			.select(outerSelect as Record<string, ExprNode>)
			.with({ [window.cteName]: result });
	}

	// What is true of this query, for the questions asked of the transforms
	// after they ran: ONE object, so the compiler merges it over the mark's
	// config once (TransformCompiler.#configFor).
	const orderFacts = {
		groupKeys: parts.groupKeys,
		bins: parts.bins ?? null,
		// The window too: past the whole extent's row limit, only the window
		// pads, and without it the rows would go unordered.
		binWindow
	};
	/** The result's aliases, once they have been read. */
	let resultAliases: string[] | null = null;

	// The measures the transforms computed in DOUBLE, back to REAL: last, so
	// every transform (and a window over them) saw the DOUBLE values.
	// Only where a transform computes one (stack, normalize, binStat): most
	// marks' reads skip this whole step, on every brush move.
	if (opts.realOutputs && hasSQLTransforms && transformCompiler.hasRealOutputs) {
		const exposed = selectAliases(result);
		resultAliases = exposed;
		const wide = new Set(transformCompiler.realOutputs(exposed, orderFacts));
		if (wide.size > 0) {
			const outer: Record<string, ExprNode> = {};
			for (const alias of exposed) {
				outer[alias] = wide.has(alias)
					? castReal(sqlColumn(alias))
					: (sqlColumn(alias) as ExprNode);
			}
			result = Query.from({ __real: result }).select(outer);
		}
	}

	const alignment = hasSQLTransforms
		? transformCompiler.alignment(Object.keys(selectDef), orderFacts)
		: null;
	const order = outerOrder(orderChannels, alignment);
	if (order) {
		// By each channel, then by its exact edge where the result carries one
		// (a time bin's: sql/bin's BIN_EDGE_PREFIX). Far from the origin, bins
		// narrower than an f32's step share their edges' floats, and by those
		// alone the database returns them in its own order: the rows are then
		// not bin after bin, which is what reads them at stride (the layout, a
		// rebin's map, a fit) and what a path draws.
		// The projection to REAL kept every alias: read once for both.
		const exposed = new Set(resultAliases ?? selectAliases(result));
		result = result.orderby(
			...order.flatMap((ch) => {
				const exact = binEdgeAlias(ch);
				return exposed.has(exact) ? [sqlColumn(ch), sqlColumn(exact)] : [sqlColumn(ch)];
			})
		);
	}
	if (limit) {
		result = result.limit(limit);
	}

	return result;
}

export interface TipExtrasOptions {
	/** The tooltip table the extras are written into. */
	tooltipTable: string;
	/** The table the mark's query reads (not a preagg table). */
	table: string;
	/** The mark's resolved query parts. */
	parts: QueryParts;
	/** The tip expressions, by the column they are written to. */
	tipExtras: Record<string, unknown>;
	/** The mark's selection predicate. */
	filter: unknown[];
	transformCompiler: TransformCompiler;
}

/** The position channels: what a query's time origin (QueryParts.timeOrigins) counts. */
const POSITION_CHANNELS = new Set(['x', 'x1', 'x2', 'y', 'y1', 'y2']);

/**
 * The statement that writes a mark's tip expressions (aggregates, windows) into
 * its tooltip table: the table rebuilt with a column per expression, joined from
 * a sidecar query keyed by the mark's non-aggregate channels. Null when the
 * sidecar cannot be assembled.
 *
 * One statement, so a hover never finds the table half written, and each column
 * takes its expression's own type: a `max` of a date is a DATE, of text a
 * VARCHAR. `ORDER BY rowid` keeps the rows in the order they were written (a
 * table sorted for zone maps stays sorted). The join is NULL-safe, so a row the
 * mark keeps with a NULL key (a NULL category) gets its values too.
 *
 * Of the SQL transforms only the row filters apply to the sidecar: they decide
 * which source rows the aggregates see. The rest (stack, normalize, topN, rank,
 * dense, …) read the mark's value channels, which the sidecar leaves out, and
 * only reshape or reorder the mark's rows. The join keeps the rows the mark
 * kept, so a row they add (an Other bucket, padding) gets NULL.
 */
export function tipExtrasStatement(opts: TipExtrasOptions): string | null {
	const { tooltipTable, table, parts, tipExtras, filter, transformCompiler } = opts;

	// Non-aggregate channel columns — the join keys
	const joinCols: string[] = [];
	for (const [ch, expr] of Object.entries(parts.selectDef)) {
		if (!isAggregateExpression(expr as ExprNode) && !isWindowExpression(expr)) {
			joinCols.push(ch);
		}
	}

	const select: Record<string, unknown> = {};
	for (const ch of joinCols) select[ch] = parts.selectDef[ch];
	Object.assign(select, tipExtras);

	const sidecarParts = buildQueryParts(select, undefined, false);
	// The same rows as the mark: it leaves out what the mark leaves out. Its
	// select holds every non-aggregate channel, so each dropped one is there.
	sidecarParts.nullDrops = parts.nullDrops;
	// And the same keys: a channel the mark's rows hold as an id is one here.
	if (parts.idJoins) sidecarParts.idJoins = parts.idJoins;

	const sidecar = assembleQuery({
		table,
		parts: sidecarParts,
		filter: [...filter, ...transformCompiler.rowFilters()],
		transformCompiler,
		// They are in `filter`: a grouped base would add them a second time.
		skipRowFilters: true
	});
	if (!sidecar) return null;

	const target = ident(tooltipTable);
	const extras = Object.keys(tipExtras)
		.map((col) => `_s.${ident(col)}`)
		.join(', ');
	// The copy holds a time channel as the scale's own seconds: its query's
	// origin added back (tooltip-copy.ts). The sidecar's, the same way.
	const origins = parts.timeOrigins;
	const sidecarSide = (ch: string): string => {
		const origin = POSITION_CHANNELS.has(ch) ? origins?.[ch[0] === 'y' ? 'y' : 'x'] : undefined;
		return origin ? `(CAST(_s.${ident(ch)} AS DOUBLE) + ${origin})` : `_s.${ident(ch)}`;
	};
	const on = joinCols
		.map((ch) => `${target}.${ident(ch)} IS NOT DISTINCT FROM ${sidecarSide(ch)}`)
		.join(' AND ');
	return (
		`CREATE OR REPLACE TEMP TABLE ${target} AS SELECT ${target}.*, ${extras} ` +
		`FROM ${target} LEFT JOIN (${sidecar.toString()}) _s ON ${on} ORDER BY ${target}.rowid`
	);
}

// ---------------------------------------------------------------------------
// A mark's whole query, as SQL
// ---------------------------------------------------------------------------

/**
 * The rows a mark of raw rows would hold, for a count of its points in a
 * view (DensityHost): its own assembly (assembleMarkSQL: the same table,
 * selection and nulls), with x and y and any channel `nulls="drop"` filters
 * by, and no order. A count needs none of the rest: wrapping the whole query
 * sorted every row of the view to count them (181 ms a count of a series
 * line's 2M rows in DuckDB-WASM).
 *
 * It reads `baseTable` when every column it selects and filters on is the
 * base table's (`schema`), and the mark's own relation otherwise: an identity
 * view joins each row to a dim, which a count of x and y does not need unless
 * an id is what is filtered on.
 *
 * `rowsTransformed`: the mark's author has SQL transforms (a filter(), a
 * topN) or a ranking sort, which make or drop rows. The transforms every mark
 * is given (an ungrouped dense() leaves the rows as they are, a fit adds
 * columns) do not, and the lean read leaves them out.
 *
 * `viewFilter`: the view's x-range on the source (view-count.ts), added to
 * the read after the table is chosen: it is fjader's own predicate on the x
 * column, whose verbatim SQL `readsOnly` cannot read and would take for a
 * column of the identity view's.
 *
 * Null for any other mark: one that aggregates, groups, windows, bins, is
 * limited or whose rows are transformed counts what its query makes, so it
 * is counted by wrapping that.
 */
export function rawRowsInViewSource(
	opts: MarkSQLOptions,
	baseTable: string,
	rowsTransformed: boolean,
	viewFilter: readonly unknown[] = []
): string | null {
	const { parts } = opts;
	if (
		rowsTransformed ||
		parts.hasAggregates ||
		parts.hasWindowAggregates ||
		parts.groupKeys ||
		parts.bins ||
		parts.binKeys?.length ||
		opts.limit != null ||
		!('x' in parts.selectDef)
	) {
		return null;
	}
	const keep = new Set(['x', 'y', ...(parts.nullDrops ?? []).map((d) => d.channel)]);
	const selectDef: Record<string, unknown> = {};
	for (const ch of keep) if (ch in parts.selectDef) selectDef[ch] = parts.selectDef[ch];
	const table = readsOnly(selectDef, opts.filter, opts.schema, parts.timeChannels)
		? baseTable
		: opts.table;
	return assembleMarkSQL({
		...opts,
		table,
		parts: { ...parts, selectDef, orderChannels: null, hasSQLTransforms: false },
		filter: [...opts.filter, ...viewFilter],
		limit: undefined,
		cast: false
	});
}

/**
 * Whether every column `selectDef` and `filter` read is in `schema`: a
 * channel's column name, a node's columns. Verbatim SQL (a `sql` template's
 * text, a string clause) cannot be read for the columns it names, so it is
 * not. A time channel is read by its own value (`timeChannels`): its offset
 * from the axis's origin is fjader's own template, whose text names no
 * column.
 */
function readsOnly(
	selectDef: Record<string, unknown>,
	filter: readonly unknown[],
	schema: Map<string, ColumnSchema> | null,
	timeChannels?: Map<string, ExprNode>
): boolean {
	if (!schema) return false;
	for (const [channel, selected] of Object.entries(selectDef)) {
		const value = timeChannels?.get(channel) ?? selected;
		if (typeof value === 'string') {
			if (!schema.has(value)) return false;
		} else if (isNode(value)) {
			if (!readsColumnsOnly(value as ExprNode, schema)) return false;
		} else if (typeof value !== 'number') {
			return false;
		}
	}
	for (const clause of filter) {
		if (!isNode(clause) || !readsColumnsOnly(clause as ExprNode, schema)) return false;
	}
	return true;
}

/** Whether `node` names its columns as nodes, each in `schema`, and holds no verbatim SQL. */
function readsColumnsOnly(node: ExprNode, schema: Map<string, ColumnSchema>): boolean {
	let verbatim = false;
	walk(node, (n) => {
		if (n.type !== 'VERBATIM') return;
		verbatim = true;
		return -1;
	});
	if (verbatim) return false;
	for (const col of collectColumns(node)) if (!schema.has(col.column)) return false;
	return true;
}

/** What a mark's query is assembled from, and for whom. */
export interface MarkSQLOptions {
	/** The relation the mark reads: its table, or its identity view (one with id columns it selects). */
	table: string;
	parts: QueryParts;
	/** For the window split's and the casts' type decisions; null: none are known. */
	schema: Map<string, ColumnSchema> | null;
	transformCompiler: TransformCompiler;
	/** The selection's filter. The window's own source filter is added here. */
	filter: readonly unknown[];
	/** The bin window the query is over, or null: the whole extent. */
	binWindow: BinWindow | null;
	limit?: number;
	/**
	 * Wrap the numeric channels in REAL casts, as a mark's own read has them
	 * (the GPU draws f32, and a cast column arrives as a Float32Array). Not
	 * for a query something else reads: a tooltip shows the values, a fit
	 * takes their extent, and neither should see them rounded to f32 or a
	 * NULL made NaN.
	 */
	cast: boolean;
}

/**
 * A mark's query as SQL: the ONE assembly. The engine sends it (cast), and
 * what describes the rows a mark holds wraps it (not cast): its tooltip
 * table, a count of its points in view, a fit by query. So the two cannot
 * differ in what they select, group, pad or order.
 *
 * - A windowed binned mark aggregates only the rows its window can hold
 *   (windowSourceFilter).
 * - Window aggregates (a rolling mean): DuckDB requires the inner
 *   aggregate's columns to be in GROUP BY or inside a regular aggregate, so
 *   the query is split into an inner GROUP BY and an outer window CTE.
 */
export function assembleMarkSQL(opts: MarkSQLOptions): string | null {
	const { table, parts, schema, transformCompiler, binWindow, limit } = opts;
	const range = windowSourceFilter(parts, transformCompiler, binWindow);
	const filter = (range ? [...opts.filter, range] : opts.filter) as unknown[];

	if (parts.hasWindowAggregates) {
		// The split casts the group channels and names them in its windows: a
		// value still to be joined to its id is neither. A mark with a window
		// reads id columns (MarkLifecycleV2 #joinsIdsAfterGrouping).
		if (parts.idJoins?.length) {
			throw new Error('A query with a window aggregate cannot join its ids after grouping.');
		}
		const split = splitWindowSelect(
			parts.selectDef,
			parts.passthroughChannels,
			schema,
			parts.binColumns,
			{ channels: parts.timeChannels, bins: parts.bins }
		);
		return assembleQuery({
			table,
			parts: {
				...parts,
				selectDef: split.innerSelect,
				nonAggregateGroupBy: split.innerGroupBy,
				groupByChannels: split.innerGroupChannels,
				hasAggregates: true
			},
			filter,
			transformCompiler,
			limit,
			binWindow,
			realOutputs: opts.cast,
			window: { channels: split.windowChannels, cteName: '__window_cte' }
		}).toString();
	}

	let selected = parts;
	if (opts.cast) {
		// So DuckDB returns each numeric channel as a Float32Array.
		const castSelectDef: Record<string, unknown> = {};
		for (const [ch, expr] of Object.entries(parts.selectDef)) {
			// A value its id is joined from stays as it is: the join compares it
			// with the dim's, which has the column's own type. The id comes REAL.
			const joined = parts.idJoins?.some((join) => join.channel === ch);
			castSelectDef[ch] = joined ? expr : castNumeric(expr, schema, ch);
		}
		selected = { ...parts, selectDef: castSelectDef };
	}
	return assembleQuery({
		table,
		parts: selected,
		filter,
		transformCompiler,
		limit,
		binWindow,
		realOutputs: opts.cast
	}).toString();
}
