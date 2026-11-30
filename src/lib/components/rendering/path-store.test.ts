import { describe, it, expect } from 'vitest';
import { gridExtents } from './path-store';

/** A padded grid's values, row `(f · B + b) · S + s`, from `value(f, b, s)`. */
function grid(
	facets: number,
	bins: number,
	series: number,
	value: (f: number, b: number, s: number) => number
): Float32Array {
	const out = new Float32Array(facets * bins * series);
	for (let f = 0; f < facets; f++) {
		for (let b = 0; b < bins; b++) {
			for (let s = 0; s < series; s++) out[(f * bins + b) * series + s] = value(f, b, s);
		}
	}
	return out;
}

describe('where the series of a padded grid have values', () => {
	it('says none for a series padded as a gap in every bin', () => {
		const values = grid(1, 4, 3, (_f, _b, s) => (s === 1 ? NaN : 5));
		expect([...gridExtents(values, { facets: 1, bins: 4, series: 3 })]).toEqual([1, 4, 0, 0, 1, 4]);
	});

	it('takes a series at zero as there: a filter emptied it, and its band has no thickness', () => {
		const values = grid(1, 4, 2, (_f, _b, s) => (s === 0 ? 0 : 3));
		expect([...gridExtents(values, { facets: 1, bins: 4, series: 2 })]).toEqual([1, 4, 1, 4]);
	});

	it('gives the first and last bin with a value: a share of an empty total is a gap at an end', () => {
		// Series 0 has values in bins 2 to 4 of six, series 1 in every one.
		const values = grid(1, 6, 2, (_f, b, s) => (s === 0 && (b < 2 || b > 4) ? NaN : 2));
		expect([...gridExtents(values, { facets: 1, bins: 6, series: 2 })]).toEqual([3, 5, 1, 6]);
	});

	it('does not see a gap inside a series', () => {
		const values = grid(1, 5, 1, (_f, b) => (b === 2 ? NaN : 1));
		expect([...gridExtents(values, { facets: 1, bins: 5, series: 1 })]).toEqual([1, 5]);
	});

	it('answers per facet: a series can be in one cell and not in the next', () => {
		const values = grid(2, 3, 2, (f, _b, s) => (f === 1 && s === 0 ? NaN : 1));
		expect([...gridExtents(values, { facets: 2, bins: 3, series: 2 })]).toEqual([
			1, 3, 1, 3, 0, 0, 1, 3
		]);
	});
});
