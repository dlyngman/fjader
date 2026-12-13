import { describe, it, expect } from 'vitest';
import { originFar, originFor, ORIGIN_WIDTHS } from './time-origin';

const YEAR = 365 * 86400;

/** The worst position error, in px of 3408, of a view's values as one f32 from `origin`. */
function worst(start: number, span: number, origin: number): number {
	let error = 0;
	for (let i = 0; i <= 256; i++) {
		const t = start + (span * i) / 256 + 0.123456;
		error = Math.max(error, Math.abs(Math.fround(t - origin) - (t - origin)));
	}
	return (error / span) * 3408;
}

describe('a time scale’s origin near the view', () => {
	it('keeps a view exact to a hundredth of a pixel within ORIGIN_WIDTHS widths of it', () => {
		const span = 3600;
		const start = 10 * YEAR;
		expect(worst(start, span, originFor(start, span))).toBeLessThan(0.01);
		expect(worst(start, span, start - (ORIGIN_WIDTHS - 1) * span)).toBeLessThan(0.02);
		// From t0, ten years out: the 32 s grid.
		expect(worst(start, span, 0)).toBeGreaterThan(5);
	});

	it('is whole seconds on a power-of-two grid, within half a view of its middle', () => {
		for (const [start, span] of [
			[10 * YEAR - 1800, 3600],
			[123456.7, 60],
			[-5 * YEAR, 30 * 86400],
			[1e6 + 0.3, 5]
		]) {
			const origin = originFor(start, span);
			const step = 2 ** Math.floor(Math.log2(span));
			expect(Number.isInteger(origin)).toBe(true);
			expect(Math.abs(origin % step)).toBe(0);
			expect(Math.abs(origin - (start + span / 2))).toBeLessThanOrEqual(step / 2);
		}
		expect(originFor(1000.2, 0.001)).toBe(1000);
	});

	it('is far past ORIGIN_WIDTHS widths, either side', () => {
		const span = 60;
		expect(originFar(1000, span, 1000)).toBe(false);
		expect(originFar(1000 + (ORIGIN_WIDTHS - 2) * span, span, 1000)).toBe(false);
		expect(originFar(1000 + (ORIGIN_WIDTHS + 1) * span, span, 1000)).toBe(true);
		expect(originFar(1000 - (ORIGIN_WIDTHS + 1) * span, span, 1000)).toBe(true);
		expect(originFar(10 * YEAR, 10 * YEAR, 0)).toBe(false);
		expect(originFar(NaN, 1, 0)).toBe(false);
	});
});
