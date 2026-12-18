/**
 * The JS stage of a stacked KDE chart, per result: kde() and the JS stack
 * after it, on a padded grid of S series × B bins (row b·S + s), as a chart
 * gets it on every frame of a brush. The baseline for the stride paths of
 * the JS stack and normalize (KDE step 4c): on the grid they take the stride
 * path; given no layout, the Map path. Run: npx vitest bench --run kde-stack.
 */
import { bench, describe } from 'vitest';
import { columnFromArray, tableFromColumns, tableFromIPC, tableToIPC } from '@uwdata/flechette';
import { ArrowDataAccessor, ColumnDataAccessor } from '$lib/data/DataAccessor';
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

/**
 * The same grid as a result arrives: an Arrow table through IPC, in record
 * batches of 2,048 rows as DuckDB sends them. Past one batch a column is
 * joined into one array when it is read: the lifecycle makes one accessor a
 * result, so a frame of a scrub reads through the same one (its column cache);
 * a new accessor a frame is what a frame cost before it.
 */
function arrowGrid(series: number, bins: number) {
	const { data, config } = grid(series, bins);
	const columns = Object.fromEntries(
		['x', 'y', 'fill'].map((name) => [
			name,
			columnFromArray(data.getColumn(name) as Float32Array, undefined, { maxBatchRows: 2048 })
		])
	);
	const table = tableFromIPC(tableToIPC(tableFromColumns(columns), {})!);
	return { table, config, batches: table.getChild('y')!.data.length };
}

for (const [series, bins] of [
	[8, 120],
	[8, 1024],
	[8, 4096]
] as const) {
	const { table, config, batches } = arrowGrid(series, bins);
	describe(`Arrow, ${series} series × ${bins} bins (${series * bins} rows, ${batches} batches)`, () => {
		const density = kde();
		const result = new ArrowDataAccessor(table);
		bench('kde(), one accessor a result', () => {
			density.apply(result, config);
		});
		bench('kde(), a new accessor a frame', () => {
			density.apply(new ArrowDataAccessor(table), config);
		});
		bench('the columns kde() reads, one accessor a result', () => {
			result.getColumn('y');
			result.getColumn('y');
			result.getColumn('y');
			result.getColumn('x');
		});
		bench('the columns kde() reads, a new accessor a frame', () => {
			const data = new ArrowDataAccessor(table);
			data.getColumn('y');
			data.getColumn('y');
			data.getColumn('y');
			data.getColumn('x');
		});
	});
}
