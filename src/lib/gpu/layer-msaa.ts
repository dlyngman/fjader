/**
 * Whether a layer wants multisampling, by what it draws.
 *
 * - `avoid`: it antialiases its own edges in its shader, and multisampling
 *   only makes every covered sample of every instance a blend. Dots: a
 *   scatter's pass at 4x costs 1.5 to 8 times the same pass at 1x.
 * - `require`: its edges are antialiased by multisampling alone. Lines, areas
 *   and parallel lines; and rects, until their shader fades its own edges (a
 *   bar that travels would shimmer without).
 * - `any`: it looks the same either way, and is drawn in whichever pass its
 *   chart has: grid lines, axes and borders (on pixel boundaries), text (an
 *   atlas), rules.
 *
 * A chart with no `require` layer is drawn without multisampling at all. A
 * mark type not named here is `require`: what every layer was.
 */
export type MsaaPreference = 'avoid' | 'require' | 'any';

const ANY = ['grid-line', 'axis-', 'plot-border', 'texts', 'labels-', 'rule'];

export function msaaPreference(markType: string): MsaaPreference {
	if (markType === 'dots' || markType.startsWith('dots-')) return 'avoid';
	for (const prefix of ANY) if (markType.startsWith(prefix)) return 'any';
	return 'require';
}

/**
 * The sample count each of a chart's layers is drawn with, in drawing order.
 *
 * A layer that avoids multisampling is drawn without it (1) and one that
 * requires it with it (`msaa`). One that takes either joins the run that is
 * open: the layer before it, or, before any layer has decided, the first that
 * does (1 when none does). So the count changes only where a layer that
 * avoids multisampling meets one that requires it: z-order is exact, a
 * scatter's dots are never multisampled, and a chart with no layer that
 * requires multisampling has none at all.
 */
export function layerSamples(layers: readonly MsaaPreference[], msaa: number): number[] {
	let open = 1;
	for (const wants of layers) {
		if (wants !== 'any') {
			open = wants === 'avoid' ? 1 : msaa;
			break;
		}
	}
	return layers.map((wants) => {
		if (wants !== 'any') open = wants === 'avoid' ? 1 : msaa;
		return open;
	});
}
