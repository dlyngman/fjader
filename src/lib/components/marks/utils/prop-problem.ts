import type { ChartContext } from '$lib/types';

/**
 * A mark refuses its own props (a bar on a time axis given one end, a rect
 * given a plain value where it needs an extent) and builds nothing: said on
 * its chart as a mark that draws nothing, and in the console once per
 * message; taken back when the props are right. `error` null: they are.
 */
export function reportPropProblem(
	chartContext: ChartContext,
	markId: string,
	error: string | null
): void {
	const config = chartContext.config;
	if (error === null) {
		config?.resolve?.(markId, 'props');
		return;
	}
	const known = config?.problems?.some(
		(p) => p.markId === markId && p.kind === 'props' && p.message.endsWith(error)
	);
	if (!known) console.error(`fjader: ${markId} draws nothing: ${error}`);
	config?.report?.({
		markId,
		kind: 'props',
		severity: 'fatal',
		message: `draws nothing: ${error}`
	});
}
