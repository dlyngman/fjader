import { describe, it, expect } from 'vitest';
import { guideOrigin, originFar, originFor, ORIGIN_WIDTHS } from './time-origin';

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

describe('a guide’s origin', () => {
	const TEN_YEARS = 10 * 365 * 86400;
	const HOUR = 3600;

	it('stays 0 on a shallow view: the chart’s own params draw it', () => {
		expect(guideOrigin(0, 0, TEN_YEARS)).toBe(0);
		expect(guideOrigin(0, 30 * HOUR, 40 * HOUR)).toBe(0);
	});

	it('moves to the view’s own origin past 64 widths, and keeps it within them', () => {
		const here = guideOrigin(0, TEN_YEARS - HOUR, TEN_YEARS);
		expect(here).toBe(originFor(TEN_YEARS - HOUR, HOUR));
		// 10 widths on: the same origin, no rewrite of what was counted from it.
		expect(guideOrigin(here, TEN_YEARS - 11 * HOUR, TEN_YEARS - 10 * HOUR)).toBe(here);
		// 100 widths on: another.
		const there = guideOrigin(here, TEN_YEARS - 101 * HOUR, TEN_YEARS - 100 * HOUR);
		expect(there).not.toBe(here);
		expect(originFar(TEN_YEARS - 101 * HOUR, HOUR, there)).toBe(false);
	});

	it('keeps a deep origin on a zoom-out, and goes back to 0 near t0', () => {
		const deep = guideOrigin(0, TEN_YEARS - HOUR, TEN_YEARS);
		// The whole ten years is within a width of it: kept, as the query origin is.
		expect(guideOrigin(deep, 0, TEN_YEARS)).toBe(deep);
		expect(guideOrigin(deep, 10 * HOUR, 11 * HOUR)).toBe(0);
	});

	it('keeps its origin for a view it cannot judge', () => {
		expect(guideOrigin(4096, 5, 5)).toBe(4096);
		expect(guideOrigin(4096, NaN, 10)).toBe(4096);
	});
});
