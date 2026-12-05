/**
 * The tooltip lookup weighs a data distance by pixels per unit at the
 * pointer, so the nearest row is the nearest on screen.
 */
import { describe, it, expect } from 'vitest';
import { scaleLinear, scaleLog } from 'd3-scale';
import { pxPerUnitAt } from './TooltipManager.svelte';

/** Within 1 % of `expected`. */
const near = (actual: number, expected: number) =>
	expect(Math.abs(actual / expected - 1)).toBeLessThan(0.01);

describe('pxPerUnitAt', () => {
	it('a linear scale: its slope, whatever the domain’s size', () => {
		const wide = scaleLinear().domain([0, 1000]).range([0, 500]);
		near(pxPerUnitAt(wide, 300), 0.5);
		const narrow = scaleLinear().domain([0, 0.01]).range([0, 500]);
		near(pxPerUnitAt(narrow, 0.004), 50000);
	});

	it('a log scale: the slope where the pointer is', () => {
		// 100 px a decade: the slope at v is 100 / (ln 10 × v).
		const log = scaleLog().domain([0.0001, 10000]).range([0, 800]);
		const slope = (v: number) => 100 / (Math.LN10 * v);
		near(pxPerUnitAt(log, 1000), slope(1000));
		near(pxPerUnitAt(log, 2), slope(2));
		near(pxPerUnitAt(log, 0.001), slope(0.001));
		// The step to value + 1, which this replaced: 300 px a unit at 0.001,
		// where the slope is over 43 000.
		expect(log(1.001) - log(0.001)).toBeLessThan(slope(0.001) / 100);
	});

	it('a scale that does not move: 0, not a division by zero', () => {
		const flat = Object.assign(() => 10, { invert: () => 5 });
		expect(pxPerUnitAt(flat, 3)).toBe(0);
	});
});
