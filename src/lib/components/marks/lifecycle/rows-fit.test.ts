import { describe, it, expect } from 'vitest';
import { rowsFit, withBaseline } from './fit-domain';

describe('a band-driven fit from the rows a mark holds (rowsFit)', () => {
	it('is the extent over every fitted channel, a stack’s base and top', () => {
		const y0 = new Float64Array([0, 4, 0]);
		const y1 = new Float64Array([4, 9, 2]);
		expect(rowsFit([y0, y1], null, 3)).toEqual([0, 9]);
	});

	it('leaves out rows a topN padded with no rank', () => {
		// The top two, then two categories past the cutoff, padded at zero.
		const y = new Float64Array([12, 7, 0, 0]);
		const rank = new Float64Array([1, 2, NaN, NaN]);
		expect(rowsFit([y], rank, 4)).toEqual([7, 12]);
		// With the bars' zero baseline, the fit reaches 0 all the same.
		expect(withBaseline(rowsFit([y], rank, 4)!, true)).toEqual([0, 12]);
	});

	it('keeps a mean that is not anchored at zero to its real rows', () => {
		const mean = new Float64Array([-3, 14, 0]);
		const rank = new Float64Array([2, 1, NaN]);
		expect(rowsFit([mean], rank, 3)).toEqual([-3, 14]);
	});

	it('answers one value as a range of one, and nothing as null', () => {
		expect(rowsFit([new Float64Array([5, 5])], null, 2)).toEqual([5, 5]);
		expect(rowsFit([new Float64Array([NaN])], null, 1)).toBeNull();
		expect(rowsFit([new Float64Array([3])], new Float64Array([NaN]), 1)).toBeNull();
	});
});
