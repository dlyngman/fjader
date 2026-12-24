import { describe, expect, it, vi } from 'vitest';
import { combinesSeries, kde, KDE_SQUARES, silverman, smoothLane, shiftLane } from './kde';
import { normalize, stackY, topN, withDenseCategories } from './index';
import { parseTransforms } from '$lib/spec/TransformParser';
import { ColumnDataAccessor } from '$lib/data/DataAccessor';
import type { MarkConfig } from '$lib/types';

/** The Gaussian of `sigma` bins sampled at whole bins, normalized, applied with zeros past the ends. */
function exact(x: Float64Array, sigma: number): Float64Array {
	const n = x.length;
	const reach = Math.ceil(8 * sigma) + 1;
	let total = 0;
	for (let d = -reach; d <= reach; d++) total += Math.exp(-(d * d) / (2 * sigma * sigma));
	const y = new Float64Array(n);
	for (let i = 0; i < n; i++) {
		let s = 0;
		for (let d = -reach; d <= reach; d++) {
			const j = i + d;
			if (j >= 0 && j < n) s += x[j] * Math.exp(-(d * d) / (2 * sigma * sigma));
		}
		y[i] = s / total;
	}
	return y;
}

const sum = (a: ArrayLike<number>) => Array.from(a).reduce((s, v) => s + v, 0);

describe('withDenseCategories: dense() before the JS transforms', () => {
	const kinds = (transforms: ReturnType<typeof withDenseCategories>) =>
		transforms.map((t) => `${t.type}:${t.stage}`);

	it('pads ahead of the first JS transform, after the SQL ones', () => {
		expect(kinds(withDenseCategories([topN(3), kde(), stackY({ engine: 'js' })]))).toEqual([
			'topN:sql',
			'dense:sql',
			'kde:js',
			'stack:js'
		]);
		expect(kinds(withDenseCategories([normalize({ engine: 'js' })]))).toEqual([
			'dense:sql',
			'normalize:js'
		]);
	});

	it('still pads ahead of a SQL stack, and at the end without JS', () => {
		expect(kinds(withDenseCategories([stackY()]))).toEqual(['dense:sql', 'stack:sql']);
		expect(kinds(withDenseCategories([topN(2)]))).toEqual(['topN:sql', 'dense:sql']);
	});
});

describe('smoothLane: Deriche’s recursive Gaussian', () => {
	it('is the sampled Gaussian within 0.05 % of its peak, from 0.05 bins to 100', () => {
		for (const sigma of [0.05, 0.2, 0.5, 1, 1.5, 2, 3, 7, 20, 100]) {
			const n = Math.max(41, Math.ceil(16 * sigma) + 1);
			const lane = new Float64Array(n);
			lane[n >> 1] = 1;
			const want = exact(lane, sigma);
			smoothLane(lane, n, sigma, 'zero');
			const peak = Math.max(...want);
			let error = 0;
			for (let i = 0; i < n; i++) error = Math.max(error, Math.abs(lane[i] - want[i]));
			expect(error / peak).toBeLessThan(5e-4);
		}
	});

	it('is continuous in sigma, and flattens as it grows: no step anywhere', () => {
		const n = 101;
		let lastPeak = Infinity;
		for (let sigma = 0.3; sigma < 30; sigma *= 1.05) {
			const at = (s: number) => {
				const lane = new Float64Array(n);
				lane[50] = 1;
				smoothLane(lane, n, s);
				return lane[50];
			};
			const peak = at(sigma);
			expect(peak).toBeLessThan(lastPeak);
			expect(Math.abs(at(sigma * (1 + 1e-6)) - peak) / peak).toBeLessThan(1e-5);
			lastPeak = peak;
		}
	});

	it('reflect: a flat lane stays flat, and mass is kept whatever sigma', () => {
		const n = 40;
		for (const sigma of [0.5, 3, n / 2, n, 4 * n]) {
			const flat = new Float64Array(n).fill(7);
			smoothLane(flat, n, sigma, 'reflect');
			for (let i = 0; i < n; i++) expect(flat[i]).toBeCloseTo(7, 10);
			const edge = new Float64Array(n);
			edge[0] = 100;
			edge[n - 1] = 50;
			smoothLane(edge, n, sigma, 'reflect');
			expect(sum(edge)).toBeCloseTo(150, 9);
		}
	});

	it('reflect mirrors about the bin edge: an impulse in bin 0 is its kernel folded back', () => {
		const n = 30;
		const lane = new Float64Array(n);
		lane[0] = 1;
		smoothLane(lane, n, 2, 'reflect');
		// Bin −1 is bin 0's mirror, bin −2 bin 1's: folded, bin 0 holds g(0) + g(1).
		const wide = new Float64Array(2 * n);
		wide[n] = 1;
		const g = exact(wide, 2);
		expect(lane[0]).toBeCloseTo(g[n] + g[n - 1], 3);
		expect(lane[1]).toBeCloseTo(g[n + 1] + g[n - 2], 3);
	});

	it('a sigma of 0.001 bins is the identity, with no NaN (|r| underflows)', () => {
		for (const boundary of ['reflect', 'zero'] as const) {
			const lane = Float64Array.from([3, 0, 7, 1, 0, 2]);
			smoothLane(lane, 6, 0.001, boundary);
			expect(Array.from(lane)).toEqual([3, 0, 7, 1, 0, 2].map((v) => expect.closeTo(v, 9)));
		}
	});

	it('zero: loses what falls past an end', () => {
		const lane = new Float64Array(50);
		lane[0] = 100;
		smoothLane(lane, 50, 4, 'zero');
		expect(sum(lane)).toBeGreaterThan(45);
		expect(sum(lane)).toBeLessThan(65);
	});

	it('caps a huge bandwidth at sixteen lanes: the same as the cap, and finite', () => {
		const a = new Float64Array(100);
		a[50] = 100;
		smoothLane(a, 100, 1e9);
		const b = new Float64Array(100);
		b[50] = 100;
		smoothLane(b, 100, 1600);
		for (let i = 0; i < 100; i++) {
			expect(Number.isFinite(a[i])).toBe(true);
			expect(a[i]).toBeCloseTo(b[i], 12);
		}
	});
});

describe('shiftLane: linear binning', () => {
	it('moves each bin’s spills to its neighbours: W = v − L − R + R[b−1] + L[b+1]', () => {
		const lane = Float64Array.from([10, 20, 30]);
		const left = Float64Array.from([1, 2, 3]);
		const right = Float64Array.from([4, 5, 6]);
		shiftLane(lane, left, right, 3, 'zero');
		expect(Array.from(lane)).toEqual([10 - 1 - 4 + 2, 20 - 2 - 5 + 4 + 3, 30 - 3 - 6 + 5]);
	});

	it('reflect keeps what would pass an end at that end; zero drops it', () => {
		const make = () => [
			Float64Array.from([10, 20, 30]),
			Float64Array.from([1, 2, 3]),
			Float64Array.from([4, 5, 6])
		];
		const [a, la, ra] = make();
		shiftLane(a, la, ra, 3, 'reflect');
		expect(sum(a)).toBeCloseTo(60, 12);
		const [b, lb, rb] = make();
		shiftLane(b, lb, rb, 3, 'zero');
		expect(sum(b)).toBeCloseTo(60 - 1 - 6, 12);
	});
});

describe('silverman', () => {
	it('gives 0.9 · sd · n^(-1/5) for a symmetric bell, in data units', () => {
		const n = 120;
		const counts = new Float64Array(n);
		for (let b = 0; b < n; b++)
			counts[b] = Math.round(1000 * Math.exp(-((b + 0.5 - 60) ** 2) / 200));
		const total = sum(counts);
		expect(silverman(counts, n, 0, 1)).toBeCloseTo(0.9 * 10 * Math.pow(total, -0.2), 1);
	});

	it('falls back to a bin’s width with nothing to go on', () => {
		expect(silverman(new Float64Array(10), 10, 0, 2)).toBe(2);
	});

	it('takes how many rows there are where the weights do not say', () => {
		const counts = Float64Array.from({ length: 40 }, (_, b) =>
			Math.round(100 * Math.exp(-((b - 20) ** 2) / 30))
		);
		const rows = sum(counts);
		const h = silverman(counts, 40, 0, 1);
		for (const unit of [1e-6, 0.001, 200, 1e6]) {
			expect(
				silverman(
					counts.map((c) => c * unit),
					40,
					0,
					1,
					rows
				)
			).toBeCloseTo(h, 9);
		}
	});

	it('is a bin’s width for weights that add up to nothing or less, or to one row', () => {
		// 400 / 5 rows by the squares, and a negative total: no spread to take a root of.
		const negative = Float64Array.of(-5, 1, -20, 1, -5);
		expect(silverman(negative, 5, 0, 2, 80)).toBe(2);
		expect(silverman(Float64Array.of(3, 9, 3), 3, 0, 2, 1)).toBe(2);
		// A positive total of mixed signs is a number too, whatever its spread.
		expect(silverman(Float64Array.of(-9, 1, 20, 1, -9), 5, 0, 2, 80)).toBeGreaterThan(0);
	});
});

/** One or two series over `bins` bins of `width` from 0, row b·S + s, counts from `count(x)` per bin. */
function grid(
	bins: number,
	width: number,
	counts: ((lo: number, hi: number) => number)[],
	extra: Record<string, (b: number, s: number) => number> = {}
) {
	const S = counts.length;
	const x = new Float32Array(bins * S);
	const y = new Float32Array(bins * S);
	const more = Object.fromEntries(Object.keys(extra).map((k) => [k, new Float32Array(bins * S)]));
	for (let b = 0; b < bins; b++) {
		for (let s = 0; s < S; s++) {
			x[b * S + s] = b * width;
			y[b * S + s] = counts[s](b * width, (b + 1) * width);
			for (const k in extra) more[k][b * S + s] = extra[k](b, s);
		}
	}
	const data = new ColumnDataAccessor({ x, y, ...more }, bins * S);
	const config = {
		valueAxis: 'y',
		rowLayout: { kind: 'grid', facets: 1, bins, series: S }
	} as unknown as MarkConfig;
	return { data, config, S };
}

/** Rows of a normal distribution (mean, sd, n) falling in [lo, hi). */
const normal = (mean: number, sd: number, n: number) => (lo: number, hi: number) => {
	const cdf = (v: number) => 0.5 * (1 + erf((v - mean) / (sd * Math.SQRT2)));
	return n * (cdf(hi) - cdf(lo));
};
function erf(v: number): number {
	// Abramowitz and Stegun 7.1.26: enough for test counts.
	const t = 1 / (1 + 0.3275911 * Math.abs(v));
	const y =
		1 -
		((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) *
			t *
			Math.exp(-v * v);
	return v >= 0 ? y : -y;
}

/** A column's lane s, as numbers. */
const laneOf = (column: unknown, S: number, s: number, bins: number) =>
	Array.from({ length: bins }, (_, b) => (column as Float32Array)[b * S + s]);

describe('kde(): what it writes', () => {
	it('density: area 1, and the same at B and 2B bins', () => {
		const coarse = grid(50, 2, [normal(50, 12, 10000)]);
		const fine = grid(100, 1, [normal(50, 12, 10000)]);
		const a = laneOf(
			kde({ bandwidth: 4 }).apply(coarse.data, coarse.config).getColumn('y'),
			1,
			0,
			50
		);
		const b = laneOf(kde({ bandwidth: 4 }).apply(fine.data, fine.config).getColumn('y'), 1, 0, 100);
		expect(sum(a) * 2).toBeCloseTo(1, 6);
		expect(sum(b) * 1).toBeCloseTo(1, 6);
		// Coarse bin k spans fine bins 2k and 2k + 1.
		const peak = Math.max(...a);
		for (let k = 0; k < 50; k++)
			expect(Math.abs(a[k] - (b[2 * k] + b[2 * k + 1]) / 2) / peak).toBeLessThan(0.02);
	});

	it('rate: per unit of the axis, the same at B and 2B bins, the total kept times the width', () => {
		const coarse = grid(50, 2, [normal(50, 12, 10000)]);
		const fine = grid(100, 1, [normal(50, 12, 10000)]);
		const rate = kde({ bandwidth: 4, stat: 'rate' });
		const a = laneOf(rate.apply(coarse.data, coarse.config).getColumn('y'), 1, 0, 50);
		const b = laneOf(rate.apply(fine.data, fine.config).getColumn('y'), 1, 0, 100);
		expect(sum(a) * 2).toBeCloseTo(sum(laneOf(coarse.data.getColumn('y'), 1, 0, 50)), 2);
		const peak = Math.max(...a);
		for (let k = 0; k < 50; k++)
			expect(Math.abs(a[k] - (b[2 * k] + b[2 * k + 1]) / 2) / peak).toBeLessThan(0.02);
	});

	it('count: each series keeps its total', () => {
		const { data, config } = grid(60, 1, [normal(30, 5, 400), normal(20, 3, 100)]);
		const y = kde({ stat: 'count' }).apply(data, config).getColumn('y');
		expect(sum(laneOf(y, 2, 0, 60))).toBeCloseTo(sum(laneOf(data.getColumn('y'), 2, 0, 60)), 3);
		expect(sum(laneOf(y, 2, 1, 60))).toBeCloseTo(sum(laneOf(data.getColumn('y'), 2, 1, 60)), 3);
	});

	it('density, common: the series add up to area 1, each its share; per series: each area 1', () => {
		const { data, config } = grid(60, 1, [normal(30, 5, 300), normal(25, 4, 100)]);
		const shared = kde({ common: true }).apply(data, config).getColumn('y');
		const own = kde({ common: false }).apply(data, config).getColumn('y');
		const a = sum(laneOf(shared, 2, 0, 60));
		const b = sum(laneOf(shared, 2, 1, 60));
		expect(a + b).toBeCloseTo(1, 4);
		expect(a / b).toBeCloseTo(3, 2);
		expect(sum(laneOf(own, 2, 0, 60))).toBeCloseTo(1, 4);
		expect(sum(laneOf(own, 2, 1, 60))).toBeCloseTo(1, 4);
	});

	it('density, common left out: each its own overlaid, one total where the series are combined', () => {
		const { data, config } = grid(60, 1, [normal(30, 5, 300), normal(25, 4, 100)]);
		const areas = (c: MarkConfig, t = kde()) => {
			const y = t.apply(data, c).getColumn('y');
			return [0, 1].map((s) => sum(laneOf(y, 2, s, 60)));
		};
		const combined = { ...config, seriesCombined: true };
		expect(areas(config)[0]).toBeCloseTo(1, 4);
		expect(areas(config)[1]).toBeCloseTo(1, 4);
		expect(areas(combined)[0]).toBeCloseTo(0.75, 3);
		expect(areas(combined)[1]).toBeCloseTo(0.25, 3);
		// Authored, it wins either way.
		expect(areas(combined, kde({ common: false }))[1]).toBeCloseTo(1, 4);
		expect(areas(config, kde({ common: true }))[1]).toBeCloseTo(0.25, 3);
		expect(combinesSeries([kde(), stackY()])).toBe(true);
		expect(combinesSeries([kde(), normalize()])).toBe(true);
		expect(combinesSeries([topN(3), kde()])).toBe(false);
	});

	it('reads a common getter on each result, as the bandwidth’s', () => {
		const { data, config } = grid(60, 1, [normal(30, 5, 300), normal(25, 4, 100)]);
		let common = true;
		const t = kde({ common: () => common });
		const shared = sum(laneOf(t.apply(data, config).getColumn('y'), 2, 1, 60));
		common = false;
		const own = sum(laneOf(t.apply(data, config).getColumn('y'), 2, 1, 60));
		expect(shared).toBeCloseTo(0.25, 3);
		expect(own).toBeCloseTo(1, 3);
		expect(t.spec).toEqual({ transform: 'kde' });
	});

	it('density, common: per facet, each facet’s series add up to 1', () => {
		const bins = 30;
		const x = new Float32Array(bins * 2);
		const y = new Float32Array(bins * 2);
		for (let f = 0; f < 2; f++) {
			for (let b = 0; b < bins; b++) {
				x[f * bins + b] = b;
				y[f * bins + b] = f === 0 ? (b === 10 ? 1000 : 0) : b === 20 ? 10 : 0;
			}
		}
		const data = new ColumnDataAccessor({ x, y }, bins * 2);
		const config = {
			valueAxis: 'y',
			rowLayout: { kind: 'grid', facets: 2, bins, series: 1 }
		} as unknown as MarkConfig;
		const out = kde({ bandwidth: 2 }).apply(data, config).getColumn('y') as Float32Array;
		expect(sum(out.subarray(0, bins))).toBeCloseTo(1, 4);
		expect(sum(out.subarray(bins))).toBeCloseTo(1, 4);
	});

	it('a series a filter emptied is zeros, and says nothing', () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const { data, config } = grid(30, 1, [normal(15, 3, 100), () => 0]);
		const y = kde({ common: false }).apply(data, config).getColumn('y');
		expect(laneOf(y, 2, 1, 30).every((v) => v === 0)).toBe(true);
		expect(warn).not.toHaveBeenCalled();
		warn.mockRestore();
	});

	it('a density with one series below zero is left as it is, though the total is positive', () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const { data, config } = grid(30, 1, [
			(lo) => (lo === 10 ? 100 : 0),
			(lo) => (lo === 12 ? -50 : 0)
		]);
		expect(kde().apply(data, config)).toBe(data);
		expect(warn).toHaveBeenCalledTimes(1);
		warn.mockRestore();
	});

	it('a density of values adding up below zero is left as it is, said once', () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const { data, config } = grid(30, 1, [(lo) => (lo === 10 ? -50 : 0)]);
		const t = kde();
		expect(t.apply(data, config)).toBe(data);
		t.apply(data, config);
		expect(warn).toHaveBeenCalledTimes(1);
		warn.mockRestore();
	});

	it('smooths an area’s drawn top (y2) and baseline (y1) with its y, one kernel and divisor a lane', () => {
		const { data, config } = grid(30, 1, [(lo) => (lo === 15 ? 90 : 0)], {
			y1: (b) => (b === 15 ? 30 : 0),
			y2: (b) => (b === 15 ? 90 : 0)
		});
		const out = kde({ bandwidth: 2 }).apply(data, config);
		const y = out.getColumn('y') as Float32Array;
		const y1 = out.getColumn('y1') as Float32Array;
		const y2 = out.getColumn('y2') as Float32Array;
		for (let b = 0; b < 30; b++) {
			expect(y2[b]).toBeCloseTo(y[b], 6);
			expect(y1[b]).toBeCloseTo(y[b] / 3, 6);
		}
	});

	it('by default Silverman’s bandwidth, in data units: the same density at B and 2B bins', () => {
		const coarse = grid(50, 2, [normal(50, 12, 10000)]);
		const fine = grid(100, 1, [normal(50, 12, 10000)]);
		const a = laneOf(kde().apply(coarse.data, coarse.config).getColumn('y'), 1, 0, 50);
		const b = laneOf(kde().apply(fine.data, fine.config).getColumn('y'), 1, 0, 100);
		const peak = Math.max(...a);
		for (let k = 0; k < 50; k++) {
			expect(Math.abs(a[k] - (b[2 * k] + b[2 * k + 1]) / 2) / peak).toBeLessThan(0.02);
		}
		// Not floored: a narrow pile of many rows keeps Silverman's narrow kernel.
		const pile = grid(40, 5, [(lo) => (lo === 95 || lo === 100 ? 50000 : 0)]);
		const lane = Float64Array.from(laneOf(pile.data.getColumn('y'), 1, 0, 40));
		const h = silverman(lane, 40, 0, 5);
		expect(h).toBeLessThan(5);
		const auto = kde().apply(pile.data, pile.config).getColumn('y') as Float32Array;
		const given = kde({ bandwidth: h })
			.apply(pile.data, pile.config)
			.getColumn('y') as Float32Array;
		for (let k = 0; k < 40; k++) expect(auto[k]).toBeCloseTo(given[k], 6);
	});

	it('never goes below zero where no value does: an empty bin beside a sharp peak', () => {
		// Deriche's fit dips about 5e-5 of a peak below zero, 2.5 to 3 sigma off it.
		const { data, config } = grid(80, 1, [(lo) => (lo === 40 ? 1000 : lo === 41 ? 400 : 0)]);
		for (const stat of ['density', 'rate', 'count'] as const) {
			for (const bandwidth of [0.8, 1.5, 3]) {
				const y = laneOf(kde({ stat, bandwidth }).apply(data, config).getColumn('y'), 1, 0, 80);
				expect(Math.min(...y)).toBe(0);
			}
		}
	});

	it('clamping keeps the lane’s sum: a density’s area stays 1', () => {
		const { data, config } = grid(80, 1, [(lo) => (lo === 40 ? 1000 : lo === 41 ? 400 : 0)]);
		const y = laneOf(kde({ bandwidth: 1.5 }).apply(data, config).getColumn('y'), 1, 0, 80);
		expect(sum(y)).toBeCloseTo(1, 6);
	});

	it('keeps a signed series signed: a rate of a sum below zero is not clamped', () => {
		const { data, config } = grid(40, 1, [(lo) => (lo === 20 ? -100 : lo === 25 ? 50 : 0)]);
		const y = laneOf(
			kde({ stat: 'rate', bandwidth: 2 }).apply(data, config).getColumn('y'),
			1,
			0,
			40
		);
		expect(Math.min(...y)).toBeLessThan(-1);
	});

	it('leaves a series with no value (a gap) as it is', () => {
		const { data, config } = grid(20, 1, [normal(10, 2, 100), () => NaN]);
		const y = kde().apply(data, config).getColumn('y');
		expect(laneOf(y, 2, 1, 20).every((v) => Number.isNaN(v))).toBe(true);
	});

	it('reads a bandwidth getter on each result', () => {
		const { data, config } = grid(60, 1, [normal(30, 2, 1000)]);
		let h = 2;
		const t = kde({ bandwidth: () => h, stat: 'count' });
		const narrow = (t.apply(data, config).getColumn('y') as Float32Array)[30];
		h = 10;
		const wide = (t.apply(data, config).getColumn('y') as Float32Array)[30];
		expect(wide).toBeLessThan(narrow);
	});

	it('leaves rows that are not a padded grid as they are, and says so once', () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const { data } = grid(20, 1, [normal(10, 2, 100)]);
		const t = kde();
		const runs = { valueAxis: 'y', rowLayout: { kind: 'runs' } } as unknown as MarkConfig;
		expect(t.apply(data, runs)).toBe(data);
		t.apply(data, runs);
		expect(warn).toHaveBeenCalledTimes(1);
		warn.mockRestore();
	});

	it('adjust multiplies the bandwidth, given or Silverman’s; a getParam override wins', () => {
		const { data, config } = grid(60, 1, [normal(30, 5, 1000)]);
		const at = (t: ReturnType<typeof kde>, cfg = config) =>
			(t.apply(data, cfg).getColumn('y') as Float32Array)[30];
		expect(at(kde({ bandwidth: 2, adjust: 2 }))).toBeCloseTo(at(kde({ bandwidth: 4 })), 6);
		const overridden = {
			...config,
			getParam: <T>(id: string, base: T) => (id === 'kde.adjust' ? (3 as T) : base)
		} as unknown as MarkConfig;
		expect(at(kde({ bandwidth: 2 }), overridden)).toBeCloseTo(at(kde({ bandwidth: 6 })), 6);
	});

	it('writes its spec with what it was given, and the Spec reads it back', () => {
		expect(kde().spec).toEqual({ transform: 'kde' });
		const spec = {
			transform: 'kde',
			bandwidth: 3,
			stat: 'rate',
			common: false,
			boundary: 'zero'
		} as const;
		expect(kde({ bandwidth: 3, stat: 'rate', common: false, boundary: 'zero' }).spec).toEqual(spec);
		expect(parseTransforms([spec])[0].spec).toEqual(spec);
	});
});

describe('a weighted kde()', () => {
	const bell = normal(50, 12, 400);
	/** A sum of weights over the bell's rows, `w(row)` each, and their squares. */
	const weighted = (w: (row: number) => number, squares = true) => {
		const sums: number[] = [];
		const squared: number[] = [];
		let row = 0;
		for (let b = 0; b < 50; b++) {
			let total = 0;
			let square = 0;
			for (let i = 0; i < Math.round(bell(b * 2, b * 2 + 2)); i++, row++) {
				total += w(row);
				square += w(row) ** 2;
			}
			sums.push(total);
			squared.push(square);
		}
		const { data, config } = grid(
			50,
			2,
			[(lo) => sums[lo / 2]],
			squares ? { [KDE_SQUARES]: (b) => squared[b] } : {}
		);
		return kde().apply(data, config).getColumn('y') as Float32Array;
	};
	const furthest = (a: Float32Array, b: Float32Array) =>
		Math.max(...a.map((v, i) => Math.abs(v - b[i]))) / Math.max(...a);

	it('of equal weights is the count’s curve, in any unit', () => {
		const count = weighted(() => 1, false);
		for (const unit of [0.001, 1, 200, 1e6]) {
			expect(
				furthest(
					count,
					weighted(() => unit)
				)
			).toBeLessThan(1e-5);
		}
		// Without the squares the unit is taken for rows.
		expect(
			furthest(
				count,
				weighted(() => 200, false)
			)
		).toBeGreaterThan(0.01);
	});

	it('of unequal weights does not follow their unit either', () => {
		const w = (row: number) => 1 + (row % 10) ** 2;
		expect(
			furthest(
				weighted(w),
				weighted((row) => 1000 * w(row))
			)
		).toBeLessThan(1e-5);
	});

	it('of a few heavy rows is drawn as of about that many', () => {
		// Four rows of 1000 among 400 of 1: n is about 4.8, not 4396.
		const heavy = weighted((row) => (row % 100 === 50 ? 1000 : 1));
		expect(heavy.every(Number.isFinite)).toBe(true);
		const taken = weighted((row) => (row % 100 === 50 ? 1000 : 1), false);
		expect(Math.max(...heavy)).toBeLessThan(0.6 * Math.max(...taken));
	});
});
