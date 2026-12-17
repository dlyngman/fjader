/**
 * The JS stage of a stacked KDE chart, per result: kde() and the JS stack
 * after it, on a padded grid of S series × B bins (row b·S + s), as a chart
 * gets it on every frame of a brush. The baseline for the stride paths of
 * the JS stack and normalize (KDE step 4c): on the grid they take the stride
 * path; given no layout, the Map path. Run: npx vitest bench --run kde-stack.
 */
import { bench, describe } from 'vitest';
import { ColumnDataAccessor } from '$lib/data/DataAccessor';
import { kde } from './kde';
import { normalize, stackY } from './index';
import type { MarkConfig } from '$lib/types';

function grid(series: number, bins: number) {
	const n = series * bins;
	const x = new Float32Array(n);
	const y = new Float32Array(n);
	const fill = new Float32Array(n);
	for (let b = 0; b < bins; b++) {
		for (let s = 0; s < series; s++) {
			const i = b * series + s;
			x[i] = b + 0.5;
			fill[i] = s;
			const d = (b - bins * (0.2 + (0.6 * s) / series)) / (bins / 12);
			y[i] = Math.round(500 * Math.exp(-d * d)) + ((b * 7 + s) % 5);
		}
	}
	const data = new ColumnDataAccessor({ x, y, fill }, n);
	const config = {
		markType: 'areay',
		x: 'x',
		y: 'y',
		fill: 'fill',
		series: 'fill',
		valueAxis: 'y',
		rowLayout: { kind: 'grid', facets: 1, bins, series }
	} as unknown as MarkConfig;
	return { data, config };
}

for (const [series, bins] of [
	[8, 120],
	[8, 1024]
] as const) {
	describe(`${series} series × ${bins} bins`, () => {
		const { data, config } = grid(series, bins);
		const density = kde();
		const stack = stackY({ engine: 'js' });
		const norm = normalize({ engine: 'js' });
		const smoothed = density.apply(data, config);
		const stacked = stack.apply(smoothed, config);
		bench('kde()', () => {
			density.apply(data, config);
		});
		const runs = { ...config, rowLayout: { kind: 'runs' } } as unknown as MarkConfig;
		bench('JS stack (grid)', () => {
			stack.apply(smoothed, config);
		});
		bench('JS stack (Map, no layout)', () => {
			stack.apply(smoothed, runs);
		});
		bench('JS normalize, stacked (grid)', () => {
			norm.apply(stacked, config);
		});
		bench('JS normalize, stacked (Map, no layout)', () => {
			norm.apply(stacked, runs);
		});
		bench('kde() + JS stack', () => {
			stack.apply(density.apply(data, config), config);
		});
	});
}
