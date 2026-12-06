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
