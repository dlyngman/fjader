import { subBandShare } from '$lib/gpu/sub-band';
import { describe, it, expect } from 'vitest';
import { TRANSITION_TOTAL_MAX } from '$lib/gpu/PathTransitionShader';
import { gridExtents, maxSeriesRun, pathStoreScales, runPoints, runSeriesIds } from './path-store';
import type { ChartContext } from '$lib/types';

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

describe('runs, as a driver says them', () => {
	it('lists the ids a series scale gives, the NULL series first, and keeps the list', () => {
		const ids = runSeriesIds();
		expect(ids(3)).toEqual([-1, 0, 1, 2]);
		// The same array while the count is: a store comparing two results' ids
		// compares one array with itself.
		expect(ids(3)).toBe(ids(3));
		expect(ids(2)).toEqual([-1, 0, 1]);
	});

	it('finds the longest series: the longest stretch of one id', () => {
		const series = Float32Array.of(0, 0, 0, 1, 1, 1, 1, 1, 2, 2);
		expect(maxSeriesRun(series, series.length)).toBe(5);
		expect(maxSeriesRun(Float32Array.of(4, 4, 4), 3)).toBe(3);
		expect(maxSeriesRun(new Float32Array(0), 0)).toBe(0);
		// The NULL series is a series.
		expect(maxSeriesRun(Float32Array.of(-1, -1, 0), 3)).toBe(2);
	});

	it('reads only the rows it is told there are', () => {
		const series = Float32Array.of(0, 0, 1, 1, 1, 1);
		expect(maxSeriesRun(series, 3)).toBe(2);
	});

	it('does not read a result that cannot fit a transition whatever its series are', () => {
		const count = TRANSITION_TOTAL_MAX / 2 + 1;
		// Nothing is read: an index into this would be undefined, and the answer NaN-free.
		let reads = 0;
		const series = new Proxy([] as number[], {
			get: (target, key) => {
				if (typeof key === 'string' && /^\d+$/.test(key)) reads++;
				return Reflect.get(target, key);
			}
		});
		expect(maxSeriesRun(series, count)).toBe(count);
		expect(reads).toBe(0);
	});

	describe('the bound a store asks for', () => {
		const series = Float32Array.of(0, 0, 0, 1, 1);

		it('is the longest series of aggregated rows, read once and when asked', () => {
			let reads = 0;
			const counted = new Proxy(series, {
				get: (target, key) => {
					if (typeof key === 'string' && /^\d+$/.test(key)) reads++;
					const value = Reflect.get(target, key);
					return typeof value === 'function' ? value.bind(target) : value;
				}
			});
			const points = runPoints(counted, 5, true);
			// A result at rest, or one that snaps, is never asked.
			expect(reads).toBe(0);
			expect(points()).toBe(3);
			const after = reads;
			expect(points()).toBe(3);
			expect(reads).toBe(after);
		});

		it('is the row count for the data’s own rows: they are not walked', () => {
			let reads = 0;
			const counted = new Proxy(series, {
				get: (target, key) => {
					if (typeof key === 'string' && /^\d+$/.test(key)) reads++;
					return Reflect.get(target, key);
				}
			});
			expect(runPoints(counted, 5, false)()).toBe(5);
			expect(reads).toBe(0);
		});

		it('is the row count with no series column: one series has them all', () => {
			expect(runPoints(null, 7, true)()).toBe(7);
		});
	});
});

describe('faceted runs, as a driver says them', () => {
	// Facet first, then series: facet 0 ends with series 1 and facet 1 starts
	// with it. One series of five rows in facet 1.
	const facet = Float32Array.of(0, 0, 0, 0, 1, 1, 1, 1, 1);
	const series = Float32Array.of(0, 0, 1, 1, 1, 1, 1, 1, 1);

	it('a series that ends one facet and starts the next is two runs', () => {
		expect(maxSeriesRun(series, series.length)).toBe(7);
		expect(maxSeriesRun(series, series.length, facet)).toBe(5);
	});

	it('without series, the longest facet: not every row, which would overflow the budget', () => {
		expect(maxSeriesRun(null, facet.length, facet)).toBe(5);
		expect(runPoints(null, facet.length, true, facet)()).toBe(5);
	});

	it('the data’s own rows are not read: the count bounds them', () => {
		expect(runPoints(series, series.length, false, facet)()).toBe(series.length);
	});
});

describe('pathStoreScales', () => {
	it('counts each axis’s domain from the origin its positions are counted from', () => {
		const time = {
			scaleType: 'time',
			gpuState: { domainMin: 5, domainMax: 65, domainScale: 1 / 60, p4: 0 },
			gpuOriginNow: 1000
		};
		const value = {
			scaleType: 'linear',
			gpuState: { domainMin: 0, domainMax: 10, domainScale: 0.1, p4: 0 }
		};
		const chart = {
			xScaleState: time,
			yScaleState: value,
			innerWidth: 600,
			innerHeight: 400
		} as unknown as ChartContext;
		const scales = pathStoreScales(chart, true).scales(990, 0)!;
		expect(scales.dim.p).toEqual([15, 75, 1 / 60, 0]);
		expect(scales.value.p).toEqual([0, 10, 0.1, 0]);
	});

	describe('of a path spread across bands (a violin)', () => {
		const mass = {
			scaleType: 'linear',
			gpuState: { domainMin: 2000, domainMax: 6000, domainScale: 1 / 4000, p4: 0 }
		};
		// A band axis has no scale a path can be resampled under.
		const band = { scaleType: 'band', bandwidth: (size: number) => size / 4 };
		const own = {
			scaleType: 'linear',
			gpuState: { domainMin: 0, domainMax: 0.5, domainScale: 2, p4: 0 },
			tween: { segment: 3, f: 0.25 }
		};
		const chart = {
			xScaleState: band,
			yScaleState: mass,
			innerWidth: 600,
			innerHeight: 400
		} as unknown as ChartContext;

		it('measures its values on its own scale, over half a band', () => {
			const store = pathStoreScales(chart, false, () => own as never);
			const { dim, value, tween } = store.scales(0, 0)!;
			expect(dim).toMatchObject({ kind: 'linear', px0: 400, pxLen: -400 });
			expect(value).toEqual({ kind: 'linear', p: [0, 0.5, 2, 0], px0: 0, pxLen: 75 });
			expect(tween).toEqual({ segment: 3, f: 0.25 });
			expect(store.valueScale()).toBe(own);
		});

		it('over half its group’s part, where the band is split by one', () => {
			const share = subBandShare(2);
			const own2 = pathStoreScales(
				chart,
				false,
				() => own as never,
				() => share
			);
			const { value } = own2.scales(0, 0)!;
			expect(value.pxLen).toBeCloseTo(75 * share, 6);
			expect(share).toBeCloseTo(0.95 / 1.95, 6);
			expect(subBandShare(0)).toBe(1);
		});

		it('either way round', () => {
			const turned = { ...chart, xScaleState: mass, yScaleState: band } as ChartContext;
			const { dim, value } = pathStoreScales(turned, true, () => own as never).scales(0, 0)!;
			expect(dim).toMatchObject({ px0: 0, pxLen: 600 });
			expect(value).toMatchObject({ px0: 0, pxLen: 50 });
		});

		it('does not travel before it has a scale, nor without saying it is one', () => {
			expect(pathStoreScales(chart, false, () => null).scales(0, 0)).toBeNull();
			expect(pathStoreScales(chart, false).scales(0, 0)).toBeNull();
		});
	});
});
