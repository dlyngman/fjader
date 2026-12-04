/**
 * The column that carries a window's exact order value: the date or
 * timestamp a time channel is drawn from, for a window whose frame is a span
 * of time (query-builder's `exactOrder`). A time channel itself holds seconds
 * from its scale's origin in f32, which an INTERVAL cannot be subtracted
 * from.
 *
 * It lives inside a mark's query only: the window reads it in the query's
 * inner part, and the outer SELECT does not project it. Whatever handles a
 * query's columns by name knows it by this prefix: it is never cast to REAL
 * (it is not a number), never padded as a measure, and in no result.
 */
export const WINDOW_TIME_PREFIX = '__dplot_wt_';

/** Whether a column of a query is a window's exact order value, not a channel. */
export function isWindowTimeColumn(alias: string): boolean {
	return alias.startsWith(WINDOW_TIME_PREFIX);
}

/** The channel a window's exact order value stands beside. */
export function windowTimeChannel(alias: string): string {
	return alias.slice(WINDOW_TIME_PREFIX.length);
}
