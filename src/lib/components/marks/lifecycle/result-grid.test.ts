import { describe, expect, it, vi } from 'vitest';
import type { DataAccessor } from '$lib/data/DataAccessor';
import type { QueryParts } from '$lib/query-engine/query-builder';
import { ResultGrid, type Alignment } from './result-grid';

/** Rows as a mark's result holds them. */
const rows = (columns: Record<string, number[]>): DataAccessor =>
	({
		length: Object.values(columns)[0]?.length ?? 0,
		columnNames: Object.keys(columns),
		getColumn: vi.fn((name: string) => columns[name] ?? null)
	}) as unknown as DataAccessor;

const parts = (channels: string[], over: Partial<QueryParts> = {}): QueryParts =>
	({
		selectDef: Object.fromEntries(channels.map((c) => [c, c])),
		groupKeys: null,
		bins: null,
		...over
	}) as unknown as QueryParts;

/** Three bins of two series: rows (b·2 + s). */
const HISTOGRAM = {
	x1: [0, 0, 10, 10, 20, 20],
	x2: [10, 10, 20, 20, 30, 30],
	y: [1, 2, 3, 4, 5, 6],
	fill: [0, 1, 0, 1, 0, 1]
};
const aligned: Alignment = () => ['x1', 'fill'];

describe('the alignment of a result', () => {
	it('is asked with the parts and the window the result was computed from', () => {
		const alignment = vi.fn(aligned);
		const window = { lo: 0, hi: 30 } as never;
		const from = parts(['x1', 'x2', 'y', 'fill'], { groupKeys: ['x1', 'fill'] as never });
		const grid = new ResultGrid(rows(HISTOGRAM), from, window, 'x', alignment);
		expect(grid.aligned).toEqual(['x1', 'fill']);
		expect(alignment).toHaveBeenCalledWith(['x1', 'x2', 'y', 'fill'], {
			groupKeys: ['x1', 'fill'],
			bins: null,
			binWindow: window
		});
	});

	it('is worked out once, however often it is read', () => {
		const alignment = vi.fn(aligned);
		const grid = new ResultGrid(rows(HISTOGRAM), parts(['x1', 'fill']), null, 'x', alignment);
		void grid.aligned;
		void grid.aligned;
		expect(alignment).toHaveBeenCalledTimes(1);
	});

	it('is kept when it is null: rows that are not aligned are not asked about again', () => {
		const alignment = vi.fn(() => null);
		const grid = new ResultGrid(rows(HISTOGRAM), parts(['x1']), null, 'x', alignment);
		expect(grid.aligned).toBeNull();
		expect(grid.aligned).toBeNull();
		expect(alignment).toHaveBeenCalledTimes(1);
	});

	it('is none without the result’s parts, and nothing is asked', () => {
		const alignment = vi.fn(aligned);
		const grid = new ResultGrid(rows(HISTOGRAM), null, null, 'x', alignment);
		expect(grid.aligned).toBeNull();
		expect(grid.channels).toEqual([]);
		expect(alignment).not.toHaveBeenCalled();
	});

	it('is not worked out for a result nobody reads at stride', () => {
		const alignment = vi.fn(aligned);
		const data = rows(HISTOGRAM);
		new ResultGrid(data, parts(['x1']), null, 'x', alignment);
		expect(alignment).not.toHaveBeenCalled();
		expect(data.getColumn).not.toHaveBeenCalled();
	});
});

describe('the bins of a result', () => {
	it('are the binned axis’s edges with their layout', () => {
		const grid = new ResultGrid(rows(HISTOGRAM), parts(['x1']), null, 'x', aligned);
		expect(grid.bins).toEqual({
			lower: HISTOGRAM.x1,
			upper: HISTOGRAM.x2,
			layout: { series: 2, bins: 3, facets: 1 },
			exact: false
		});
	});

	it('are read once', () => {
		const data = rows(HISTOGRAM);
		const grid = new ResultGrid(data, parts(['x1']), null, 'x', aligned);
		expect(grid.bins).toBe(grid.bins);
		expect(data.getColumn).toHaveBeenCalledTimes(2);
	});

	it('are of the y axis for a mark binned there', () => {
		const data = rows({ y1: [0, 5], y2: [5, 10], x: [3, 4] });
		const grid = new ResultGrid(data, parts(['y1']), null, 'y', aligned);
		expect(grid.bins?.layout).toEqual({ series: 1, bins: 2, facets: 1 });
	});

	it('are none for a mark not binned on one axis', () => {
		const data = rows(HISTOGRAM);
		expect(new ResultGrid(data, parts(['x1']), null, null, aligned).bins).toBeNull();
		expect(data.getColumn).not.toHaveBeenCalled();
	});

	it('are none when an edge is not in the result', () => {
		const grid = new ResultGrid(
			rows({ x1: [0, 10], y: [1, 2] }),
			parts(['x1']),
			null,
			'x',
			aligned
		);
		expect(grid.bins).toBeNull();
	});

	it('are none when the rows are not the dense layout', () => {
		// The second bin has one row where the first has two.
		const ragged = { x1: [0, 0, 10, 20, 20], x2: [10, 10, 20, 30, 30] };
		const grid = new ResultGrid(rows(ragged), parts(['x1']), null, 'x', aligned);
		expect(grid.bins).toBeNull();
		expect(grid.bins).toBeNull();
	});

	it('do not need the result’s parts', () => {
		const grid = new ResultGrid(rows(HISTOGRAM), null, null, 'x', aligned);
		expect(grid.bins?.layout).toEqual({ series: 2, bins: 3, facets: 1 });
	});
});

describe('the bins of a result far from its scale’s origin', () => {
	// One-second bins ten years out, two series: every f32 edge is the same.
	const FIRST = 315_619_200;
	const exact1 = Float64Array.of(FIRST, FIRST, FIRST + 1, FIRST + 1, FIRST + 2, FIRST + 2);
	const exact2 = exact1.map((e) => e + 1);
	const far = {
		x1: Array.from(exact1, Math.fround),
		x2: Array.from(exact2, Math.fround),
		y: [1, 2, 3, 4, 5, 6],
		fill: [0, 1, 0, 1, 0, 1]
	};
	const withExact = (edges: Record<string, Float64Array>): DataAccessor =>
		({
			...(rows(far) as object),
			binEdges: (channel: string) => edges[channel] ?? null
		}) as unknown as DataAccessor;

	it('share their f32 edges: by those alone the rows are one bin of six', () => {
		expect(new Set(far.x1).size).toBe(1);
		const grid = new ResultGrid(rows(far), parts(['x1', 'x2', 'y', 'fill']), null, 'x', aligned);
		expect(grid.bins?.layout).toEqual({ series: 6, bins: 1, facets: 1 });
		expect(grid.bins?.exact).toBe(false);
	});

	it('are read from the exact edges where the result has them: three bins of two', () => {
		const data = withExact({ x1: exact1, x2: exact2 });
		const grid = new ResultGrid(data, parts(['x1', 'x2', 'y', 'fill']), null, 'x', aligned);
		expect(grid.bins?.layout).toEqual({ series: 2, bins: 3, facets: 1 });
		expect(grid.bins?.exact).toBe(true);
		expect(grid.bins?.lower).toBe(exact1);
		expect(grid.bins?.upper).toBe(exact2);
	});

	it('are read from the f32 edges when only one edge has an exact column', () => {
		const data = withExact({ x1: exact1 });
		const grid = new ResultGrid(data, parts(['x1', 'x2', 'y', 'fill']), null, 'x', aligned);
		expect(grid.bins?.exact).toBe(false);
	});
});
