import { describe, it, expect } from 'vitest';
import { shiftWheelDelta, wheelPartOf } from './wheel';

/** Deltas as Chrome on macOS sent them, from a mouse wheel and a trackpad. */
describe('shiftWheelDelta', () => {
	it('reads a mouse wheel under Shift, which comes as deltaX alone', () => {
		expect(shiftWheelDelta({ deltaX: 43, deltaY: 0 })).toBe(43);
		expect(shiftWheelDelta({ deltaX: -41, deltaY: 0 })).toBe(-41);
	});

	it('reads a trackpad swipe as its deltaY, past the pixel or two of deltaX beside it', () => {
		expect(shiftWheelDelta({ deltaX: -2, deltaY: 9 })).toBe(9);
		expect(shiftWheelDelta({ deltaX: 1, deltaY: -15 })).toBe(-15);
	});

	it('reads a plain vertical wheel as its deltaY', () => {
		expect(shiftWheelDelta({ deltaX: 0, deltaY: -115 })).toBe(-115);
	});

	it('is 0 for a gesture of no delta', () => {
		expect(shiftWheelDelta({ deltaX: 0, deltaY: 0 })).toBe(0);
	});
});

describe('wheelPartOf', () => {
	const SETTLE = 300;

	it('is the level of detail while Shift is held, and a zoom otherwise', () => {
		expect(wheelPartOf(true, 1000, 0, SETTLE)).toBe('detail');
		expect(wheelPartOf(false, 1000, 0, SETTLE)).toBe('view');
	});

	it('is the tail of a Shift+scroll when Shift was let go while the wheel still runs', () => {
		// A trackpad's momentum: events every frame or so after the last one under Shift.
		expect(wheelPartOf(false, 1016, 1000, SETTLE)).toBe('tail');
		expect(wheelPartOf(false, 1300, 1000, SETTLE)).toBe('tail');
	});

	it('is a zoom again once the wheel has paused', () => {
		expect(wheelPartOf(false, 1301, 1000, SETTLE)).toBe('view');
	});

	it('stays the tail through a long run of momentum, each event keeping it open', () => {
		let last = 1000;
		for (let now = 1016; now < 2600; now += 16) {
			expect(wheelPartOf(false, now, last, SETTLE)).toBe('tail');
			last = now;
		}
		expect(wheelPartOf(false, last + SETTLE + 1, last, SETTLE)).toBe('view');
	});

	it('goes back to the level of detail if Shift is pressed again', () => {
		expect(wheelPartOf(true, 1100, 1000, SETTLE)).toBe('detail');
	});
});
