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
