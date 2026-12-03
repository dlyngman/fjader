/**
 * A measuring instrument: how often Svelte effects and deriveds re-read a
 * scale's per-frame state, by what they read. Each such read is a
 * reactive consumer re-running because a scale moved (or reading it for the
 * first time). Reads outside a tracking context (the animation loop's own,
 * the GPU's) are not counted.
 *
 * Off unless a measuring page turns it on (`/test/dashboard-30?reruns=1`):
 * then one boolean test per read; on, a `$effect.tracking()` call and an
 * increment. The counts are cumulative: a page records them at each step
 * and takes differences.
 */

/** What is read: a continuous or band scale's version, a band morph's frame, a reorder's positions. */
export const SCALE_READ_KINDS = [
	'linear',
	'band',
	'bandSlotFrame',
	'color',
	'parallelReorder'
] as const;
export type ScaleReadKind = (typeof SCALE_READ_KINDS)[number];

const counts = new Float64Array(SCALE_READ_KINDS.length);
let enabled = false;

/** Start counting (a measuring page, before its charts mount). */
export function enableScaleReads(): void {
	enabled = true;
}

/** Count a read of `kind`'s per-frame state, if a reactive consumer is reading. */
export function countScaleRead(kind: number): void {
	if (enabled && $effect.tracking()) counts[kind]++;
}

/** The counts so far, by kind. */
export function scaleReads(): Record<ScaleReadKind, number> {
	const out = {} as Record<ScaleReadKind, number>;
	SCALE_READ_KINDS.forEach((kind, i) => (out[kind] = counts[i]));
	return out;
}

export const READ_LINEAR = 0;
export const READ_BAND = 1;
export const READ_BAND_SLOT_FRAME = 2;
export const READ_COLOR = 3;
export const READ_PARALLEL_REORDER = 4;
