import { describe, expect, it } from 'vitest';
import { ColumnDataAccessor } from '$lib/data/DataAccessor';
import { normalize, stackY } from './index';
import type { DataAccessor } from '$lib/data/DataAccessor';
import type { JsTransform, MarkConfig } from '$lib/types';

const jsStack = (offset?: 'expand' | 'center') => stackY({ engine: 'js', offset }) as JsTransform;
const jsNormalize = () => normalize({ engine: 'js' }) as JsTransform;

/**
 * The JS stack and normalize on a padded grid, row (f·B + b)·S + s, and on the
 * same rows as runs (no layout, the Map path): the same answer, each facet
 * stacked on its own.
 */
function faceted(values: number[][][]) {
	// values[f][b][s]
	const F = values.length;
	const B = values[0].length;
	const S = values[0][0].length;
	const n = F * B * S;
	const x = new Float32Array(n);
	const y = new Float32Array(n);
	const fill = new Float32Array(n);
	const facet = new Float32Array(n);
	for (let f = 0; f < F; f++)
		for (let b = 0; b < B; b++)
			for (let s = 0; s < S; s++) {
				const i = (f * B + b) * S + s;
				x[i] = b + 0.5;
				y[i] = values[f][b][s];
				fill[i] = s;
				facet[i] = f;
			}
	const data = new ColumnDataAccessor({ x, y, fill, __facet: facet }, n);
	const base = { markType: 'areay', x: 'x', y: 'y', fill: 'fill', series: 'fill', valueAxis: 'y' };
	return {
		data,
		grid: {
			...base,
			rowLayout: { kind: 'grid', facets: F, bins: B, series: S }
		} as unknown as MarkConfig,
		runs: { ...base, rowLayout: { kind: 'runs' } } as unknown as MarkConfig
	};
}

const col = (d: DataAccessor, name: string) => Array.from(d.getColumn(name) as Float32Array);

// Two facets of two series over two bins: facet 1 stacks from zero, not on facet 0.
const VALUES = [
	[
		[1, 2],
		[3, 4]
	],
	[
		[10, 20],
		[30, 40]
	]
];

describe('the JS stack, faceted', () => {
	for (const layout of ['grid', 'runs'] as const) {
		it(`stacks each facet on its own (${layout})`, () => {
			const { data, ...configs } = faceted(VALUES);
			const out = jsStack().apply(data, configs[layout]);
			// Rows: f0b0s0, f0b0s1, f0b1s0, f0b1s1, f1b0s0, ...
			expect(col(out, 'y0')).toEqual([0, 1, 0, 3, 0, 10, 0, 30]);
			expect(col(out, 'y1')).toEqual([1, 3, 3, 7, 10, 30, 30, 70]);
		});
	}
});

describe('the JS stack: the grid’s stride path agrees with the Map path', () => {
	const VALUES3 = [
		[
			[1, 2, 3],
			[4, NaN, 6],
			[0, 0, 0]
		]
	];
	for (const offset of [undefined, 'expand', 'center'] as const) {
		it(`offset ${offset ?? 'none'}`, () => {
			const { data, grid, runs } = faceted(VALUES3);
			const t = jsStack(offset);
			const a = t.apply(data, grid);
			const b = t.apply(data, runs);
			expect(col(a, 'y0')).toEqual(col(b, 'y0'));
			expect(col(a, 'y1')).toEqual(col(b, 'y1'));
		});
	}

	it('expand: a bin that totals 0 is 0 on bars and a gap on a path, either way', () => {
		const { data, grid, runs } = faceted(VALUES3);
		const t = jsStack('expand');
		// The third bin, rows 6 to 8, is all zeros.
		for (const config of [grid, runs]) {
			expect(col(t.apply(data, config), 'y1').slice(6)).toEqual([0, 0, 0]);
			const path = { ...config, path: true } as MarkConfig;
			expect(col(t.apply(data, path), 'y0').slice(6)).toEqual([NaN, NaN, NaN]);
			expect(col(t.apply(data, path), 'y1').slice(6)).toEqual([NaN, NaN, NaN]);
			// A bin with values is the same on a path.
			expect(col(t.apply(data, path), 'y1').slice(0, 3)).toEqual(
				col(t.apply(data, config), 'y1').slice(0, 3)
			);
		}
	});

	it('stacks in the fill’s pinned order, its first at the base', () => {
		const { data, grid, runs } = faceted(VALUES);
		const pinned = (c: MarkConfig) =>
			({
				...c,
				seriesOrder: [1, 0],
				identity: { fill: { dim: 'd', size: 2, positional: false } }
			}) as unknown as MarkConfig;
		const a = jsStack().apply(data, pinned(grid));
		const b = jsStack().apply(data, pinned(runs));
		// Series 1 at the base: f0b0 is s1 0..2, s0 2..3.
		expect(col(a, 'y0').slice(0, 2)).toEqual([2, 0]);
		expect(col(a, 'y1')).toEqual(col(b, 'y1'));
	});
});

describe('the JS normalize, faceted, grid and Map', () => {
	for (const layout of ['grid', 'runs'] as const) {
		it(`unstacked: each facet’s bin adds up to 100 (${layout})`, () => {
			const { data, ...configs } = faceted(VALUES);
			const y = col(jsNormalize().apply(data, configs[layout]), 'y');
			expect(y.map((v) => Math.round(v * 100) / 100)).toEqual([
				33.33, 66.67, 42.86, 57.14, 33.33, 66.67, 42.86, 57.14
			]);
		});

		it(`a row with no value stays a gap, and a bin that totals 0 follows the mark (${layout})`, () => {
			const { data, ...configs } = faceted([
				[
					[1, NaN, 3],
					[0, 0, 0]
				]
			]);
			const config = configs[layout];
			expect(col(jsNormalize().apply(data, config), 'y')).toEqual([25, NaN, 75, 0, 0, 0]);
			const path = { ...config, path: true } as MarkConfig;
			expect(col(jsNormalize().apply(data, path), 'y')).toEqual([25, NaN, 75, NaN, NaN, NaN]);
		});

		it(`stacked: each facet’s bin tops out at 100 (${layout})`, () => {
			const { data, ...configs } = faceted(VALUES);
			const stacked = jsStack().apply(data, configs[layout]);
			const out = jsNormalize().apply(stacked, configs[layout]);
			const y1 = col(out, 'y1');
			expect([y1[1], y1[3], y1[5], y1[7]].map(Math.round)).toEqual([100, 100, 100, 100]);
		});
	}
});
