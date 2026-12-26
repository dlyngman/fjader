import { describe, it, expect } from 'vitest';
import { PathCore, type PathCoreOptions } from './path-store';
import type { RebinSource } from '$lib/gpu/bin-remap';
import type { RowLayout } from '$lib/components/marks/lifecycle/row-layout';

/** A core for `rows` alone: nothing it is asked here makes a store. */
function core(gridAfterRunsMoved: boolean, faceted = false): PathCore {
	return new PathCore({
		chartContext: {},
		faceted,
		gridAfterRunsMoved
	} as unknown as PathCoreOptions);
}

const RUNS = { kind: 'runs' } as unknown as RowLayout;
const GRID = { kind: 'grid', facets: 1, bins: 4, series: 2 } as unknown as RowLayout;
/** Aggregated rows, with no rebin decision of its own. */
const aggregated = { takeRebin: () => null, aggregated: () => true } as unknown as RebinSource;

const rows = (layout: RowLayout, series = new Float32Array([0, 1, 0, 1, 0, 1, 0, 1])) => ({
	layout,
	count: 8,
	seriesData: series,
	seriesCount: () => 2,
	facetData: null,
	rebinSource: aggregated,
	lands: false
});

describe('PathCore.rows', () => {
	it("says a grid's series from its first rows, and its runs' from the scale", () => {
		const c = core(false);
		expect(c.rows(rows(GRID))?.seriesIds).toEqual([0, 1]);
		expect(c.rows(rows(RUNS))?.seriesIds).toEqual([-1, 0, 1]);
	});

	it("says a faceted grid's facets by id, the rows of none first, and nothing without them", () => {
		// Two facets of two bins of two series: no known facet, then the dim's first.
		const layout = { kind: 'grid', facets: 2, bins: 2, series: 2 } as unknown as RowLayout;
		const facetData = new Float32Array([-1, -1, -1, -1, 0, 0, 0, 0]);
		const c = core(false, true);
		expect(c.rows({ ...rows(layout), facetData })?.facetIds).toEqual([-1, 0]);
		expect(c.rows(rows(layout))).toBeNull();
		expect(core(false).rows(rows(GRID))?.facetIds).toBeUndefined();
	});

	it('moves a grid after runs only for a driver that says so (a line)', () => {
		const line = core(true);
		line.rows(rows(RUNS));
		expect(line.rows(rows(GRID))?.rowsMoved).toBe(true);
		// Once: the grid after that grid has a map.
		expect(line.rows(rows(GRID))?.rowsMoved).toBe(false);

		const area = core(false);
		area.rows(rows(RUNS));
		expect(area.rows(rows(GRID))?.rowsMoved).toBe(false);
	});

	it('asks a grid for its extents and runs for their series count, each only for its own', () => {
		let extentsAsked = 0;
		let countAsked = 0;
		const c = core(false);
		const p = {
			...rows(GRID),
			seriesCount: () => (countAsked++, 2),
			extents: () => (extentsAsked++, new Uint32Array(4))
		};
		c.rows(p);
		expect([extentsAsked, countAsked]).toEqual([1, 0]);
		c.rows({ ...p, layout: RUNS });
		expect([extentsAsked, countAsked]).toEqual([1, 1]);
	});
});
