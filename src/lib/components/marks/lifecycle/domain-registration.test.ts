import { describe, it, expect } from 'vitest';
import {
	registerDataDerivedDomains,
	registersContinuousAgain,
	registersPositional,
	rebinValueScale
} from './domain-registration';
import { BandScaleState } from '$lib/scales/BandScaleState.svelte';
import { FieldIdentity } from '$lib/query-engine/categorical-identity';
import { ColumnDataAccessor } from '$lib/data/DataAccessor';
import { RANK_COLUMN } from '$lib/transforms';

/**
 * How a band axis takes its order from a query result.
 *
 * The rank arrives as a column, one reader for topN's ranking and the sort's.
 * What is decided here and nowhere else: a y axis is read from the top, and a
 * result without a rank column is not an opinion about order.
 */
describe('registerDataDerivedDomains on a band axis', () => {
	const VALUES = ['A', 'B', 'C', 'D'];

	function scale(): BandScaleState {
		const s = new BandScaleState('cat');
		s.setIdentity(new FieldIdentity(VALUES));
		return s;
	}

	/** Rows as the pipeline delivers them: ids on the band channel, rank alongside. */
	function rows(axis: 'x' | 'y', ids: number[], ranks?: number[]) {
		const cols: Record<string, Float32Array> = { [axis]: Float32Array.from(ids) };
		if (ranks) cols[RANK_COLUMN] = Float32Array.from(ranks);
		return new ColumnDataAccessor(cols, ids.length);
	}

	function register(axis: 'x' | 'y', data: ColumnDataAccessor, band: BandScaleState) {
		registerDataDerivedDomains(
			data,
			new Set(),
			[],
			null,
			undefined,
			axis === 'x' ? 'band' : 'linear',
			axis === 'y' ? 'band' : 'linear',
			null,
			null,
			true,
			axis === 'x' ? band : null,
			axis === 'y' ? band : null,
			'mark-1',
			() => true,
			null
		);
	}

	it('orders an x axis by the rank column, rank 1 first', () => {
		const s = scale();
		// Rows come back in id order; the rank says C, A, D, B.
		register('x', rows('x', [0, 1, 2, 3], [2, 4, 1, 3]), s);
		expect(s.effectiveDomain).toEqual(['C', 'A', 'D', 'B']);
	});

	it('ranks a y axis as an x axis, rank 1 first: slot 0 is the top', () => {
		const s = scale();
		register('y', rows('y', [0, 1, 2, 3], [2, 4, 1, 3]), s);
		expect(s.effectiveDomain).toEqual(['C', 'A', 'D', 'B']);
	});

	it('leaves a NaN-ranked row off the axis', () => {
		const s = scale();
		register('x', rows('x', [0, 1, 2, 3], [1, NaN, 2, NaN]), s);
		expect(s.effectiveDomain).toEqual(['A', 'C']);
	});

	it('takes first appearance without a rank column, and withdraws a ranking it had', async () => {
		const s = scale();
		register('x', rows('x', [0, 1, 2, 3], [2, 4, 1, 3]), s);
		expect(s.effectiveDomain).toEqual(['C', 'A', 'D', 'B']);

		// The same mark, its sort removed: rows in id order, no rank.
		register('x', rows('x', [0, 1, 2, 3]), s);
		expect(s.effectiveDomain).toEqual(['A', 'B', 'C', 'D']);
	});

	it('does not reverse a y axis whose rows carry no rank', () => {
		const s = scale();
		register('y', rows('y', [3, 1, 0, 2]), s);
		expect(s.effectiveDomain).toEqual(['D', 'B', 'A', 'C']);
	});
});

describe("whether a later result registers a mark's continuous scales again", () => {
	const later = { first: false, path: true, windowed: false, rebin: false };

	it('the first result always does', () => {
		expect(registersContinuousAgain({ ...later, first: true })).toBe(true);
		expect(registersContinuousAgain({ ...later, first: true, windowed: true })).toBe(true);
	});

	it('a path handed a result for its series alone does not, window or none', () => {
		// A line with a topN, zoomed out until its result has no window: its
		// bins' edges registered again reset the zoom, and the view pulsed.
		expect(registersContinuousAgain(later)).toBe(false);
		expect(registersContinuousAgain({ ...later, windowed: true })).toBe(false);
	});

	it('a path does for a rebin with no window: the value axis changed unit', () => {
		expect(registersContinuousAgain({ ...later, rebin: true })).toBe(true);
	});

	it("a path over a window does not even for a rebin: following the bins is the ride's", () => {
		expect(registersContinuousAgain({ ...later, rebin: true, windowed: true })).toBe(false);
	});

	it('any other mark does not for a later result: a topN or sorted bar chart under a brush', () => {
		// Its value axis registered again from every result, and the bars
		// chased a moving scale; following the data is fitDomain's.
		const bars = { ...later, path: false };
		expect(registersContinuousAgain(bars)).toBe(false);
		expect(registersContinuousAgain({ ...bars, windowed: true })).toBe(false);
	});

	it('any other mark does for a rebin, window or none, as before', () => {
		const bars = { ...later, path: false };
		expect(registersContinuousAgain({ ...bars, rebin: true })).toBe(true);
		expect(registersContinuousAgain({ ...bars, rebin: true, windowed: true })).toBe(true);
	});
});

describe("whether a result registers a mark's positional scales", () => {
	it('a heatmap’s first result does, a later one (a rebin’s, for its colour) does not', () => {
		expect(registersPositional({ first: true, binnedBoth: true })).toBe(true);
		expect(registersPositional({ first: false, binnedBoth: true })).toBe(false);
	});

	it('a mark binned on one axis leaves it to registersContinuousAgain', () => {
		expect(registersPositional({ first: false, binnedBoth: false })).toBe(true);
	});
});

describe('rebinValueScale: the value axis a rebin result reaches', () => {
	const scale = { id: 'y' };
	it('the registered scale, fitted or not', () => {
		expect(rebinValueScale(scale, scale, false)).toBe(scale);
		expect(rebinValueScale(scale, scale, true)).toBe(scale);
	});

	it('a fitted path over a window: registers no extent, but its fit reaches the scale', () => {
		const registered = registersContinuousAgain({
			first: false,
			path: true,
			windowed: true,
			rebin: true
		})
			? scale
			: null;
		expect(registered).toBeNull();
		expect(rebinValueScale(registered, scale, true)).toBe(scale);
	});

	it('an unfitted path over a window (fitDomain false): left as it is, not narrowed', () => {
		expect(rebinValueScale(null, scale, false)).toBeNull();
	});
});
