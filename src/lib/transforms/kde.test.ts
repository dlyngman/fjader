import { describe, expect, it, vi } from 'vitest';
import { boxWidths, kde, MIN_DEFAULT_BINS, silverman, smoothLane } from './kde';
import { normalize, stackY, topN, withDenseCategories } from './index';
import { ColumnDataAccessor } from '$lib/data/DataAccessor';
import type { MarkConfig } from '$lib/types';

/** The variance three boxes of these widths add up to: each (w² − 1) / 12. */
const variance = (widths: number[]) => widths.reduce((sum, w) => sum + (w * w - 1) / 12, 0);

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

describe('boxWidths', () => {
	it('is the identity under about half a bin', () => {
		expect(boxWidths(0)).toEqual([1, 1, 1]);
		expect(boxWidths(0.3)).toEqual([1, 1, 1]);
	});

	it('adds up to the Gaussian’s variance, within a box step', () => {
		for (const sigma of [1, 2.5, 5, 12, 40]) {
			const widths = boxWidths(sigma);
			expect(widths.every((w) => w % 2 === 1)).toBe(true);
			expect(Math.abs(variance(widths) - sigma * sigma)).toBeLessThan(sigma + 1);
		}
	});
});

describe('smoothLane', () => {
	it('keeps the mass away from the ends, and spreads an impulse by sigma', () => {
		const n = 201;
		const lane = new Float64Array(n);
		lane[100] = 1000;
		smoothLane(lane, n, 8);
		let mass = 0;
		let second = 0;
		for (let i = 0; i < n; i++) {
			mass += lane[i];
			second += lane[i] * (i - 100) * (i - 100);
		}
		expect(mass).toBeCloseTo(1000, 6);
		expect(Math.sqrt(second / mass)).toBeCloseTo(8, 0);
		// Symmetric about the impulse.
		for (let k = 1; k < 40; k++) expect(lane[100 - k]).toBeCloseTo(lane[100 + k], 9);
	});

	it('under two bins, applies the Gaussian itself: an impulse spreads by sigma', () => {
		for (const sigma of [0.5, 1, 1.9]) {
			const lane = new Float64Array(41);
			lane[20] = 1;
			smoothLane(lane, 41, sigma);
			let mass = 0;
			let second = 0;
			for (let i = 0; i < 41; i++) {
				mass += lane[i];
				second += lane[i] * (i - 20) * (i - 20);
			}
			expect(mass).toBeCloseTo(1, 9);
			// Sampled at whole bins, its spread is sigma's within a few percent from half a bin.
			expect(Math.sqrt(second)).toBeCloseTo(sigma, 1);
			expect(lane[21]).toBeCloseTo(Math.exp(-1 / (2 * sigma * sigma)) * lane[20], 9);
		}
	});

	it('a sigma of half a bin still smooths (three boxes would not)', () => {
		const lane = new Float64Array([0, 0, 10, 0, 0]);
		smoothLane(lane, 5, 0.5);
		expect(lane[2]).toBeLessThan(10);
		expect(lane[1]).toBeGreaterThan(0);
	});

	it('caps a huge bandwidth at the grid’s length: no scratch for a million bins', () => {
		const lane = new Float64Array(100);
		lane[50] = 100;
		smoothLane(lane, 100, 1e6);
		const capped = new Float64Array(100);
		capped[50] = 100;
		smoothLane(capped, 100, 100);
		for (let i = 0; i < 100; i++) expect(lane[i]).toBe(capped[i]);
	});

	it('loses what falls past an end: zero beyond the bins', () => {
		const lane = new Float64Array(50);
		lane[0] = 100;
		smoothLane(lane, 50, 4);
		const mass = lane.reduce((a, b) => a + b, 0);
		// The impulse sits in the first bin: about half its kernel is past the end.
		expect(mass).toBeGreaterThan(45);
		expect(mass).toBeLessThan(65);
	});
});

describe('silverman', () => {
	it('gives 0.9 · sd · n^(-1/5) for a symmetric bell, in data units', () => {
		// Counts of a discretized normal, sd 10 units over bins 1 unit wide.
		const n = 120;
		const counts = new Float64Array(n);
		for (let b = 0; b < n; b++)
			counts[b] = Math.round(1000 * Math.exp(-((b + 0.5 - 60) ** 2) / 200));
		const total = counts.reduce((a, b) => a + b, 0);
		const h = silverman(counts, n, 0, 1);
		// The IQR of a normal is 1.349 sd, so min(sd, IQR / 1.34) is the sd.
		expect(h).toBeCloseTo(0.9 * 10 * Math.pow(total, -0.2), 1);
	});

	it('falls back to a bin’s width with nothing to go on', () => {
		expect(silverman(new Float64Array(10), 10, 0, 2)).toBe(2);
		const one = new Float64Array(10);
		one[3] = 50;
		expect(silverman(one, 10, 0, 2)).toBeGreaterThan(0);
	});
});

describe('kde()', () => {
	/** Two series over 40 bins, bin first: row b·2 + s. Series 1 is a gap throughout. */
	function grid() {
		const bins = 40;
		const x = new Float32Array(bins * 2);
		const y = new Float32Array(bins * 2);
		for (let b = 0; b < bins; b++) {
			for (let s = 0; s < 2; s++) {
				x[b * 2 + s] = 100 + b * 5;
				y[b * 2 + s] = s === 1 ? NaN : b === 20 ? 300 : b === 21 ? 100 : 0;
			}
		}
		return { data: new ColumnDataAccessor({ x, y }, bins * 2), bins };
	}
	const config = (bins: number) =>
		({
			valueAxis: 'y',
			rowLayout: { kind: 'grid', facets: 1, bins, series: 2 }
		}) as unknown as MarkConfig;

	it('smooths each series along its bins, keeping its total and its x', () => {
		const { data, bins } = grid();
		const out = kde({ bandwidth: 10 }).apply(data, config(bins));
		const y = out.getColumn('y') as Float32Array;
		let total = 0;
		for (let b = 0; b < bins; b++) total += y[b * 2];
		expect(total).toBeCloseTo(400, 3);
		// Spread: a bandwidth of 10 units is 2 bins.
		expect(y[20 * 2]).toBeLessThan(300);
		expect(y[17 * 2]).toBeGreaterThan(0);
		expect(out.getColumn('x')).toBe(data.getColumn('x'));
	});

	it('smooths an area’s drawn top (y2) and baseline (y1) with its y, one sigma a lane', () => {
		const bins = 30;
		const y = new Float32Array(bins);
		const y1 = new Float32Array(bins);
		const y2 = new Float32Array(bins);
		const x = new Float32Array(bins);
		for (let b = 0; b < bins; b++) {
			x[b] = b;
			y[b] = y2[b] = b === 15 ? 90 : 0;
			y1[b] = b === 15 ? 30 : 0;
		}
		const data = new ColumnDataAccessor({ x, y, y1, y2 }, bins);
		const cfg = {
			valueAxis: 'y',
			rowLayout: { kind: 'grid', facets: 1, bins, series: 1 }
		} as unknown as MarkConfig;
		const out = kde({ bandwidth: 2 }).apply(data, cfg);
		const sy = out.getColumn('y') as Float32Array;
		const sy1 = out.getColumn('y1') as Float32Array;
		const sy2 = out.getColumn('y2') as Float32Array;
		for (let b = 0; b < bins; b++) {
			expect(sy2[b]).toBeCloseTo(sy[b], 5);
			// The baseline by the same kernel: a third of the top everywhere.
			expect(sy1[b]).toBeCloseTo(sy[b] / 3, 4);
		}
		expect(sy[15]).toBeLessThan(90);
	});

	it('leaves a series with no value as it is', () => {
		const { data, bins } = grid();
		const y = kde().apply(data, config(bins)).getColumn('y') as Float32Array;
		for (let b = 0; b < bins; b++) expect(Number.isNaN(y[b * 2 + 1])).toBe(true);
	});

	it('floors its default at 1.5 bins: a lane Silverman would barely touch is smoothed', () => {
		// Many rows in a narrow pile: Silverman's bandwidth is well under a bin.
		const bins = 40;
		const x = new Float32Array(bins);
		const y = new Float32Array(bins);
		for (let b = 0; b < bins; b++) {
			x[b] = b * 5;
			y[b] = b === 19 ? 50000 : b === 20 ? 50000 : 0;
		}
		const data = new ColumnDataAccessor({ x, y }, bins);
		const cfg = {
			valueAxis: 'y',
			rowLayout: { kind: 'grid', facets: 1, bins, series: 1 }
		} as unknown as MarkConfig;
		const lane = Float64Array.from(y);
		expect(silverman(lane, bins, 0, 5)).toBeLessThan(5);
		const auto = kde().apply(data, cfg).getColumn('y') as Float32Array;
		const floored = kde({ bandwidth: MIN_DEFAULT_BINS * 5 })
			.apply(data, cfg)
			.getColumn('y') as Float32Array;
		for (let b = 0; b < bins; b++) expect(auto[b]).toBeCloseTo(floored[b], 3);
		expect(auto[17]).toBeGreaterThan(0);
	});

	it('reads a bandwidth getter on each result', () => {
		const { data, bins } = grid();
		let h = 5;
		const t = kde({ bandwidth: () => h });
		const narrow = (t.apply(data, config(bins)).getColumn('y') as Float32Array)[20 * 2];
		h = 25;
		const wide = (t.apply(data, config(bins)).getColumn('y') as Float32Array)[20 * 2];
		expect(wide).toBeLessThan(narrow);
	});

	it('leaves rows that are not a padded grid as they are, and says so once', () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const { data } = grid();
		const t = kde();
		const runs = { valueAxis: 'y', rowLayout: { kind: 'runs' } } as unknown as MarkConfig;
		expect(t.apply(data, runs)).toBe(data);
		t.apply(data, runs);
		expect(warn).toHaveBeenCalledTimes(1);
		warn.mockRestore();
	});

	it('writes its spec with the bandwidth it was given', () => {
		expect(kde({ bandwidth: 3 }).spec).toEqual({ transform: 'kde', bandwidth: 3 });
		expect(kde().spec).toEqual({ transform: 'kde' });
	});
});
