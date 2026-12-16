/**
 * A mark whose setup never completes draws nothing, and before this said
 * nothing either: 0.11.0 shipped with every bar coloured by a field waiting
 * for a series scale no part of it attaches, no error, no problem, and its
 * chart loading for good. So a setup watches itself (MarkLifecycleV2) and
 * says, on the chart and once in the console, what it is still waiting for.
 *
 * Two thresholds, by what it waits for. A scale the mark's own channels
 * attach (MarkColor, MarkSeries) comes from its effects, never from the
 * network or the database: still missing after a few seconds, it is not
 * coming. Setup queries can be slow for real (DuckDB starting cold, a large
 * file over the network): they are given longer.
 */

/** What a setup is waiting for, once its chart's scales exist. */
export type SetupWait = 'colour scale' | 'series scale' | 'queries';

/** How long a setup may wait for a scale its own channels attach. */
export const SETUP_ATTACH_STALL_MS = 3000;
/** How long a setup may wait for its queries. */
export const SETUP_QUERY_STALL_MS = 15000;

/** The threshold for `wait`. */
export function setupStallThreshold(wait: SetupWait): number {
	return wait === 'queries' ? SETUP_QUERY_STALL_MS : SETUP_ATTACH_STALL_MS;
}

/**
 * What a setup that has waited `elapsedMs` for `wait` says, or null while
 * that is still within its threshold. The same words however long past it,
 * so the console says it once.
 */
export function setupStallMessage(wait: SetupWait, elapsedMs: number): string | null {
	const threshold = setupStallThreshold(wait);
	if (elapsedMs < threshold) return null;
	const seconds = threshold / 1000;
	if (wait === 'queries') {
		return `draws nothing yet: its setup queries have not answered in ${seconds} s.`;
	}
	return (
		`draws nothing: its setup has waited more than ${seconds} s for its ${wait}, ` +
		`which the mark's own ${wait === 'colour scale' ? 'colour' : 'series'} channel attaches. ` +
		`It is not coming: this is a bug in fjader.`
	);
}
