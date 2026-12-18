/**
 * What a chart's marks contribute, owned by the chart and keyed by mark id.
 * A mark's lifecycle is replaced whenever its config or scales change, and
 * only the mark's unmount ends what it contributed: its extents, its
 * scale-type requirements, its parallel columns.
 */
import { describe, it, expect, vi } from 'vitest';
import { MarkContributions } from './MarkContributions';
import { LinearScaleState } from '$lib/scales/LinearScaleState.svelte';
import { ChartScales } from '$lib/scales/ChartScales.svelte';
import { ScaleRegistry } from '$lib/scales/ScaleRegistry.svelte';
import { SCALE_PRIORITIES } from '$lib/scales/ScalePriorities';
import { MarkLifecycleV2 } from '$lib/components/marks/lifecycle/MarkLifecycleV2.svelte';

describe('MarkContributions', () => {
	it('a move to another scale state takes the mark off the old one', () => {
		const contributions = new MarkContributions();
		const before = new LinearScaleState('species');
		const after = new LinearScaleState('island');
		const remove = vi.spyOn(before, 'removeMark');

		expect(contributions.place('dot-1', 'x', before)).toBe(true);
		before.addMark([0, 10], 'dot-1', { axis: 'x' });
		// Every data update places again on the same state: nothing removed.
		expect(contributions.place('dot-1', 'x', before)).toBe(true);
		expect(remove).not.toHaveBeenCalled();

		expect(contributions.place('dot-1', 'x', after)).toBe(true);
		expect(remove).toHaveBeenCalledWith('dot-1', 'x');
		expect(before.hasDomain).toBe(false);
	});

	it('with x and y on one scale, moving x leaves y where it is', () => {
		const contributions = new MarkContributions();
		const both = new LinearScaleState('body_mass');
		both.entered = true;
		contributions.place('dot-1', 'x', both);
		both.addMark([0, 10], 'dot-1', { axis: 'x', instant: true });
		contributions.place('dot-1', 'y', both);
		both.addMark([0, 500], 'dot-1', { axis: 'y', instant: true });
		expect(both.effectiveExtent).toEqual([0, 500]);

		contributions.place('dot-1', 'x', new LinearScaleState('flipper'));
		expect(both.hasDomain).toBe(true);
		expect(both.effectiveExtent).toEqual([0, 500]);
	});

	it('release takes the mark off every state, and refuses its later writes', () => {
		const contributions = new MarkContributions();
		const x = new LinearScaleState('x');
		const y = new LinearScaleState('y');
		contributions.place('dot-1', 'x', x);
		x.addMark([0, 10], 'dot-1');
		x.addMark([100, 200], 'dot-2');
		contributions.place('dot-1', 'y', y);
		y.addMark([0, 1], 'dot-1');

		contributions.release('dot-1');

		// x spans only the mark that remains; y has none left.
		expect(x.effectiveExtent[0]).toBeGreaterThanOrEqual(100);
		expect(y.hasDomain).toBe(false);
		// A domain query landing after unmount: refused, so nothing puts it back.
		expect(contributions.departed('dot-1')).toBe(true);
		expect(contributions.place('dot-1', 'x', x)).toBe(false);
	});

	it('suspend drops extents and blocks in-flight writes; resume re-allows placement', () => {
		const contributions = new MarkContributions();
		const x = new LinearScaleState('x');
		const y = new LinearScaleState('y');
		const col = new LinearScaleState('col');

		expect(contributions.place('dot-1', 'x', x)).toBe(true);
		x.addMark([0, 10], 'dot-1');
		x.addMark([100, 200], 'dot-2');
		expect(contributions.place('dot-1', 'y', y)).toBe(true);
		y.addMark([0, 1], 'dot-1');
		expect(contributions.placeColumn('dot-1', 'col', col)).toBe(true);
		col.addMark([5, 15], 'dot-1');

		contributions.suspend('dot-1');

		expect(x.effectiveExtent[0]).toBeGreaterThanOrEqual(100);
		expect(y.hasDomain).toBe(false);
		expect(col.hasDomain).toBe(false);
		expect(contributions.departed('dot-1')).toBe(true);
		// In-flight domain result landing while hidden is rejected.
		expect(contributions.place('dot-1', 'x', x)).toBe(false);
		expect(contributions.placeColumn('dot-1', 'col', col)).toBe(false);

		// Showing the mark again re-allows placement on both axis and column scales.
		contributions.resume('dot-1');
		expect(contributions.departed('dot-1')).toBe(false);
		expect(contributions.place('dot-1', 'y', y)).toBe(true);
		y.addMark([0, 50], 'dot-1');
		expect(y.hasDomain).toBe(true);
		expect(contributions.placeColumn('dot-1', 'col', col)).toBe(true);
		col.addMark([1, 9], 'dot-1');
		expect(col.hasDomain).toBe(true);
	});
});

describe('MarkContributions: a parallel mark’s column scales', () => {
	it('are released with the mark, and a column moved to another scale leaves the old one', () => {
		const contributions = new MarkContributions();
		const billLength = new LinearScaleState('bill_length');
		const billDepth = new LinearScaleState('bill_depth');
		const replaced = new LinearScaleState('bill_depth');
		for (const [column, state] of [
			['bill_length', billLength],
			['bill_depth', billDepth]
		] as const) {
			expect(contributions.placeColumn('par-1', column, state)).toBe(true);
			state.addMark([0, 10], 'par-1');
		}

		const removeOld = vi.spyOn(billDepth, 'removeMark');
		contributions.placeColumn('par-1', 'bill_depth', replaced);
		replaced.addMark([0, 10], 'par-1');
		expect(removeOld).toHaveBeenCalledWith('par-1');

		contributions.release('par-1');
		expect(billLength.hasDomain).toBe(false);
		expect(replaced.hasDomain).toBe(false);
		expect(contributions.placeColumn('par-1', 'bill_length', billLength)).toBe(false);
	});
});

describe('ChartScales: one requirement per mark per dimension', () => {
	function chartScales() {
		return new ChartScales({
			gpuCoordinator: {} as never,
			scaleRegistry: new ScaleRegistry(),
			layout: { chartId: 'chart-1' } as never
		});
	}

	it('a field change from band to linear replaces the requirement', () => {
		const scales = chartScales();
		scales.registerScaleType('x', 'band', SCALE_PRIORITIES.MANDATE, 'bar-1', {}, 'species');
		// The rebuilt lifecycle, under the same id, now on a numeric column.
		scales.registerScaleType('x', 'linear', SCALE_PRIORITIES.PREFER, 'bar-1', {}, 'bill_length');

		expect(scales.scaleRequirements.x.map((r) => `${r.type}:${r.markId}`)).toEqual([
			'linear:bar-1'
		]);
	});

	it('a repeated identical registration changes nothing; another mark adds its own', () => {
		const scales = chartScales();
		scales.registerScaleType('x', 'band', SCALE_PRIORITIES.MANDATE, 'bar-1', {}, 'species');
		const before = scales.scaleRequirements.x;
		scales.registerScaleType('x', 'band', SCALE_PRIORITIES.MANDATE, 'bar-1', {}, 'species');
		expect(scales.scaleRequirements.x).toBe(before);

		scales.registerScaleType('x', 'band', SCALE_PRIORITIES.MANDATE, 'bar-2', {}, 'species');
		expect(scales.scaleRequirements.x.map((r) => r.markId)).toEqual(['bar-1', 'bar-2']);
	});
});

describe('a successor whose config stops declaring a dimension', () => {
	it('takes the predecessor’s requirement for it away', () => {
		const scales = new ChartScales({
			gpuCoordinator: {} as never,
			scaleRegistry: new ScaleRegistry(),
			layout: { chartId: 'chart-1' } as never
		});
		const chartContext = {
			chartId: 'chart-1',
			xScaleState: null,
			yScaleState: null,
			facetBandScale: null,
			config: {},
			registerScaleType: scales.registerScaleType,
			unregisterScaleType: scales.unregisterScaleType,
			placeExtent: () => true,
			placeColumnExtent: () => true
		};
		const lifecycle = (y: { type: string; priority: number } | null) =>
			new MarkLifecycleV2(
				{
					markType: 'dot',
					supportedScaleTypes: { x: ['linear'], y: ['linear', 'band'] },
					scaleRequirements: {
						x: { type: 'linear', priority: SCALE_PRIORITIES.PREFER },
						y
					},
					table: 'penguins',
					transforms: [],
					select: { x: 'bill_length' }
				} as never,
				{} as never,
				{ onIdentityReset: () => () => {}, onSourceMade: () => () => {} } as never,
				chartContext as never,
				'dot-1',
				{} as never
			);

		lifecycle({ type: 'band', priority: SCALE_PRIORITIES.MANDATE }).destroy();
		expect(scales.scaleRequirements.y.map((r) => r.markId)).toEqual(['dot-1']);

		lifecycle(null);
		expect(scales.scaleRequirements.y).toEqual([]);
		expect(scales.scaleRequirements.x.map((r) => r.markId)).toEqual(['dot-1']);
	});
});

describe('a lifecycle replaced while its mark stays (a rebuild, or waiting for a schema)', () => {
	it('destroy keeps the mark’s extents and requirements for its successor', () => {
		const x = new LinearScaleState('x');
		const requirements = new Map<string, string>();
		const chartContext = {
			chartId: 'chart-1',
			xScaleState: x,
			yScaleState: null,
			facetBandScale: null,
			config: {},
			registerScaleType: (dim: string, type: string, _p: number, markId: string) =>
				requirements.set(`${dim}:${markId}`, type),
			unregisterScaleType: vi.fn(),
			placeExtent: () => true,
			placeColumnExtent: () => true
		};
		const setup = new MarkLifecycleV2(
			{
				markType: 'dot',
				supportedScaleTypes: { x: ['linear'], y: ['linear'] },
				scaleRequirements: {
					x: { type: 'linear', priority: SCALE_PRIORITIES.PREFER },
					y: null
				},
				table: 'penguins',
				transforms: [],
				select: { x: 'bill_length' }
			} as never,
			{} as never,
			{ onIdentityReset: () => () => {}, onSourceMade: () => () => {} } as never,
			chartContext as never,
			'dot-1',
			{} as never
		);
		x.addMark([32, 60], 'dot-1');
		const extent = [...x.effectiveExtent];
		// The constructor unregistered y, which this config does not declare.
		chartContext.unregisterScaleType.mockClear();

		setup.destroy();

		expect([...x.effectiveExtent]).toEqual(extent);
		expect([...requirements.keys()]).toEqual(['x:dot-1']);
		expect(chartContext.unregisterScaleType).not.toHaveBeenCalled();
	});
});

describe('a lifecycle built before its chart has scales (a faceted container)', () => {
	it('readies and extends the scales the chart resolves after it', () => {
		const chartContext: Record<string, unknown> = {
			chartId: 'chart-1',
			// The container builds its scales in an effect after its marks'
			// lifecycles exist; that first resolution rebuilds no lifecycle.
			xScaleState: null,
			yScaleState: null,
			facetBandScale: null,
			config: {},
			registerScaleType: () => {},
			unregisterScaleType: () => {},
			placeExtent: () => true,
			placeColumnExtent: () => true
		};
		const setup = new MarkLifecycleV2(
			{
				markType: 'bary',
				supportedScaleTypes: { x: ['band'], y: ['linear'] },
				scaleRequirements: {
					x: { type: 'band', priority: SCALE_PRIORITIES.MANDATE },
					y: { type: 'linear', priority: SCALE_PRIORITIES.PREFER }
				},
				table: 'flights',
				transforms: [],
				select: { x: 'carrier' }
			} as never,
			{} as never,
			{ onIdentityReset: () => () => {}, onSourceMade: () => () => {} } as never,
			chartContext as never,
			'bary-1',
			{} as never
		);
		expect(setup.debugScales().y.id).toBeNull();

		const y = new LinearScaleState('flights #9');
		chartContext.yScaleState = y;
		expect(setup.debugScales().y).toEqual({ id: y.id, ready: false });
		setup.destroy();
	});
});

describe('a parallel mark with a column named x', () => {
	it('holds that column’s scale under x, as before the scale map read through', () => {
		const column = new LinearScaleState('x');
		const other = new LinearScaleState('bill_depth');
		const chartContext = {
			chartId: 'chart-1',
			xScaleState: null,
			yScaleState: null,
			facetBandScale: null,
			config: {},
			parallelScales: { columns: ['x', 'bill_depth'], scaleStates: [column, other] },
			registerScaleType: () => {},
			unregisterScaleType: () => {},
			setParallelColumns: () => {},
			placeExtent: () => true,
			placeColumnExtent: () => true
		};
		const setup = new MarkLifecycleV2(
			{
				markType: 'line',
				parallelMode: true,
				supportedScaleTypes: { x: ['linear'], y: ['linear'] },
				scaleRequirements: { x: null, y: null },
				table: 'penguins',
				transforms: [],
				select: { x: 'x', bill_depth: 'bill_depth' }
			} as never,
			{} as never,
			{ onIdentityReset: () => () => {}, onSourceMade: () => () => {} } as never,
			chartContext as never,
			'line-1',
			{} as never
		);
		const held = setup.debugScales();
		expect(held.x.id).toBe(column.id);
		expect(held.bill_depth.id).toBe(other.id);
		setup.destroy();
	});
});
