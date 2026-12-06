import { isAggregateExpression, isColumnParam, isColumnRef, isNode } from '@uwdata/mosaic-sql';
import type { ExprNode } from '@uwdata/mosaic-sql';

/** Check if an AST node is a window expression (e.g. sum('x').partitionby(...).orderby(...)). */
export function isWindowExpression(node: unknown): boolean {
	return isNode(node) && (node as { type: string }).type === 'WINDOW';
}

/**
 * Check if a node is a verbatim SQL fragment (built with mosaic's `sql` tag)
 * whose text contains a window function.
 *
 * Structural analysis cannot see inside a verbatim fragment, and mosaic's
 * `isAggregateExpression` collapses two very different cases onto the same
 * return value: it walks such a node, spots `) over ` in the lowercased text
 * and stops *without setting a flag* — returning 0, exactly what a provably
 * plain column ref returns. Callers that read 0 as "pure dimension" then put a
 * window expression into GROUP BY, which is invalid: windows are evaluated
 * after grouping, so the database rejects the query.
 *
 * This distinguishes the two so callers can bail instead of emitting bad SQL.
 * The text handling mirrors mosaic's walker (strip scalar-subquery content,
 * then look for `) over `) so the two agree on what counts as a window.
 *
 * Note this is deliberately narrow: it does not try to detect verbatim
 * DISTINCT or other unsupported constructs, only the case that silently
 * produces an invalid GROUP BY.
 */
export function isVerbatimWindowExpression(node: unknown): boolean {
	if (!isNode(node)) return false;
	const type = (node as { type: string }).type;
	if (type !== 'FRAGMENT' && type !== 'VERBATIM') return false;

	let s = `${node}`.toLowerCase();
	const sub = s.indexOf('(select ');
	if (sub >= 0) s = s.slice(0, sub);
	return s.includes(') over ');
}

// ---------------------------------------------------------------------------
// What a channel's value is, before it is resolved
// ---------------------------------------------------------------------------

/**
 * A channel value that is a RECIPE: an object that becomes a SQL expression
 * only when the mark builds its query (`bin()`, a rolling average), so that
 * a parameter it reads can change without recreating the mark. It says what
 * it becomes, which is all a caller deciding about the channel needs.
 *
 * A recipe is NOT a Mosaic node, and must not pass `isNode()`: Mosaic's
 * `Query`, `collectColumns` and `rewrite` take a node for a concrete SQL
 * expression with a valid `toString()`. So `isNode(x) && is…(x)` passes over
 * every recipe, which is how they came to be classified by hand, or not at
 * all, at each place that asked. `channelExprKind` asks once.
 */
export interface ChannelRecipe {
	/** What `resolve()` gives: a bin's edge expression, or a window expression. */
	readonly resolvesTo: 'bin' | 'window';
}

export function isChannelRecipe(value: unknown): value is ChannelRecipe {
	if (typeof value !== 'object' || value === null || isNode(value)) return false;
	const to = (value as { resolvesTo?: unknown }).resolvesTo;
	return to === 'bin' || to === 'window';
}

/**
 * What a channel's value is, as a mark was given it:
 *
 * - `bin`: a `bin()`: an axis's values grouped into bins that move with the view
 * - `window`: a window expression, a rolling average (a recipe for one), or a
 *   verbatim fragment holding one: computed over the mark's groups
 * - `aggregate`: an aggregate, or an expression over aggregates
 * - `column`: a column, by name or as a plain column reference
 * - `expression`: any other SQL expression: a value of each row
 *
 * Null for what is no expression at all: nothing, a constant number, an
 * array, a `{ field, … }` object.
 *
 * `column` and `expression` are a value of each source row; `aggregate` and
 * `window` are computed from many; a `bin` is a row's value until the view
 * moves.
 */
export type ChannelExprKind = 'bin' | 'window' | 'aggregate' | 'column' | 'expression';

export function channelExprKind(value: unknown): ChannelExprKind | null {
	if (value == null) return null;
	if (typeof value === 'string') return 'column';
	if (isChannelRecipe(value)) return value.resolvesTo;
	if (!isNode(value)) return null;
	// Before the aggregate test: a window over an aggregate holds one.
	if (isWindowExpression(value) || isVerbatimWindowExpression(value)) return 'window';
	if (isAggregateExpression(value as ExprNode)) return 'aggregate';
	return isColumnRef(value) && !isColumnParam(value) ? 'column' : 'expression';
}

/** Computed from many rows, not a value of each: an aggregate or a window. */
export function isComputedChannel(value: unknown): boolean {
	const kind = channelExprKind(value);
	return kind === 'aggregate' || kind === 'window';
}
