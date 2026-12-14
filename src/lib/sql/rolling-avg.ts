// =============================================================================
// RollingAvgNode — lazy window expression for LOD smoothing overlay
//
// Like AutoBinNode, this is a "recipe" that defers SQL expression construction
// to query-building time. The window size and mode may be getters, read each
// time the expression is built: the mark resolves its select in a $derived, so
// reading them there tracks whatever they read, and a change re-queries the
// existing mark rather than recreating it. Same as topN's count.
// =============================================================================

import {
	avg,
	frameRows,
	preceding,
	following,
	currentRow,
	isAggregateExpression,
	type AggregateNode,
	type ExprNode
} from '@uwdata/mosaic-sql';

import type { ChannelRecipe } from './expression-utils';

export type SmoothMode = 'centered' | 'trailing' | 'leading';

/**
 * Inner expression for the rolling average. One of:
 *   - a column name (string), or a row-level expression (a node: a column
 *     reference, a CASE that leaves gaps): wrapped in avg()
 *   - an AggregateNode (e.g. avg(...), sum(...)): used as-is, the window
 *     smooths the per-group result
 *
 * A string is a COLUMN NAME, quoted as one. An expression must come as its
 * node: its text as a string is looked for as a column of that name.
 */
export type RollingAvgInner = string | ExprNode | AggregateNode;

/** What a window orders or partitions by: a column name, or an expression's node. */
export type RollingAvgField = string | ExprNode;

export class RollingAvgNode implements ChannelRecipe {
	/** What it resolves to (ChannelRecipe): a window over the mark's groups. */
	readonly resolvesTo = 'window' as const;
	/** The column or aggregate expression to roll. */
	inner: RollingAvgInner;
	/** The column or expression to ORDER BY in the window frame. */
	orderByField: RollingAvgField;
	/** Optional PARTITION BY column or expression (series grouping). */
	partitionByField: RollingAvgField | null;
	/** Type marker for detection. */
	isRollingAvgNode = true as const;

	#window: () => number;
	#mode: () => SmoothMode;

	constructor(
		inner: RollingAvgInner,
		orderByField: RollingAvgField,
		partitionByField: RollingAvgField | null,
		windowSize: number | (() => number) = 1,
		mode: SmoothMode | (() => SmoothMode) = 'centered'
	) {
		this.inner = inner;
		this.orderByField = orderByField;
		this.partitionByField = partitionByField;
		this.#window = typeof windowSize === 'number' ? () => windowSize : windowSize;
		this.#mode = typeof mode === 'function' ? mode : () => mode;
	}

	/** Rows in each direction for centered, total for trailing. */
	get windowSize(): number {
		return this.#window();
	}

	/** 'centered' (±N), 'trailing' (←N) or 'leading' (→N). */
	get mode(): SmoothMode {
		return this.#mode();
	}

	/** Resolve to a Mosaic window expression with current (or overridden) parameters. */
	resolve(windowOverride?: number, modeOverride?: SmoothMode) {
		const w = windowOverride ?? this.windowSize;
		const m = modeOverride ?? this.mode;
		const frame =
			m === 'trailing'
				? frameRows([preceding(w), currentRow()])
				: m === 'leading'
					? frameRows([currentRow(), following(w)])
					: frameRows([preceding(w), following(w)]);
		// A column or a row-level expression: wrapped in avg() (smoothing the
		// rows' own values). An aggregate: as it is (smoothing the groups').
		const base = isAggregateNode(this.inner) ? this.inner : avg(this.inner as string | ExprNode);
		const windowed = this.partitionByField
			? base.partitionby(this.partitionByField).orderby(this.orderByField)
			: base.orderby(this.orderByField);
		const node = windowed.frame(frame);
		MEANS_OF_GROUPS.add(node);
		return node;
	}
}

/**
 * The window nodes a rolling average made. Over an aggregate, the query is
 * split: the aggregate per group inside, a window over the groups outside
 * (query-builder's buildOuterWindow). For a window that IS that aggregate
 * (`sum(x) OVER`, a running total) the outer function follows the inner one,
 * a sum of sums. A rolling average smooths the groups' values, so its outer
 * function is the mean, whatever the inner one: a sum line's smoothing showed
 * rolling sums, three times the line at a window of one.
 */
const MEANS_OF_GROUPS = new WeakSet<object>();

/** Whether a window node averages its groups' values (a rolling average's): see MEANS_OF_GROUPS. */
export function isMeanOfGroups(node: unknown): boolean {
	return typeof node === 'object' && node !== null && MEANS_OF_GROUPS.has(node);
}

/**
 * Whether `inner` is ONE aggregate, which a window can be put over. An
 * expression over aggregates (a ratio of sums) is not: it has no `orderby`,
 * and no outer window to recombine it by. Said here, where it is given,
 * not as "base.orderby is not a function" where the query is built.
 */
function isAggregateNode(inner: RollingAvgInner): inner is AggregateNode {
	if (typeof inner === 'string' || !isAggregateExpression(inner)) return false;
	if (typeof (inner as Partial<AggregateNode>).orderby !== 'function') {
		throw new Error(
			`A rolling average smooths a column, a row-level expression or one aggregate; ` +
				`"${inner}" is an expression over aggregates.`
		);
	}
	return true;
}

export function isRollingAvgExpression(expr: unknown): expr is RollingAvgNode {
	return (
		typeof expr === 'object' &&
		expr !== null &&
		(expr as { isRollingAvgNode?: unknown }).isRollingAvgNode === true
	);
}
