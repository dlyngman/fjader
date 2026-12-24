/**
 * Preagg planning: what a preagg table for a mark and a selection source looks
 * like, the SQL that builds and reads it, and the checks that decide whether
 * it still answers. Pure functions over a mark's query descriptor and the
 * categorical identity; the state they work on (each mark's tables, the build
 * queue, row counts) lives in Preagg.
 *
 * The table shape follows @uwdata/mosaic-core 0.21's PreAggregator
 * (packages/mosaic/core/src/preagg/): the active dimensions as GROUP BY
 * columns, sufficient statistics for the aggregates, and a name hashed from
 * the query. Copyright (c) 2023-2025, UW Interactive Data Lab. BSD 3-Clause
 * License; see NOTICE.
 */

import {
	isAggregateExpression,
	isNode,
	collectColumns,
	column,
	and,
	isBetween,
	literal,
	Query,
	collectAggregates,
	sql as sqlTag,
	type ExprNode,
	type WindowNode
} from '@uwdata/mosaic-sql';
import { BITMAP_MIN_IDS, idBitmapPredicate, togglePredicate } from '../toggle-predicate';
import { isWindowTimeColumn } from '$lib/sql/window-time';
import {
	rewriteForPreagg,
	buildBinExpr,
	binsFineEnough,
	BIN_WINDOW_MARGIN,
	type BrushActivation
} from '../sufficient-statistics';
import {
	assembleQuery,
	castNumeric,
	castMeasure,
	gapChannels,
	sharedBinKeys,
	BIN_KEY_PREFIX,
	type BinKey,
	type QueryParts
} from '$lib/query-engine/query-builder';
import type { MarkHandle, QueryParams } from '../MarkHandle.svelte';
import type { CategoricalIdentity, DimValue } from '../categorical-identity';
import type {
	Clause,
	CrossfilterSelection,
	FilterExpr,
	MarkRoute
} from '../CrossfilterSelection.svelte';
import type { QueryDescriptor } from '../QueryEngine';
import { dimMatch, ident } from '$lib/sql/text';
import { LINEAR_SPACE, spaceKey, toSpace, type ScaleSpace } from '$lib/scales/scale-space';

/** What planning needs from the categorical identity. */
export type PreaggIdentity = Pick<
	CategoricalIdentity,
	'values' | 'dimCovers' | 'sqlFor' | 'dimTable' | 'identity'
>;

/**
 * How a source selects, one entry per active dimension: a pixel-binned
 * continuous column (`bin`, with the data extent when known, for the size
 * guard), or a categorical field (`value`, keyed by its identity key).
 */
export type ActiveDim =
	| ({ kind: 'bin'; extent?: [number, number] } & BrushActivation)
	| { kind: 'value'; field: string };

/** What activate() needs to know about a source, as FilterGroup sees it at hover time. */
export interface ActivationSource {
	sourceId: string;
	/**
	 * The source's categorical field (identity key), or null for a brush or a
	 * tuple. With the registrations, decides which marks the source would
	 * filter: a mark that reads this field dims by it and needs no table.
	 */
	categoricalKey: string | null;
	dims: ActiveDim[];
	/**
	 * For a source with bin dims: writes its current view, `[d0, d1, pixel
	 * extent]` per bin dim, into `out`. Read on every query, so it must not
	 * allocate.
	 */
	view?: (out: Float64Array) => void;
	/**
	 * The space of a bin dim's axis now, by the dim's place among the bin dims:
	 * a scale's type can change with no new hover. Read on every query, so it
	 * must not allocate. Absent, or undefined: as when the table was built.
	 */
	spaceOf?: (bin: number) => ScaleSpace | undefined;
}

/** What a preagg table was built from. It serves brush queries only while this still holds. */
export interface PreaggBasis {
	/** Query parts, compared by reference ($derived memoization keeps them stable). */
	parts: QueryParts;
	/** The source whose clause the table answers instead of baking in. */
	activeSourceId: string;
	/** What the active dims' columns are: bin column, or value field. A bin
	 *  dim's view is checked separately (binFitsView). */
	dimsKey: string;
	/** The clause objects baked into the table, in selection insertion order.
	 *  Refreshed when new objects turn out to give the same SQL. */
	bakedClauses: Clause[];
	/** The source's current view, for the bin resolution check (bin dims only). */
	view: ((out: Float64Array) => void) | null;
	/** The spaces of the source's axes now (ActivationSource.spaceOf). */
	spaceOf: ((bin: number) => ScaleSpace | undefined) | null;
}

/** The filter-independent parts of a preagg table's SELECT. */
export interface PreaggCreation {
	table: string;
	select: Record<string, ExprNode>;
	groupby: ExprNode[];
	orderby: ExprNode[];
	/**
	 * The mark's own row filters (`filter()`), applied to the source rows inside the
	 * build: the table groups them away, so the read could not apply them.
	 */
	where: ExprNode[];
	/**
	 * Fields grouped by value inside and mapped to their ids on the grouped
	 * result: `raw` is the inner column, `alias` the id column, `dim` the dim
	 * table joined on value. An active dim the mark does not group by, and the
	 * mark's own channels whose ids it joins after grouping (QueryParts.idJoins):
	 * those are `real`, the type an id channel has in every table and result.
	 * Empty for every other table.
	 */
	joins: Array<{ raw: string; alias: string; dim: string; real?: boolean; below?: number }>;
	/**
	 * The mark's padding rows, held in the table so its reads need no padding
	 * (see TransformCompiler.padRows), or null. `rows` is their SELECT over
	 * every channel; the table takes its group channels (`dims`), 0 for every
	 * partial (`partials`: count and sum only, for which 0 adds nothing), and
	 * `__pad` true. Source rows whose bin is NULL are left out (in `where`):
	 * those bins are never drawn, and padding a base read drops them too.
	 */
	pad: { rows: string; dims: string[]; partials: string[] } | null;
	/**
	 * The mark's bins held as keys: one column each (`alias`), grouped by, in
	 * place of a column per edge channel. A read derives the edges from the key
	 * with the formula a base read uses (query-builder's sharedBinKeys), so a
	 * mark's rows are the same bits from either. Empty for every other table.
	 */
	binKeys: BinKey[];
}

/** The column marking a preagg table's padding rows; real rows hold false. */
export const PAD_COLUMN = '__pad';

/**
 * How each active dim appears in a preagg table. A `bin` dim is a pixel-bin
 * index over a window (`buildBinExpr`, in `space`): bins 0 .. bins - 1 from d0, with -1
 * and `bins` for everything outside it. A `value` dim is a column holding the
 * field's ids (`byId`) or its raw values, in the source's field order.
 */
export type ActiveMeta =
	| {
			kind: 'bin';
			alias: string;
			space: ScaleSpace;
			d0: number;
			scaleFactor: number;
			bins: number;
	  }
	| { kind: 'value'; field: string; column: string; byId: boolean };

/**
 * A group key of a planned table, for the size guard: how many groups it has
 * (null: unknown), and the one source column it bins, if it bins exactly one,
 * so a key on a column the mark already groups by is not counted twice.
 */
export interface GroupKey {
	column: string | null;
	groups: number | null;
	/**
	 * For a mark's key over several columns: the mark's own bins per binned
	 * source column (from its query parts, see binCounts), so a bin dim on one
	 * of them merges into the key instead of multiplying it.
	 */
	columns?: ReadonlyMap<string, number>;
}

export interface PreaggState {
	table: string;
	/** The SELECT the table was created from. Its hash names the table. */
	sql: string;
	basis: PreaggBasis;
	creation: PreaggCreation;
	/** Clause objects already found to give different SQL, so frames that
	 *  still see them go to the base table without rebuilding the SQL. */
	mismatch: Clause[] | null;
	/** Rewritten select expressions that recombine partials at query time. */
	outputSelect: Record<string, ExprNode>;
	/** The active dims as the table holds them, for the query-time filter. */
	activeMeta: ActiveMeta[];
	/** Window channels needing CTE wrapping in the preagg query. */
	windowChannels: Record<string, import('@uwdata/mosaic-sql').WindowNode> | null;
	/** The table's read, kept between brush moves (preaggQuerySQL). */
	templates?: ReadTemplates;
}

/**
 * The preagg table a mark would build for a source's active dims, or null
 * when the mark cannot be pre-aggregated (no aggregates, or an aggregate that
 * does not decompose).
 *
 * A `value` dim's column is resolved per mark:
 * 1. The mark already groups by the field (a channel it states as the field's
 *    id channel, QueryParts.categoricalKeys): nothing is added; the filter
 *    goes on that channel, which the table holds as ids whether the mark
 *    reads an id column or joins its ids after grouping.
 * 2. The field's dim covers the mark's base table, so every non-NULL value
 *    has an id: the field is grouped by value inside and mapped to its ids
 *    on the grouped result, a join over thousands of rows rather than a
 *    view's join over every row.
 * 3. Otherwise the field's values themselves, filtered with the toggle's own
 *    predicate over that column.
 *
 * Also returns the active dims' group keys, for the size guard.
 */
export function planPreagg(
	descriptor: QueryDescriptor,
	dims: ActiveDim[],
	identity: PreaggIdentity
): {
	creation: PreaggCreation;
	outputSelect: Record<string, ExprNode>;
	activeMeta: ActiveMeta[];
	windowChannels: Record<string, WindowNode> | null;
	activeKeys: GroupKey[];
} | null {
	const { parts, table, baseTable, schema } = descriptor;
	if (!parts.hasAggregates && !parts.hasWindowAggregates) return null;
	// A having() on a preagg table would count its groups, not the source rows, and
	// return the wrong rows without an error. The built-in transforms add none; see
	// TransformCompiler.hasHaving for why, and for what supporting it would take.
	if (descriptor.transformCompiler.hasHaving()) return null;

	// Analyze selectDef for preagg compatibility
	const binKeys = sharedBinKeys(parts);
	const analysis = rewriteForPreagg(
		parts.selectDef,
		parts.passthroughChannels,
		binKeys,
		parts.binColumns,
		{ channels: parts.timeChannels, bins: parts.bins }
	);
	if (!analysis) return null; // unsupported (window/distinct)
	const { preaggCols, outputSelect, preaggGroupBy } = analysis;

	const activeMeta: ActiveMeta[] = [];
	const activeGroupBy: ExprNode[] = [];
	const binOrder: ExprNode[] = [];
	const joins: PreaggCreation['joins'] = [];
	const activeKeys: GroupKey[] = [];

	dims.forEach((dim, i) => {
		const alias = `__active${i}`;
		if (dim.kind === 'bin') {
			const { expr, space, d0, scaleFactor, bins } = buildBinExpr(
				dim.columnRef,
				dim.domain,
				dim.pixelExtent,
				dim.space
			);
			preaggCols[alias] = expr;
			activeGroupBy.push(column(alias));
			binOrder.push(column(alias));
			activeMeta.push({ kind: 'bin', alias, space, d0, scaleFactor, bins });
			// The window's bins plus the two edge bins, or fewer when the data
			// spans less than the window at this resolution.
			const dataSpan = dim.extent
				? toSpace(space, dim.extent[1]) - toSpace(space, dim.extent[0])
				: Infinity;
			// Not a number for an extent the space has no place for (0 on a log axis).
			const dataBins = Number.isFinite(dataSpan) ? Math.ceil(dataSpan * scaleFactor) + 1 : Infinity;
			const binned = collectColumns(dim.columnRef);
			activeKeys.push({
				column: binned.length === 1 ? binned[0].column : null,
				groups: Math.min(bins + 2, dataBins)
			});
			return;
		}

		const { field } = dim;
		const channel = idChannelFor(parts, field);
		if (channel) {
			// Case 1: already a group key of the mark.
			activeMeta.push({ kind: 'value', field, column: channel, byId: true });
			return;
		}
		// One more group for -1: a value the dim does not hold yet. NULL has an id
		// of its own, counted in the values.
		const idGroups = identity.values(field).length + 1;
		if (identity.dimCovers(field, baseTable)) {
			// Case 2: grouped by the raw value, the dim joined to the groups
			// (realRowsSQL). The mark's own view has no id column for a field the
			// mark does not use, and a join over the groups costs nothing beside
			// one over every row.
			const raw = `__raw${i}`;
			preaggCols[raw] = fieldExpr(identity.sqlFor(field), field);
			activeGroupBy.push(column(raw));
			joins.push({ raw, alias, dim: identity.dimTable(field) });
			activeMeta.push({ kind: 'value', field, column: alias, byId: true });
			activeKeys.push({ column: null, groups: idGroups });
			return;
		}
		// Case 3.
		preaggCols[alias] = fieldExpr(identity.sqlFor(field), field);
		activeGroupBy.push(column(alias));
		activeMeta.push({ kind: 'value', field, column: alias, byId: false });
		activeKeys.push({ column: null, groups: null });
	});

	const pad = analysis.windowChannels ? null : padPlan(descriptor, preaggCols, binKeys);

	// CAST-wrap dimension preaggCols (bake CAST into the preagg table).
	// Partial-aggregate and active columns stay raw for recombination.
	const idJoins = parts.idJoins ?? [];
	for (const [ch, expr] of Object.entries(preaggCols)) {
		if (ch.startsWith('__ps') || ch.startsWith('__active') || ch.startsWith('__raw')) continue;
		// A value its id is joined from keeps its type, which is the dim's.
		if (idJoins.some((join) => join.channel === ch)) continue;
		// A bin key keeps its own type: the edges are computed from it.
		if (ch.startsWith(BIN_KEY_PREFIX)) continue;
		// A window's exact order value is a date or a timestamp, never a number.
		if (isWindowTimeColumn(ch)) continue;
		if (isAggregateExpression(expr)) continue;
		preaggCols[ch] = castNumeric(expr, schema, ch) as ExprNode;
	}

	// The mark's own channels whose ids are joined after grouping: the table is
	// grouped by the value and holds the id, as the mark's base read is and
	// does, so a read of the table finds the column a read through an identity
	// view would have built. After the padding plan, which lists the channel
	// among the table's dims by its own name.
	idJoins.forEach(({ channel, dim, below }, k) => {
		const value = preaggCols[channel];
		if (!value) return;
		const raw = `__rawc${k}`;
		delete preaggCols[channel];
		preaggCols[raw] = value;
		// A capped join (IdJoin.below) caps the table as it caps the base read.
		joins.push({ raw, alias: channel, dim, real: true, ...(below !== undefined && { below }) });
	});

	return {
		creation: {
			table,
			select: preaggCols as Record<string, ExprNode>,
			groupby: [...preaggGroupBy, ...activeGroupBy] as ExprNode[],
			// Sorted by bin columns for fast range scans
			orderby: binOrder,
			where: [...descriptor.transformCompiler.rowFilters(), ...(pad?.where ?? [])],
			joins,
			pad: pad?.pad ?? null,
			binKeys
		},
		outputSelect,
		activeMeta,
		windowChannels: analysis.windowChannels,
		activeKeys
	};
}

/**
 * The padding rows a mark's table can hold, or null when its reads must pad
 * themselves: the mark pads nothing, a transform would see the rows differently
 * (TransformCompiler.padRows), or a measure is not a count or a sum. A mean of
 * an empty bin would read 0 / 0 from a padding row, where padding gives 0.
 *
 * Not a count or a sum ITSELF (`gapChannels`, through the casts a channel
 * carries), which is more than being made of them: a padding row holds 0 in
 * every partial, so a ratio of sums reads 0 / 0 from it like the mean it is,
 * and `sum(x) + 10` reads 10.
 */
function padPlan(
	descriptor: QueryDescriptor,
	preaggCols: Record<string, ExprNode>,
	binKeys: BinKey[]
): { pad: NonNullable<PreaggCreation['pad']>; where: ExprNode[] } | null {
	const { parts, transformCompiler } = descriptor;
	if (gapChannels(parts.selectDef).length > 0) return null;
	for (const expr of Object.values(parts.selectDef)) {
		if (!isNode(expr) || !isAggregateExpression(expr as ExprNode)) continue;
		for (const agg of collectAggregates(expr as ExprNode)) {
			const name = agg.name.toLowerCase();
			if (agg.isDistinct || (name !== 'count' && name !== 'sum')) return null;
		}
	}
	// Padding enumerates one binned axis, so it can carry one key.
	if (binKeys.length > 1) return null;
	const key = binKeys[0] ?? null;
	// Padding enumerates time buckets as TIMESTAMPs. Beside a key WITH TIME ZONE
	// they are read in the session's zone, and outside UTC a padding row then
	// names another instant than the real row of its bucket: the two would not
	// fold. Such a table's reads pad themselves, matching by the edges.
	if (key && zonedSource(key, descriptor.schema)) return null;
	const rows = transformCompiler.padRows(Object.keys(parts.selectDef), {
		groupKeys: parts.groupKeys,
		bins: parts.bins ?? null,
		padKey: key && { alias: key.alias, sql: key.sql }
	});
	if (!rows) return null;
	const dims: string[] = [];
	const partials: string[] = [];
	for (const [col, expr] of Object.entries(preaggCols)) {
		if (col.startsWith('__ps')) partials.push(col);
		else if (col.startsWith('__active') || col.startsWith('__raw')) continue;
		else if (!isAggregateExpression(expr)) dims.push(col);
	}
	// A filter on the source column, not on the bin: on the bin it would be
	// pushed below the GROUP BY and compute every row's bin twice (measured:
	// half again the build time), where a NULL test on the column is free.
	const sources = new Set(dims.flatMap((col) => parts.bins?.[col]?.source ?? []));
	for (const [, bin] of key?.channels ?? []) sources.add(bin.source);
	const where = [...sources].map(
		(source) => sqlTag([`(${source}) IS NOT NULL`] as unknown as TemplateStringsArray) as ExprNode
	);
	return { pad: { rows, dims, partials }, where };
}

/** Whether a time bin's source is a column the schema knows to be WITH TIME ZONE. */
function zonedSource(key: BinKey, schema: QueryDescriptor['schema']): boolean {
	const bin = key.channels[0][1];
	if (bin.kind !== 'time') return false;
	const name = plainColumn(bin.source);
	const type = name == null ? '' : (schema?.get(name)?.sqlType ?? '').toUpperCase();
	return type.includes('TIME ZONE') || type.includes('TIMESTAMPTZ');
}

/**
 * The mark's channel that holds `field`'s ids, or null: as the mark stated it
 * (QueryParts.categoricalKeys), never read off the SQL. An expression over an
 * id column (say idx % 2) is not one: filtering it by ids would filter
 * transformed values.
 */
function idChannelFor(parts: QueryDescriptor['parts'], field: string): string | null {
	for (const [channel, key] of parts.categoricalKeys ?? []) {
		if (key === field && channel in parts.selectDef) return channel;
	}
	return null;
}

/**
 * The mark's own group keys. When every one is a categorical field's id
 * channel, one key per distinct field, sized by its dim. Otherwise one key
 * for the whole mark, sized by its last result's row count (a lower bound:
 * filters or a transform may cut it, and a topN mark groups by an id channel
 * and is counted exactly above), or one group under a limit or before a
 * result; it names the column the mark groups by when there is only one.
 */
export function markKeys(
	descriptor: QueryDescriptor,
	handle: Pick<MarkHandle, 'params' | 'arrowTable'>,
	identity: PreaggIdentity
): GroupKey[] {
	const { parts } = descriptor;
	const fields = new Set<string>();
	const columns = new Set<string>();
	let allIds = true;
	for (const [channel, expr] of Object.entries(parts.selectDef)) {
		if (!isNode(expr) || isAggregateExpression(expr as ExprNode)) continue;
		for (const { column: name } of collectColumns(expr as ExprNode)) columns.add(name);
		const field = parts.categoricalKeys?.get(channel);
		if (field == null) allIds = false;
		else fields.add(field);
	}
	// A bin() channel resolves to SQL text that collectColumns cannot see into,
	// so its column comes from the plan: the mark groups by it too.
	const bins = binCounts(parts);
	if (bins) {
		allIds = false;
		for (const name of bins.keys()) columns.add(name);
	}
	if (allIds) {
		return [...fields].map((field) => ({
			column: null,
			groups: identity.values(field).length + 1
		}));
	}
	const rows = handle.params.limit == null ? handle.arrowTable?.numRows : undefined;
	if (columns.size === 1) return [{ column: [...columns][0], groups: rows ?? 1 }];
	return [{ column: null, groups: rows ?? 1, columns: bins }];
}

/**
 * The mark's own bins per source column, from its query parts: each `bin()`
 * channel records its binned source and how many bins it has (`parts.bins`,
 * what `dense()` pads by). Read from the plan, never from the data. Only
 * plain columns count; an expression's bins, or a mark without bin metadata,
 * give no entry, and the estimate then multiplies as before.
 */
function binCounts(parts: QueryDescriptor['parts']): Map<string, number> | undefined {
	if (!parts.bins) return undefined;
	const counts = new Map<string, number>();
	for (const padding of Object.values(parts.bins)) {
		const name = plainColumn(padding.source);
		if (name == null || !(padding.count > 0)) continue;
		counts.set(name, Math.max(counts.get(name) ?? 0, padding.count));
	}
	return counts.size > 0 ? counts : undefined;
}

/** The column a bin's source SQL names, when it is a plain (optionally quoted) column. */
function plainColumn(source: string): string | null {
	const quoted = /^"((?:[^"]|"")+)"$/.exec(source);
	if (quoted) return quoted[1].replaceAll('""', '"');
	return /^[A-Za-z_][A-Za-z0-9_]*$/.test(source) ? source : null;
}

/**
 * The groups a planned table would hold: the mark's own keys (markKeys) and
 * the active dims' combined, or null when an active dim's cardinality is
 * unknown. Keys multiply, except that a field or column is counted once: a
 * mark with x and fill on the same field has that field's groups, not their
 * square, and a bin dim on a column the mark already groups by adds its bins
 * to that key's (each pixel bin falls in about one of the mark's bins)
 * instead of multiplying. For a mark key over several columns (a histogram
 * coloured by a category) the same holds per value of the other columns: a
 * bin dim on a column the mark bins into `d` bins makes each group of the
 * rest hold about `d + bins` groups instead of `d`, so the key's groups grow
 * by `1 + bins / d`. Only one bin dim merges into a mark key, on purpose: a
 * 2D brush over two binned columns of the same mark multiplies the second,
 * which overestimates (the guard then skips rather than builds too much).
 */
export function estimateGroups(markKeys: GroupKey[], activeKeys: GroupKey[]): number | null {
	if (activeKeys.some((key) => key.groups == null)) return null;
	const merged = new Set<GroupKey>();
	let groups = 1;
	for (const key of markKeys) {
		if (key.column == null && key.columns) {
			const within = activeKeys.find(
				(active) => active.column != null && key.columns!.has(active.column) && !merged.has(active)
			);
			if (within) {
				merged.add(within);
				const d = Math.max(1, key.columns.get(within.column!)!);
				groups *= Math.ceil(key.groups! * (1 + within.groups! / d));
				continue;
			}
		}
		const same =
			key.column == null
				? undefined
				: activeKeys.find((active) => active.column === key.column && !merged.has(active));
		if (same) merged.add(same);
		groups *= key.groups! + (same?.groups ?? 0);
	}
	for (const key of activeKeys) if (!merged.has(key)) groups *= key.groups!;
	return groups;
}

/**
 * Whether the clauses baked into a preagg table are still the ones in force.
 * Runs on every brush frame. Clause references are compared first, without
 * allocating. A changed reference may still mean the same filter (a Toggle
 * re-synced with the same values, a clause removed and re-added), so on a
 * mismatch the table's SQL is rebuilt from the current clauses and compared.
 * Once that fails, frames that still see the same clauses skip the rebuild.
 */
export function bakedClausesHold(
	route: MarkRoute,
	selection: CrossfilterSelection,
	state: PreaggState
): boolean {
	const { basis } = state;
	const { activeSourceId } = basis;
	if (selection.bakedClausesMatch(route, activeSourceId, basis.bakedClauses)) return true;
	if (state.mismatch && selection.bakedClausesMatch(route, activeSourceId, state.mismatch)) {
		return false;
	}

	const current = selection.bakedClauses(route, activeSourceId);
	const sql = preaggSelectSQL(state.creation, selection.bakedPredicates(route, activeSourceId));
	if (sql === state.sql) {
		basis.bakedClauses = current;
		state.mismatch = null;
		return true;
	}
	state.mismatch = current;
	return false;
}

/**
 * The active source's clause over a preagg table's active columns, walked
 * once per read: each bin dim's bounds, and the value dims' predicate. One
 * object, written by `walkActive` and read before the next walk: a drag frame
 * walks every mark, and nothing here allocates for a brush.
 */
const active = {
	/** `lo, hi` per bin dim, in the order of the table's bin dims. */
	bounds: [] as number[],
	bins: 0,
	/** The value dims' predicate (a toggle's tuples), or null. */
	value: null as ExprNode | null
};

/**
 * Walk the active source's clause into `active`. False when the table cannot
 * express it (a brush end past its window, a toggled value with no id): the
 * read goes to the base table.
 */
function walkActive(
	route: MarkRoute,
	selection: CrossfilterSelection,
	preagg: PreaggState,
	identity: PreaggIdentity
): boolean {
	active.bins = 0;
	active.value = null;
	// None when the source has no clause (an empty toggle: every category) or
	// does not filter this mark.
	const activeSourceId = preagg.basis.activeSourceId;
	const clause = selection.get(activeSourceId);
	if (!clause || !selection.applies(activeSourceId, clause, route)) return true;

	const { activeMeta } = preagg;
	let binCount = 0;
	for (const meta of activeMeta) if (meta.kind === 'bin') binCount++;
	let valueExprs: ExprNode[] | null = null;
	let valueMeta: Array<{ field: string; byId: boolean }> | null = null;
	for (const meta of activeMeta) {
		if (meta.kind === 'value') {
			(valueExprs ??= []).push(column(meta.column));
			(valueMeta ??= []).push(meta);
			continue;
		}
		// Interval1D: value = [lo, hi]; Interval2D: [[xLo, xHi], [yLo, yHi]]
		const bin = active.bins;
		const range = (binCount === 1 ? clause.value : (clause.value as unknown[])[bin]) as [
			number,
			number
		];
		const binLo = Math.floor((toSpace(meta.space, range[0]) - meta.d0) * meta.scaleFactor);
		const binHi = Math.floor((toSpace(meta.space, range[1]) - meta.d0) * meta.scaleFactor);
		// A brush end past the table's window falls in an edge bin, which
		// holds everything beyond it: not answerable here, so the base table.
		// So is one with no place in the space (0 or less on a log axis: -Infinity
		// or NaN, which this lets through no more than a number out of range).
		if (!(binLo >= 0 && binHi < meta.bins)) return false;
		active.bounds[2 * bin] = binLo;
		active.bounds[2 * bin + 1] = binHi;
		active.bins = bin + 1;
	}
	if (valueExprs && valueMeta) {
		// A toggle's clause holds tuples in its field order. Id columns
		// filter by id (the NULL category has one); a value with no id (not in
		// the dim yet) cannot be expressed, so this query goes to the base
		// table instead.
		const tuples: unknown[][] = [];
		for (const tuple of clause.value as unknown[][]) {
			const mapped: unknown[] = [];
			for (let i = 0; i < valueMeta.length; i++) {
				const { field, byId } = valueMeta[i];
				const v = byId ? identity.identity(field).ids.get(tuple[i] as DimValue) : tuple[i];
				if (v === undefined) return false;
				mapped.push(v);
			}
			tuples.push(mapped);
		}
		// One field by id, and many of them (a click on a large Other): a
		// constant-size bitmap rather than a long IN list, which DuckDB spends
		// most of its time parsing. Measured on a preagg table: 1 ms against
		// 20 ms for IN of 9 000 ids.
		const only = valueMeta.length === 1 ? valueMeta[0] : null;
		active.value =
			only?.byId && tuples.length > BITMAP_MIN_IDS
				? idBitmapPredicate(
						valueExprs[0],
						tuples.map((t) => t[0] as number),
						identity.identity(only.field).values.length
					)
				: togglePredicate(
						valueExprs,
						tuples,
						valueMeta.map((m) => (m.byId ? null : identity.identity(m.field).type))
					);
	}
	return true;
}

/**
 * How many filters the walked clause is on the read: one per bin dim and one
 * for the value dims, or one in all on a table holding its padding (they go
 * inside its `pad OR …`).
 */
function activeFilterCount(preagg: PreaggState): number {
	const filters = active.bins + (active.value ? 1 : 0);
	return preagg.creation.pad && filters > 0 ? 1 : filters;
}

/** The walked clause as the read's filters, as nodes. */
function activeFilters(preagg: PreaggState): ExprNode[] {
	const filters: ExprNode[] = [];
	let bin = 0;
	for (const meta of preagg.activeMeta) {
		// No clause in force: no bounds were walked.
		if (meta.kind !== 'bin' || bin >= active.bins) continue;
		filters.push(
			isBetween(column(meta.alias), [
				literal(active.bounds[2 * bin]),
				literal(active.bounds[2 * bin + 1])
			]) as ExprNode
		);
		bin++;
	}
	if (active.value) filters.push(active.value);
	// A table holding its padding: those rows pass whatever the brush says, and
	// the read's GROUP BY folds them into the real rows of the same group.
	if (preagg.creation.pad && filters.length > 0) {
		return [sqlTag`(${column(PAD_COLUMN)} OR ${and(filters)})` as ExprNode];
	}
	return filters;
}

/**
 * A read of a preagg table with its filters' places left open: the SQL
 * between them, and which filter goes in each place (a transform may repeat
 * the query it is handed).
 */
interface ReadTemplate {
	pieces: string[];
	slots: number[];
}

/**
 * A table's read templates, by how many filters the read has (none, a brush or
 * a toggle, a 2D brush's two), with what they were made from. Between two
 * brush moves only the filters' values change, so the read is assembled and
 * written out once and each move writes its bounds into it: assembling it
 * (the transforms' SQL most of all) was 18 % of a brush's main-thread time on
 * a 30-chart dashboard.
 */
export interface ReadTemplates {
	parts: QueryParts;
	/** By reference: the handle replaces its params on every change. */
	params: QueryParams;
	compiler: QueryDescriptor['transformCompiler'];
	/** The mark config is written in place, so what the transforms read of it
	 *  when a query is assembled is kept beside it. */
	config: object | undefined;
	identity: object | undefined;
	seriesOrder: readonly number[] | null;
	valueAxis: string | undefined;
	paramKey: string;
	/** `null`: a read whose filters' places could not be found; assembled each time. */
	bySlots: Array<ReadTemplate | null | undefined>;
	/** `("alias" BETWEEN ` per bin dim, and `("__pad" OR `. */
	binPrefix: string[];
	padPrefix: string;
}

/** A filter's place in a template: text no query holds, inert as a node. */
const SLOT = /"__fjader_preagg_slot_(\d+)__"/g;
const slotNodes: ExprNode[] = [];
function slotNode(i: number): ExprNode {
	return (slotNodes[i] ??= sqlTag([
		`"__fjader_preagg_slot_${i}__"`
	] as unknown as TemplateStringsArray) as ExprNode);
}

/** The filters of the read being written, as SQL (preaggQuerySQL). */
const slotSQL: string[] = [];

/** A number as mosaic-sql writes a literal. */
const numberSQL = (v: number): string => (Number.isFinite(v) ? `${v}` : 'NULL');

function sameIds(a: readonly number[] | null, b: readonly number[] | null): boolean {
	if (a === b) return true;
	if (!a || !b || a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
	return true;
}

/**
 * The table's templates, emptied when anything a read is assembled from has
 * changed other than its filters' values: the parts, the params (limit, bin
 * window; a sort, a count or a pinned order replaces them too), the transforms
 * and what they read when applied.
 */
function templatesFor(
	preagg: PreaggState,
	descriptor: QueryDescriptor,
	params: QueryParams
): ReadTemplates {
	const { parts, transformCompiler: compiler } = descriptor;
	const config = compiler.markConfig;
	const identity = config?.identity;
	// A getter on a mark's config, giving a new array each time: by content.
	const seriesOrder = config?.seriesOrder ?? null;
	const valueAxis = config?.valueAxis;
	const paramKey = compiler.paramKey();
	const t = preagg.templates;
	if (
		t &&
		t.parts === parts &&
		t.params === params &&
		t.compiler === compiler &&
		t.config === config &&
		t.identity === identity &&
		t.valueAxis === valueAxis &&
		t.paramKey === paramKey &&
		sameIds(t.seriesOrder, seriesOrder)
	) {
		return t;
	}
	const binPrefix: string[] = [];
	for (const meta of preagg.activeMeta) {
		if (meta.kind === 'bin') binPrefix.push(`(${column(meta.alias)} BETWEEN `);
	}
	return (preagg.templates = {
		parts,
		params,
		compiler,
		config,
		identity,
		seriesOrder: seriesOrder ? [...seriesOrder] : null,
		valueAxis,
		paramKey,
		bySlots: [],
		binPrefix,
		padPrefix: `(${column(PAD_COLUMN)} OR `
	});
}

/** Assemble the read with a place per filter, and cut it at the places. */
function makeTemplate(
	descriptor: QueryDescriptor,
	preagg: PreaggState,
	params: QueryParams,
	count: number
): ReadTemplate | null {
	const places: ExprNode[] = [];
	for (let i = 0; i < count; i++) places.push(slotNode(i));
	const sql = assemblePreaggSQL(descriptor, preagg, params, places);
	const pieces: string[] = [];
	const slots: number[] = [];
	const found = new Set<number>();
	let at = 0;
	for (const match of sql.matchAll(SLOT)) {
		pieces.push(sql.slice(at, match.index));
		slots.push(Number(match[1]));
		found.add(Number(match[1]));
		at = match.index + match[0].length;
	}
	pieces.push(sql.slice(at));
	// Every filter has a place, or this is no template of the read.
	return found.size === count ? { pieces, slots } : null;
}

/**
 * The query a mark runs on a preagg table, or null when the table cannot
 * answer it (a brush end past its window, a toggled value with no id).
 *
 * Runs for every mark on every brush move, and only the filters' values
 * differ between two moves: the read is assembled once into a template
 * (ReadTemplates) and each move writes its filters into it, a bin dim's
 * bounds as text. The same SQL, byte for byte, as assembling it with the
 * filters as nodes (preaggQuerySQLDirect): the query cache keys on it.
 */
export function preaggQuerySQL(
	route: MarkRoute,
	descriptor: QueryDescriptor,
	selection: CrossfilterSelection,
	preagg: PreaggState,
	params: QueryParams,
	identity: PreaggIdentity
): string | null {
	if (!walkActive(route, selection, preagg, identity)) return null;
	const templates = templatesFor(preagg, descriptor, params);
	const count = activeFilterCount(preagg);
	let template = templates.bySlots[count];
	if (template === undefined) {
		template = templates.bySlots[count] = makeTemplate(descriptor, preagg, params, count);
	}
	if (template === null) {
		return assemblePreaggSQL(descriptor, preagg, params, activeFilters(preagg));
	}

	// The filters as SQL, as activeFilters gives them as nodes.
	let n = 0;
	for (let bin = 0; bin < active.bins; bin++) {
		slotSQL[n++] =
			templates.binPrefix[bin] +
			numberSQL(active.bounds[2 * bin]) +
			' AND ' +
			numberSQL(active.bounds[2 * bin + 1]) +
			')';
	}
	if (active.value) slotSQL[n++] = String(active.value);
	if (preagg.creation.pad && n > 0) {
		// and(): one clause as it is, several in parentheses.
		let all = slotSQL[0];
		if (n > 1) {
			for (let i = 1; i < n; i++) all += ' AND ' + slotSQL[i];
			all = '(' + all + ')';
		}
		slotSQL[0] = templates.padPrefix + all + ')';
	}

	const { pieces, slots } = template;
	let sql = pieces[0];
	for (let i = 0; i < slots.length; i++) sql += slotSQL[slots[i]] + pieces[i + 1];
	return sql;
}

/**
 * The same read assembled whole, its filters as nodes: what the templated
 * read must equal. For the tests that compare them.
 */
export function preaggQuerySQLDirect(
	route: MarkRoute,
	descriptor: QueryDescriptor,
	selection: CrossfilterSelection,
	preagg: PreaggState,
	params: QueryParams,
	identity: PreaggIdentity
): string | null {
	if (!walkActive(route, selection, preagg, identity)) return null;
	return assemblePreaggSQL(descriptor, preagg, params, activeFilters(preagg));
}

/**
 * A read of a preagg table with these filters: modified QueryParts from the
 * stored outputSelect, then assembleQuery().
 */
function assemblePreaggSQL(
	descriptor: QueryDescriptor,
	preagg: PreaggState,
	params: QueryParams,
	filters: ExprNode[]
): string {
	const { outputSelect, windowChannels } = preagg;
	const { parts, transformCompiler } = descriptor;

	// --- Build selectDef: CAST recombined aggregates; dimensions are already
	// CAST in the preagg table; windowed channels are CAST by the outer CTE.
	const castSelect: Record<string, unknown> = {};
	const preaggGroupBy: ExprNode[] = [];
	const preaggGroupKeys: string[] = [];
	// The channel of each `preaggGroupBy` entry: the group keys, and a window's
	// exact order value where it is a column of the table. That one is grouped
	// by and is no key of the mark's: the base read has it the same way, so
	// what pads by the group keys (dense()) plans the same on either path.
	const preaggGroupChannels: string[] = [];
	for (const [ch, expr] of Object.entries(outputSelect)) {
		if (isWindowTimeColumn(ch)) {
			// A time channel's exact value (a date or a timestamp, never cast to
			// REAL), grouped by: the f32 it is drawn as would merge rows far from
			// its origin. Selected only for a window, which orders by it; no
			// result holds it.
			if (windowChannels) castSelect[ch] = expr;
			preaggGroupBy.push(column(ch));
			preaggGroupChannels.push(ch);
			continue;
		}
		if (!isAggregateExpression(expr)) {
			castSelect[ch] = expr;
			preaggGroupBy.push(column(ch));
			preaggGroupKeys.push(ch);
			preaggGroupChannels.push(ch);
		} else if (windowChannels && ch in windowChannels) {
			castSelect[ch] = expr;
		} else {
			castSelect[ch] = castMeasure(ch, expr);
		}
	}

	const preaggParts: QueryParts = {
		selectDef: castSelect,
		nonAggregateGroupBy: preaggGroupBy,
		hasAggregates: true,
		// The mark's own say: a mark whose only aggregate is a window has none
		// (buildQueryParts), so what pads by them (dense()) leaves its base read
		// as it is, and must leave this one too. Padded here, it would hold every
		// bucket of the extent, in another order than the base read's.
		groupKeys: parts.groupKeys ? preaggGroupKeys : null,
		groupByChannels: preaggGroupChannels,
		// The table holds each key as a column.
		binKeys: preagg.creation.binKeys.map((key) => ({
			...key,
			sql: column(key.alias).toString()
		})),
		// The table keeps the mark's bins (as edge columns, or as a key the read
		// derives the edges from), so the read pads exactly as the base read
		// does, or is padded already.
		bins: parts.bins,
		padded: !!preagg.creation.pad,
		hasWindowAggregates: false,
		hasSQLTransforms: parts.hasSQLTransforms,
		orderChannels: parts.orderChannels,
		aliasMap: parts.aliasMap,
		passthroughChannels: parts.passthroughChannels,
		binColumns: parts.binColumns,
		// nulls="drop", read through this select: each dropped channel is a group
		// key, so the table keeps NULL as its own group, and dropping that group
		// here removes exactly what the base scan would have left out.
		nullDrops: parts.nullDrops
	};

	return assembleQuery({
		table: preagg.table,
		parts: preaggParts,
		filter: filters,
		transformCompiler,
		// The table was built with them.
		skipRowFilters: true,
		// The mark's own read, as the base read is.
		realOutputs: true,
		limit: params.limit,
		// Read-time, like the base read: the table holds the whole extent.
		binWindow: params.binWindow ?? null,
		window: windowChannels ? { channels: windowChannels, cteName: '__preagg_cte' } : null
	}).toString();
}

/** A preagg table's SELECT. Build and validity check share it, so equal SQL means an equal table. */
export function preaggSelectSQL(creation: PreaggCreation, filters: FilterExpr[]): string {
	const pad = creation.pad;
	if (!pad) return realRowsSQL(creation, filters, true);
	// By name: the padding rows name only what they set, and the brush and
	// value columns they leave out come back NULL. Ordered once, outside.
	const padRows =
		`SELECT ${pad.dims.map((col) => `p.${ident(col)}`).join(', ')}` +
		pad.partials.map((col) => `, 0 AS ${ident(col)}`).join('') +
		`, true AS ${ident(PAD_COLUMN)} FROM (${pad.rows}) AS p`;
	const order = creation.orderby.length ? ` ORDER BY ${creation.orderby.join(', ')}` : '';
	return (
		`SELECT * FROM (SELECT *, false AS ${ident(PAD_COLUMN)} FROM (${realRowsSQL(creation, filters, false)}) AS r` +
		` UNION ALL BY NAME ${padRows})${order}`
	);
}

/** The table's real rows: the mark's groups over the source rows. */
function realRowsSQL(creation: PreaggCreation, filters: FilterExpr[], ordered: boolean): string {
	const query = Query.from(creation.table).select(creation.select).groupby(creation.groupby);
	const where = [...creation.where, ...(filters as ExprNode[])];
	if (where.length > 0) query.where(and(where));
	if (creation.joins.length === 0) {
		return (ordered ? query.orderby(creation.orderby) : query).toString();
	}

	// Map fields grouped by value to their ids on the grouped result: a join
	// over the table's groups, not over every source row. The filters stay in
	// the inner query, where the source's columns are in scope.
	const raws = creation.joins.map((j) => ident(j.raw)).join(', ');
	const ids = creation.joins
		.map((j, k) => {
			const id = `COALESCE(d${k}.id, -1)`;
			return `${j.real ? `CAST(${id} AS REAL)` : id} AS ${ident(j.alias)}`;
		})
		.join(', ');
	// As the identity view joins: IS NOT DISTINCT FROM, so the NULL category
	// gets its id and not -1 (a toggle on it filters by that id); the label
	// test keeps synthetic rows (an Other bucket, value NULL too) out, which
	// would otherwise each repeat the NULL group.
	const joins = creation.joins
		.map(
			(j, k) =>
				`${j.below === undefined ? 'LEFT JOIN' : 'JOIN'} ${ident(j.dim)} AS d${k} ` +
				`ON ${dimMatch(`p.${ident(j.raw)}`, `d${k}`)}` +
				(j.below === undefined ? '' : ` AND d${k}.id < ${Math.floor(j.below)}`)
		)
		.join(' ');
	const order =
		ordered && creation.orderby.length ? ` ORDER BY ${creation.orderby.join(', ')}` : '';
	return `SELECT p.* EXCLUDE (${raws}), ${ids} FROM (${query}) AS p ${joins}${order}`;
}

/**
 * What the active dims' columns are: bin column and the space it is binned in,
 * or value field. A bin dim's domain and pixel extent are left out: a table
 * built at another view still answers it while it fits that view (binFitsView).
 */
export function activeDimsKeyOf(dims: ActiveDim[]): string {
	return dims
		.map((d) =>
			d.kind === 'bin'
				? `bin|${spaceKey(d.space ?? LINEAR_SPACE)}|${d.columnRef}`
				: `value|${d.field}`
		)
		.join(';');
}

/** Whether one bin dim's bins are as fine as the pixels of a view of [v0, v1] (binsFineEnough). */
export function binFineEnough(
	meta: Extract<ActiveMeta, { kind: 'bin' }>,
	v0: number,
	v1: number,
	pixelExtent: number
): boolean {
	const span = toSpace(meta.space, v1) - toSpace(meta.space, v0);
	return binsFineEnough(meta.scaleFactor, span, pixelExtent);
}

/**
 * Whether one bin dim of a table suits a view of [v0, v1] over `pixelExtent`:
 * its bins are fine enough for the pixels (the query-time rule), and the view
 * sits at least half a margin inside the binned window. A small pan or zoom
 * out keeps the table; a pan of more than half a viewport, a zoom out past
 * the window, or a zoom in past the built resolution rebuilds it around the
 * new view, so the brushes drawn there stay inside the window. Unknown
 * numbers (NaN) pass.
 */
export function binFitsView(
	meta: Extract<ActiveMeta, { kind: 'bin' }>,
	v0: number,
	v1: number,
	pixelExtent: number
): boolean {
	if (!binFineEnough(meta, v0, v1, pixelExtent)) return false;
	// The window is the built view plus BIN_WINDOW_MARGIN views each side.
	const width = meta.bins / meta.scaleFactor;
	const inset = ((width / (1 + 2 * BIN_WINDOW_MARGIN)) * BIN_WINDOW_MARGIN) / 2;
	const { space, d0 } = meta;
	return !(toSpace(space, v0) < d0 + inset || toSpace(space, v1) > d0 + width - inset);
}

/** A field as SQL: the text its identity records, or the column of that name. */
function fieldExpr(sqlText: string | undefined, field: string): ExprNode {
	return sqlText
		? (sqlTag([sqlText] as unknown as TemplateStringsArray) as ExprNode)
		: column(field);
}

/** 32-bit FNV-1a hash. */
export function fnvHash(s: string): number {
	let h = 0x811c9dc5;
	for (let i = 0; i < s.length; i++) {
		h ^= s.charCodeAt(i);
		h = Math.imul(h, 0x01000193);
	}
	return h >>> 0;
}
