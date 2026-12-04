import { describe, it, expect } from 'vitest';
import { shiftWheelDelta } from './wheel';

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
