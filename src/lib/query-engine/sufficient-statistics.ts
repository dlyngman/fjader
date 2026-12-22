/**
 * Sufficient statistics for pre-aggregation tables.
 *
 * Pure functions that analyze a mark's selectDef and produce:
 * - preaggCols: columns for the materialized preagg table (dimensions + partial aggregates)
 * - outputSelect: rewritten expressions that recombine partials at query time
 * - preaggGroupBy: GROUP BY expressions for the preagg table
 *
 * Unsupported aggregates (DISTINCT, MEDIAN, etc.) cause the entire mark to
 * fall back to base-table queries — no partial preagg.
 *
 * Adapted from @uwdata/mosaic-core 0.21 (packages/mosaic/core/src/preagg/
 * sufficient-statistics.ts and PreAggregator.ts): the partial statistics per
 * aggregate, FILTER clauses carried onto them, and pixel-level binning of the
 * active dimension.
 * Copyright (c) 2023-2025, UW Interactive Data Lab. BSD 3-Clause License;
 * see NOTICE.
 */

import {
	collectAggregates,
	rewrite,
	sum,
	count,
	min,
	max,
	coalesce,
	div,
	column,
	cast,
	literal,
	floor,
	mul,
	sub,
	isNode,
	isAggregateExpression,
	sql,
	WindowNode,
	type AggregateNode,
	type ExprNode
} from '@uwdata/mosaic-sql';
import { isWindowExpression, isVerbatimWindowExpression } from '$lib/sql/expression-utils';
import {
	buildOuterWindow,
	exactTimeKey,
	resolveWindowColumns,
	windowColumnChannels,
	type BinKey,
	type ExactOrder
} from './query-builder';
import type { BinPadding } from '$lib/types';
import {
	LINEAR_SPACE,
	doubleSql,
	fromSpace,
	toSpace,
	toSpaceSql,
	type ScaleSpace
} from '$lib/scales/scale-space';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface BrushActivation {
	/** Column expression the brush filters on (may include epoch transform). */
	columnRef: ExprNode;
	/** The scale's domain, in data values, for computing bin width. */
	domain: [number, number];
	/** The space the axis is linear in, where a pixel is a pixel wide; absent: linear. */
	space?: ScaleSpace;
	/** Chart dimension in pixels for bin resolution. */
	pixelExtent: number;
}

export interface PreaggAnalysis {
	/** Columns for the preagg SELECT (dimensions as-is + partial aggregate cols). */
	preaggCols: Record<string, ExprNode>;
	/** Rewritten expressions for the brush query (recombined partials). */
	outputSelect: Record<string, ExprNode>;
	/** GROUP BY expressions for the preagg table (dimension columns only, no bin cols). */
	preaggGroupBy: ExprNode[];
	/** Channels needing CTE window wrapping. null if no windows. */
	windowChannels: Record<string, WindowNode> | null;
}

export interface BinExprResult {
	expr: ExprNode;
	/** The space `d0` and `scaleFactor` are in. */
	space: ScaleSpace;
	/** Start of the binned window: bin i covers [d0 + i / scaleFactor, d0 + (i + 1) / scaleFactor). */
	d0: number;
	scaleFactor: number;
	/** Pixel bins in the window, 0 .. bins - 1. Values below it are bin -1, above it bin `bins`. */
	bins: number;
}

/** Viewports binned on each side of the visible domain. */
export const BIN_WINDOW_MARGIN = 1;

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Analyze a mark's selectDef for pre-aggregation compatibility.
 * Returns null if any channel is unsupported (window functions, DISTINCT, etc.).
 *
 * `passthroughChannels` is a channel→field map for channels whose raw config
 * value was a column-name passthrough. When a window expression references
 * one of those source columns, we rewrite the window def to use the channel
 * alias instead — folding away the redundant extra dimension.
 */
export function rewriteForPreagg(
	selectDef: Record<string, unknown>,
	passthroughChannels?: Map<string, string>,
	binKeys: BinKey[] = [],
	binColumns?: Map<string, string>,
	/** For a window over a span of time (query-builder's `exactOrder`): the mark's time channels and its bins. */
	time?: { channels?: Map<string, ExprNode>; bins?: Record<string, BinPadding> | null }
): PreaggAnalysis | null {
	const preaggCols: Record<string, ExprNode> = {};
	const outputSelect: Record<string, ExprNode> = {};
	const preaggGroupBy: ExprNode[] = [];
	const windowChannels: Record<string, WindowNode> = {};

	// Source field → channel alias, for a window's column refs: the lookup the
	// base read's split uses (windowColumnChannels), so the two name a column
	// the same way. A channel that is the column, or that bins it.
	const fieldToChannel = windowColumnChannels(passthroughChannels, binColumns);

	let statCounter = 0;

	// A bin several channels are edges of is held once, as its key: the table is
	// grouped by it, and a read derives the edges from it as a base read does
	// (query-builder's sharedBinKeys). The channels stay in the output select as
	// group channels, for the read to replace.
	const keyOf = new Map<string, BinKey>();
	for (const key of binKeys) {
		const keyExpr = sql([key.sql] as unknown as TemplateStringsArray) as ExprNode;
		preaggCols[key.alias] = keyExpr;
		preaggGroupBy.push(keyExpr);
		for (const [channel] of key.channels) keyOf.set(channel, key);
	}

	/**
	 * A time channel's exact value as a column of the table and a group key
	 * (query-builder's exactTimeKey): what a window orders by, and what an
	 * unbinned time channel is grouped by beside the f32 it is drawn as, which
	 * merges rows far from its origin. A read groups by it too (plan.ts).
	 * Where the channel's bin is keyed, the key is the bucket already.
	 */
	const keepExactTime = (exact: ExactOrder): void => {
		if (exact.alias in outputSelect) return;
		const key = keyOf.get(exact.channel);
		if (key) {
			outputSelect[exact.alias] = column(key.alias);
			return;
		}
		const value = sql([exact.sql] as unknown as TemplateStringsArray) as ExprNode;
		preaggCols[exact.alias] = value;
		outputSelect[exact.alias] = column(exact.alias);
		preaggGroupBy.push(value);
	};

	for (const [channel, expr] of Object.entries(selectDef)) {
		if (expr == null || !isNode(expr)) return null;

		if (keyOf.has(channel)) {
			outputSelect[channel] = column(channel);
			continue;
		}

		if (isWindowExpression(expr)) {
			const windowNode = expr as unknown as WindowNode;

			// Only handle windows wrapping decomposable aggregates.
			// WindowFunctionNode (ROW_NUMBER, RANK) has a different shape — bail.
			if (!isAggregateExpression(windowNode.func)) return null;

			const innerFunc = windowNode.func as AggregateNode;
			const result = sufficientStats(innerFunc, preaggCols, statCounter);
			if (!result) return null; // DISTINCT, unsupported aggregate, etc.
			statCounter = result.nextCounter;

			// Store recombined aggregate WITHOUT window wrapping
			outputSelect[channel] = result.outputExpr;

			// Window defs reference raw field names (e.g. PARTITION BY "region",
			// ORDER BY "date"), and the window runs over the table's groups, which
			// hold channels. Each ref is rewritten to the channel that carries its
			// column: one that IS the column (its CAST/EPOCH/CASE wrapping is 1:1
			// with the source value: monotonic for ORDER BY, distinct-preserving
			// for PARTITION BY), or one that BINS it (monotonic too, and the grain
			// of the mark's rows).
			//
			// A column no channel carries: not pre-aggregated. It used to be kept
			// as a raw extra dimension, which made the table as fine as the column
			// (every timestamp of a binned time axis), and answered a query the
			// base read cannot: that read refuses the window, saying why, and so
			// does this mark now, on either path.
			// Resolved as the base read resolves it (resolveWindowColumns): the two
			// must name a column the same way.
			const columns = resolveWindowColumns(windowNode, selectDef, fieldToChannel, time);
			if (columns.unselected !== null) return null;
			// Ordered by a time channel's column: by its exact value, kept in the
			// table for that. The table holds it already where its bins are keyed
			// (the key is the bucket); otherwise it is one more group column, the
			// bucket or the value itself (keepExactTime).
			for (const exact of columns.exactOrders) keepExactTime(exact);
			const windowRewriteMap = columns.rewrites;

			// Outer CTE window: outerAgg(column(channel)) OVER (rewritten def).
			// Shared with the base path so both produce identical numbers.
			const outer = buildOuterWindow(channel, windowNode, windowRewriteMap);
			if (!outer) return null; // no outer counterpart for this aggregate
			windowChannels[channel] = outer;
			continue;
		}

		// A verbatim fragment containing a window never reaches the WINDOW branch
		// above (it is a FRAGMENT, not a WINDOW node) and reads as aggFlag 0 —
		// indistinguishable from a plain column ref — so the pure-dimension
		// branch below would put a window into GROUP BY. Bail, which is what
		// this function's contract promises for unsupported channels.
		if (isVerbatimWindowExpression(expr)) return null;

		const aggFlag = isAggregateExpression(expr as ExprNode);

		if (aggFlag === 0) {
			// Pure dimension (column ref, CASE expression, etc.). Grouped by the
			// expression, not the channel name: GROUP BY "x" binds to a source
			// column named x before the select alias, so a channel named like a
			// column of the table would group by the wrong thing.
			preaggCols[channel] = expr as ExprNode;
			outputSelect[channel] = column(channel);
			preaggGroupBy.push(expr as ExprNode);
			const exact = exactTimeKey(channel, time?.channels, time?.bins);
			if (exact?.kind === 'exact') keepExactTime(exact);
		} else {
			// Contains aggregate(s) — try to decompose
			const aggNodes = collectAggregates(expr as ExprNode);
			if (aggNodes.length === 0) return null; // verbatim aggregate text, can't analyze

			const rewriteMap = new Map<ExprNode, ExprNode>();

			for (const agg of aggNodes) {
				const result = sufficientStats(agg, preaggCols, statCounter);
				if (!result) return null; // unsupported aggregate
				rewriteMap.set(agg, result.outputExpr);
				statCounter = result.nextCounter;
			}

			outputSelect[channel] = rewrite(expr as ExprNode, rewriteMap) as ExprNode;
		}
	}

	return {
		preaggCols,
		outputSelect,
		preaggGroupBy,
		windowChannels: Object.keys(windowChannels).length > 0 ? windowChannels : null
	};
}

/**
 * Build a pixel-bin expression for a brush dimension.
 *
 * Bins at pixel width only across a window: the visible domain plus
 * BIN_WINDOW_MARGIN viewports on each side. Everything below the window is
 * bin -1 and everything above it bin `bins`, so the table's size does not grow
 * with zoom depth. A brush whose ends fall inside the window is answered
 * exactly by bin index; the edge bins are never selected, so a brush reaching
 * past the window reads the base table instead.
 *
 * The bins are uniform in the scale's `space`, as its pixels are, and so are
 * `d0` and `scaleFactor`. Produces, with the window [lo, hi) in data values:
 *
 * CASE WHEN v < lo THEN -1 WHEN v >= hi THEN bins
 * ELSE CAST(FLOOR((toSpace(v) - d0) * scaleFactor) AS INTEGER) END
 *
 * Only a row in the window is converted and cast. So the logarithm is taken
 * once a row at most, and never of 0 or less, which DuckDB refuses: on a log
 * axis `lo` is positive. NULL stays NULL; NaN sorts above every number, so it
 * is in the upper edge bin. Costs measured, and the forms this was chosen
 * over: docs/duckdb-upgrade.md.
 */
export function buildBinExpr(
	columnRef: ExprNode,
	domain: [number, number],
	pixelExtent: number,
	space: ScaleSpace = LINEAR_SPACE
): BinExprResult {
	const start = toSpace(space, domain[0]);
	const span = toSpace(space, domain[1]) - start;
	const scaleFactor = pixelExtent / span;
	const d0 = start - BIN_WINDOW_MARGIN * span;
	const bins = Math.ceil(pixelExtent * (1 + 2 * BIN_WINDOW_MARGIN));

	// The window's ends in data values, finite and on a log axis positive: a
	// window wider than a DOUBLE's range would end at Infinity, or at 0, which
	// would let a row's 0 through to the logarithm.
	const least = space.kind === 'log' ? MIN_NORMAL : -Number.MAX_VALUE;
	const lo = Math.max(least, fromSpace(space, d0));
	const hi = Math.min(Number.MAX_VALUE, fromSpace(space, d0 + bins / scaleFactor));

	// In DOUBLE, as the query-time bin filter computes it in JS. A number literal
	// such as 1.4107142857142858 is a DECIMAL to DuckDB, and an integer column
	// minus a whole d0 stays an integer: their product overflowed DECIMAL(18).
	const value = cast(columnRef, 'DOUBLE') as ExprNode;
	// Cast only inside the window: a row far from a deep view (years from a
	// minute wide one) is billions of bins away, past what an INTEGER holds, and
	// the cast would fail the whole query.
	const at = sub(toSpaceSql(space, value), doubleSql(d0));
	const idx = cast(floor(mul(at, doubleSql(scaleFactor))), 'INTEGER') as ExprNode;
	const expr =
		sql`CASE WHEN ${value} < ${doubleSql(lo)} THEN -1 WHEN ${value} >= ${doubleSql(hi)} THEN ${bins} ELSE ${idx} END` as ExprNode;

	return { expr, space, d0, scaleFactor, bins };
}

/** The smallest DOUBLE with full precision. */
const MIN_NORMAL = 2.2250738585072014e-308;

/**
 * Whether bins at `scaleFactor` are at least as fine as the pixels of a view
 * of `span` (in the bins' space) over `pixelExtent`. An unknown view (no span or extent) passes.
 * One rule for the query-time check and for keeping a table on activation.
 */
export function binsFineEnough(scaleFactor: number, span: number, pixelExtent: number): boolean {
	if (!(span > 0) || !(pixelExtent > 0)) return true;
	// A relative tolerance absorbs rounding in a view that did not move.
	return scaleFactor >= (pixelExtent / span) * (1 - 1e-6);
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

interface StatResult {
	outputExpr: ExprNode;
	nextCounter: number;
}

/**
 * Compute sufficient statistics for a single aggregate node.
 * Returns the recombined output expression and adds partial columns to preaggCols.
 * Returns null if the aggregate is not decomposable.
 */
function sufficientStats(
	agg: AggregateNode,
	preaggCols: Record<string, ExprNode>,
	counter: number
): StatResult | null {
	if (agg.isDistinct) return null;

	const name = agg.name.toLowerCase();
	const args = agg.args;

	switch (name) {
		case 'count': {
			const [col, counter1] = addStat(preaggCols, count(...args), agg, counter);
			return {
				outputExpr: coalesce(sum(column(col)), literal(0)) as ExprNode,
				nextCounter: counter1
			};
		}

		case 'sum': {
			const [col, counter1] = addStat(preaggCols, sum(args[0]), agg, counter);
			return {
				outputExpr: sum(column(col)) as ExprNode,
				nextCounter: counter1
			};
		}

		case 'avg': {
			const [sumCol, counter1] = addStat(preaggCols, sum(args[0]), agg, counter);
			const [cntCol, counter2] = addStat(preaggCols, count(args[0]), agg, counter1);
			return {
				outputExpr: div(sum(column(sumCol)), coalesce(sum(column(cntCol)), literal(1))) as ExprNode,
				nextCounter: counter2
			};
		}

		case 'min': {
			const [col, counter1] = addStat(preaggCols, min(args[0]), agg, counter);
			return {
				outputExpr: min(column(col)) as ExprNode,
				nextCounter: counter1
			};
		}

		case 'max': {
			const [col, counter1] = addStat(preaggCols, max(args[0]), agg, counter);
			return {
				outputExpr: max(column(col)) as ExprNode,
				nextCounter: counter1
			};
		}

		default:
			return null;
	}
}

/**
 * Add a partial-statistic column to the preagg table, deduplicating by expression string.
 * Returns [columnName, nextCounter].
 */
function addStat(
	preaggCols: Record<string, ExprNode>,
	expr: ExprNode,
	sourceAgg: AggregateNode,
	counter: number
): [string, number] {
	// Propagate FILTER clause from source aggregate
	const finalExpr = sourceAgg.filter ? (expr as AggregateNode).where(sourceAgg.filter) : expr;
	const key = finalExpr.toString();

	// Check for existing identical partial
	for (const [name, existing] of Object.entries(preaggCols)) {
		if (name.startsWith('__ps') && existing.toString() === key) {
			return [name, counter];
		}
	}

	const colName = `__ps${counter}`;
	preaggCols[colName] = finalExpr as ExprNode;
	return [colName, counter + 1];
}
