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
