/**
 * Where a time scale's marks count their positions from, near the view
 * (TimeScaleState.queryOrigin).
 *
 * A time value reaches the GPU as one f32 of seconds from an origin. An f32 a
 * view-width from it resolves a 2^-24th of the view; at 64 view-widths the
 * worst is about a hundredth of a pixel of a 3400 px plot, and at 1000 about
 * a fifth. The origin moves when the view is more than 64 widths from it, so
 * a mark that re-queries late is still exact to the eye meanwhile.
 */

/** View-widths from its origin past which a view wants another. */
export const ORIGIN_WIDTHS = 64;

/** Whether the view `[start, start + span]` (seconds from t0) is more than ORIGIN_WIDTHS widths from `origin`. */
export function originFar(start: number, span: number, origin: number): boolean {
	if (!(span > 0) || !Number.isFinite(start) || !Number.isFinite(origin)) return false;
	const away = Math.max(Math.abs(start - origin), Math.abs(start + span - origin)) / span;
	return away > ORIGIN_WIDTHS;
}

/**
 * The origin for a view: the multiple of 2^k whole seconds nearest its
 * middle, 2^k the largest power of two not past the span (and no less than a
 * second), so it is within half a view of the middle and on a grid a mark's
 * cull keeps its cells on. A view under a second has it up to half a second
 * away, still exact to about 30 ns.
 */
export function originFor(start: number, span: number): number {
	if (!(span > 0) || !Number.isFinite(start)) return 0;
	const step = Math.max(1, 2 ** Math.floor(Math.log2(span)));
	const origin = Math.round((start + span / 2) / step) * step;
	return origin === 0 ? 0 : origin;
}
