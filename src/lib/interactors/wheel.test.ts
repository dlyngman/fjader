import { describe, it, expect } from 'vitest';
import { scaleBrushExtent1D } from './brush-utils';
import { shiftWheelDelta, wheelPartOf, wheelBrushFactor, wheelZoomFactor } from './wheel';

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

describe('wheelZoomFactor', () => {
	it('zooms in for a wheel up, out for a wheel down, and not at 0', () => {
		expect(wheelZoomFactor(-100)).toBeCloseTo(1.284, 3);
		expect(wheelZoomFactor(100)).toBeCloseTo(0.779, 3);
		expect(wheelZoomFactor(0)).toBe(1);
	});

	it('undoes a step with the step back', () => {
		expect(wheelZoomFactor(120) * wheelZoomFactor(-120)).toBeCloseTo(1, 12);
	});

	it('zooms by a merged event as by the events it was merged from', () => {
		expect(wheelZoomFactor(300)).toBeCloseTo(wheelZoomFactor(100) ** 3, 12);
	});

	it('is capped at a factor of e for one event', () => {
		expect(wheelZoomFactor(1e9)).toBeCloseTo(1 / Math.E, 12);
		expect(wheelZoomFactor(-1e9)).toBeCloseTo(Math.E, 12);
	});
});

describe('wheelBrushFactor', () => {
	it('grows a brush for a positive step, of either delta, and undoes it with the step back', () => {
		expect(wheelBrushFactor({ deltaX: 0, deltaY: 100 })).toBeCloseTo(1.105, 3);
		expect(wheelBrushFactor({ deltaX: 100, deltaY: 0 })).toBeCloseTo(1.105, 3);
		expect(
			wheelBrushFactor({ deltaX: 0, deltaY: 100 }) * wheelBrushFactor({ deltaX: 0, deltaY: -100 })
		).toBeCloseTo(1, 12);
	});

	it('keeps a brush’s ends in order, and apart, for a step of any size', () => {
		for (const deltaY of [-999, -1000, -1001, -5000, -1e9, 1e9]) {
			const factor = wheelBrushFactor({ deltaX: 0, deltaY });
			const [min, max] = scaleBrushExtent1D(10, 20, factor);
			expect(max - min).toBeGreaterThanOrEqual(10 / Math.E - 1e-9);
			expect(max - min).toBeLessThanOrEqual(10 * Math.E + 1e-9);
		}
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
