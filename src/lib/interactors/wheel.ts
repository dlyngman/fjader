/**
 * The step of a Shift+wheel gesture, signed: the larger of its two deltas.
 *
 * Shift turns a mouse wheel horizontal (macOS; Chrome on Windows too): the
 * step comes in `deltaX`, and `deltaY` is 0. Read as `deltaY` alone, every
 * step of it went one way, and a level of detail ran to its bound and stayed.
 * A trackpad keeps a vertical swipe in `deltaY`, with a pixel or two of
 * `deltaX` beside it, which the larger delta leaves out.
 *
 * Measured in Chrome on macOS: Shift with the wheel turned up gives positive
 * `deltaX`, as a Shift+swipe up on the trackpad gives positive `deltaY`, so
 * one gesture means one direction on either.
 */
export function shiftWheelDelta(event: Pick<WheelEvent, 'deltaX' | 'deltaY'>): number {
	return Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
}

/** A brush's growth per pixel of Shift+wheel, in the exponent: a notch of 100 is about 1.11. */
const BRUSH_PER_PIXEL = 0.001;
/** The most one event scales a brush by, in pixels of wheel: a factor of e, either way. */
const MAX_BRUSH_DELTA = 1000;

/**
 * The factor a Shift+wheel event scales a brush by: above 1 grows it, for a
 * positive step (shiftWheelDelta). Exponential, as wheelZoomFactor is: never
 * zero or negative, which would collapse the brush or swap its ends.
 */
export function wheelBrushFactor(event: Pick<WheelEvent, 'deltaX' | 'deltaY'>): number {
	const delta = Math.max(-MAX_BRUSH_DELTA, Math.min(MAX_BRUSH_DELTA, shiftWheelDelta(event)));
	return Math.exp(delta * BRUSH_PER_PIXEL);
}

/**
 * What a wheel event on a chart is part of:
 *
 * - `detail`: Shift is held: the level of detail (a mark's bins, its
 *   smoothing) follows it.
 * - `tail`: Shift is not held, but a `detail` event came less than
 *   `settleMs` ago: the same gesture still. A trackpad goes on sending wheel
 *   events after the fingers lift, for a second or so, and Shift is often let
 *   go before they stop: taken for themselves they zoomed the chart at the
 *   end of every such swipe. They change nothing, and each one keeps the
 *   gesture open, so the tail is over when the wheel has paused.
 * - `view`: anything else: a zoom.
 *
 * `lastDetailAt`: when the gesture's last `detail` or `tail` event came
 * (performance.now()), or 0 for none.
 */
export function wheelPartOf(
	shift: boolean,
	now: number,
	lastDetailAt: number,
	settleMs: number
): 'detail' | 'tail' | 'view' {
	if (shift) return 'detail';
	return lastDetailAt > 0 && now - lastDetailAt <= settleMs ? 'tail' : 'view';
}

/** Zoom per pixel of wheel, in the exponent: a mouse notch of 100 is a factor of about 1.28. */
const ZOOM_PER_PIXEL = 0.0025;
/** The most one event zooms by, in pixels of wheel: a factor of e, either way. */
const MAX_ZOOM_DELTA = 400;

/**
 * The factor a wheel event zooms by: above 1 zooms in (wheel up, `deltaY` < 0).
 *
 * Exponential, so it is positive for any delta, a step back undoes a step
 * forward, and events the browser merged zoom as they would have one by one,
 * up to MAX_ZOOM_DELTA.
 */
export function wheelZoomFactor(deltaY: number): number {
	const delta = Math.max(-MAX_ZOOM_DELTA, Math.min(MAX_ZOOM_DELTA, deltaY));
	return Math.exp(-delta * ZOOM_PER_PIXEL);
}
