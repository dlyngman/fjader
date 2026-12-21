/**
 * The view's x-range as a filter on a mark's SOURCE rows, for its count of
 * points in a view (DensityHost): what lets the count read the rows of the
 * view and not every row of the table.
 *
 * Counted by wrapping, a mark's query groups (or windows) every row of the
 * table, and the view is applied to what comes out: on a line with a group
 * a second, 216k groups a count to learn a few thousand. Filtered by the
 * view's x on the source, its query groups the rows of the view only.
 *
 * - An x that is a row's own value (a column, a time column, an expression
 *   of the row): the groups of rows in the view are the groups in the view,
 *   so an aggregated line counts exactly what it did. A window's values near
 *   the view's edges miss their neighbours outside it: only the count's y
 *   condition reads them, so a few edge rows can fall in or out of a y-range.
 *   A level of detail does not turn on those.
 * - Null, and the count wraps the mark's query as it did: an x that is an
 *   aggregate, a window or a bin (no row has it); a mark with a limit, or
 *   with SQL transforms or a ranking sort of its author's (`rowsTransformed`:
 *   which rows survive depends on all of them, a topN's or a normalize's);
 *   a view with an end at infinity.
 */
import { column, type ExprNode } from '@uwdata/mosaic-sql';
import { buildColumnRef, intervalPredicate } from '$lib/sql/predicates';
import { channelExprKind } from '$lib/sql/expression-utils';
import type { QueryParts } from '$lib/query-engine/query-builder';

export function viewXPredicate(
	parts: QueryParts,
	xLo: number,
	xHi: number,
	opts: {
		/** The x axis's origin t0 in epoch seconds, on a time axis: the view's ends count from it. */
		originSeconds: number | null;
		limit: number | null | undefined;
		rowsTransformed: boolean;
	}
): ExprNode | null {
	if (opts.rowsTransformed || opts.limit != null) return null;
	if (!Number.isFinite(xLo) || !Number.isFinite(xHi) || xLo > xHi) return null;
	if (parts.bins?.x) return null;
	const kind = channelExprKind(parts.selectDef.x);
	if (kind === null || kind === 'aggregate' || kind === 'window') return null;
	// A time channel: its value as the table has it, the view in seconds from t0.
	const time = parts.timeChannels?.get('x');
	if (time) {
		if (opts.originSeconds == null) return null;
		const ref = buildColumnRef(time, { originSeconds: opts.originSeconds });
		return ref ? intervalPredicate(ref, xLo, xHi) : null;
	}
	// A number: a channel that IS a column (what it was before any cast).
	const source = parts.passthroughChannels?.get('x');
	if (!source) return null;
	return intervalPredicate(column(source) as ExprNode, xLo, xHi);
}
