/**
 * The rebin watch (AdaptiveBinRung) belongs to the lifecycle: any mark with a
 * bin() channel gets it from the chart's coordinator, without asking for it.
 */

import { describe, it, expect, vi } from 'vitest';
import { count } from '@uwdata/mosaic-sql';
import { MarkLifecycleV2 } from './MarkLifecycleV2.svelte';
import { LinearScaleState } from '$lib/scales/LinearScaleState.svelte';
import { SCALE_PRIORITIES } from '$lib/scales/ScalePriorities';
import { bin } from '$lib/sql/bin';
import { topN } from '$lib/transforms';
import { RollingAvgNode } from '$lib/sql/rolling-avg';
import type { MarkParamSurface, ParamDescriptor } from '$lib/lod/param-types';

function coordinator() {
	return { addFrameCallback: vi.fn(), removeFrameCallback: vi.fn() };
}

function chart(gpuCoordinator: ReturnType<typeof coordinator> | null) {
	const surfaces = new Map<string, MarkParamSurface>();
	const paramStore = new Map<string, number | string>();
	return {
		surfaces,
		paramStore,
		adjustBinMultiplier: vi.fn(),
		chartId: 'chart-1',
		xScaleState: new LinearScaleState('v'),
		yScaleState: new LinearScaleState('n'),
		facetBandScale: null,
		scaleTypes: { x: 'linear', y: 'linear' },
		config: {
			entries: new Map(),
			setChartProp: vi.fn(),
			getParam: <T extends number | string>(_id: string, paramId: string, base: T): T =>
				(paramStore.has(paramId) ? paramStore.get(paramId) : base) as T,
			setParam: (_id: string, paramId: string, value: number | string) =>
				paramStore.set(paramId, value),
			paramOverrides: () => ({}),
			registerMarkParams: (id: string, surface: MarkParamSurface) => surfaces.set(id, surface),
			unregisterMarkParams: (id: string) => surfaces.delete(id)
		},
		gpuCoordinator,
		registerScaleType: () => {},
		unregisterScaleType: () => {},
		placeExtent: () => true,
		placeColumnExtent: () => true
	};
}

function lifecycle(
	gpu: ReturnType<typeof coordinator> | null,
	select: Record<string, unknown>,
	config: Record<string, unknown> = {},
	options?: ConstructorParameters<typeof MarkLifecycleV2>[6],
	context = chart(gpu)
) {
	return new MarkLifecycleV2(
		{
			markType: 'recty',
			supportedScaleTypes: { x: ['linear'], y: ['linear'] },
			scaleRequirements: {
				x: { type: 'linear', priority: SCALE_PRIORITIES.PREFER },
				y: { type: 'linear', priority: SCALE_PRIORITIES.PREFER }
			},
			table: 'events',
			transforms: [],
			select,
			...config
		} as never,
		{} as never,
		{ onIdentityReset: () => () => {}, onSourceMade: () => () => {} } as never,
		context as never,
		'mark-1',
		{ selection: { predicate: () => null } } as never,
		options
	);
}

const BINNED = { x1: bin('v'), x2: bin('v', { offset: 1 }), y: count() };

describe('the rebin watch of a binned mark', () => {
	it('is started for a mark with a bin() channel, from the chart’s coordinator', () => {
		const gpu = coordinator();
		const mark = lifecycle(gpu, BINNED);
		expect(gpu.addFrameCallback).toHaveBeenCalledTimes(1);
		mark.destroy();
		expect(gpu.removeFrameCallback).toHaveBeenCalledTimes(1);
	});

	it('is started for a point over a bin: one binned channel is enough', () => {
		const gpu = coordinator();
		lifecycle(gpu, { x: bin('v'), y: count() }).destroy();
		expect(gpu.addFrameCallback).toHaveBeenCalledTimes(1);
	});

	it('is not started without a bin() channel', () => {
		const gpu = coordinator();
		lifecycle(gpu, { x: 'v', y: 'n' }).destroy();
		expect(gpu.addFrameCallback).not.toHaveBeenCalled();
	});

	it('is started for a path mark too, whose bins are bounded so it stays padded', () => {
		const gpu = coordinator();
		lifecycle(gpu, { x: bin('v'), y: count() }, { _rowLayouts: [] }).destroy();
		expect(gpu.addFrameCallback).toHaveBeenCalledTimes(1);
	});

	it('is left out where the chart has no coordinator', () => {
		expect(() => lifecycle(null, BINNED).destroy()).not.toThrow();
	});
});

describe('a mark’s one param surface', () => {
	const param = (id: string, onStep?: (w: number) => boolean): ParamDescriptor => ({
		id,
		label: id,
		get: () => 0,
		set: () => {},
		...(onStep ? { scrub: { step: onStep, readout: () => id, bound: () => null } } : {})
	});

	it('is registered once for a binned mark, with or without onMarkLOD, and removed on destroy', () => {
		const context = chart(coordinator());
		const mark = lifecycle(context.gpuCoordinator, BINNED, {}, undefined, context);
		const surface = context.surfaces.get('mark-1')!;
		expect(surface.getParams().map((p) => p.id)).toEqual(['bin.multiplier']);
		expect(surface.getDensityHost()).toBeNull();
		mark.destroy();
		expect(context.surfaces.size).toBe(0);
	});

	it('tells onMarkLOD of the surface and of its going', () => {
		const context = chart(coordinator());
		const onMarkLOD = vi.fn();
		const mark = lifecycle(context.gpuCoordinator, BINNED, {}, { onMarkLOD }, context);
		expect(onMarkLOD).toHaveBeenLastCalledWith(context.surfaces.get('mark-1'));
		mark.destroy();
		expect(onMarkLOD).toHaveBeenLastCalledWith(null);
	});

	it('caches param list and scrub param while ownParams reference is unchanged', () => {
		const context = chart(coordinator());
		let own: ParamDescriptor[] = [param('smooth.window')];
		lifecycle(context.gpuCoordinator, BINNED, {}, { params: () => own }, context);
		const surface = context.surfaces.get('mark-1')!;
		const first = surface.getParams();
		expect(first.map((p) => p.id)).toEqual(['bin.multiplier', 'smooth.window']);
		// Repeated reads return the exact cached array (zero allocations on wheel events).
		expect(surface.getParams()).toBe(first);
		// Params replaced later are seen without registering again.
		own = [param('dots.threshold'), param('smooth.window')];
		const second = surface.getParams();
		expect(second).not.toBe(first);
		expect(second.map((p) => p.id)).toEqual(['bin.multiplier', 'dots.threshold', 'smooth.window']);
		expect(surface.getParams()).toBe(second);
		own = [];
		expect(surface.getParams().map((p) => p.id)).toEqual(['bin.multiplier']);
	});

	it('shift+scroll: routes to the first scrub-enabled param (bins first, then own)', () => {
		const context = chart(coordinator());
		const ownStep = vi.fn(() => true);
		const own = [param('dots.threshold'), param('smooth.window', ownStep)];
		lifecycle(context.gpuCoordinator, BINNED, {}, { params: () => own }, context);
		context.surfaces.get('mark-1')!.scrub(-100);
		expect(context.adjustBinMultiplier).toHaveBeenCalledTimes(1);
		expect(context.config.setChartProp).not.toHaveBeenCalled();
		expect(ownStep).not.toHaveBeenCalled();

		const plain = chart(coordinator());
		lifecycle(plain.gpuCoordinator, { x: 'v', y: 'n' }, {}, { params: () => own }, plain);
		// Skips non-scrubbable dots.threshold and routes to smooth.window.
		expect(plain.surfaces.get('mark-1')!.scrub(-100)).toBe(true);
		expect(ownStep).toHaveBeenCalledTimes(1);
		expect(plain.adjustBinMultiplier).not.toHaveBeenCalled();
	});

	it('discovers topN and standalone RollingAvgNode params automatically, and skips passive overlays', () => {
		const ctxTop = chart(coordinator());
		lifecycle(
			ctxTop.gpuCoordinator,
			{ x: 'cat', y: count() },
			{ transforms: [topN(5)] },
			undefined,
			ctxTop
		);
		const topSurface = ctxTop.surfaces.get('mark-1')!;
		expect(topSurface.getParams().map((p) => p.id)).toEqual(['topN.n']);
		expect(topSurface.scrub(-60)).toBe(true);
		expect(ctxTop.paramStore.get('topN.n')).toBe(6);

		const ctxRoll = chart(coordinator());
		lifecycle(
			ctxRoll.gpuCoordinator,
			{ x: 'day', y: new RollingAvgNode('v', 'day', null, 3, 'centered') },
			{},
			undefined,
			ctxRoll
		);
		const rollSurface = ctxRoll.surfaces.get('mark-1')!;
		expect(rollSurface.getParams().map((p) => p.id)).toEqual([
			'rollingAvg.window',
			'rollingAvg.mode'
		]);

		// Passive overlay exposes no params of its own.
		const ctxOverlay = chart(coordinator());
		lifecycle(
			ctxOverlay.gpuCoordinator,
			{ x: 'day', y: new RollingAvgNode('v', 'day', null, 3, 'centered') },
			{ passiveScales: true },
			undefined,
			ctxOverlay
		);
		expect(ctxOverlay.surfaces.size).toBe(0);
	});

	it('no surface for a mark with neither recipes nor own params', () => {
		const context = chart(coordinator());
		lifecycle(context.gpuCoordinator, { x: 'v', y: 'n' }, {}, undefined, context);
		expect(context.surfaces.size).toBe(0);
	});

	it('allocates DensityHost lazily on ensureDensity and tears it down on release or destroy', () => {
		const gpu = coordinator();
		const context = chart(gpu);
		const mark = lifecycle(
			gpu,
			{ x: 'v', y: 'n' },
			{},
			{ params: () => [param('smooth.window')] },
			context
		);
		const surface = context.surfaces.get('mark-1')!;

		expect(mark.densityHost).toBeNull();
		expect(surface.getDensityHost()).toBeNull();
		expect(gpu.addFrameCallback).not.toHaveBeenCalled();

		const host = mark.ensureDensity();
		expect(host).not.toBeNull();
		expect(surface.getDensityHost()).toBe(host);
		expect(surface.getDensityCtx()).toBe(host!.ctx);
		expect(gpu.addFrameCallback).toHaveBeenCalledTimes(1);

		// Calling again reuses the existing host without registering another callback.
		expect(mark.ensureDensity()).toBe(host);
		expect(gpu.addFrameCallback).toHaveBeenCalledTimes(1);

		mark.releaseDensity();
		expect(mark.densityHost).toBeNull();
		expect(surface.getDensityHost()).toBeNull();
		expect(gpu.removeFrameCallback).toHaveBeenCalledTimes(1);

		// Re-acquiring and destroying cleans it up automatically.
		mark.ensureDensity();
		mark.destroy();
		expect(mark.densityHost).toBeNull();
		expect(gpu.removeFrameCallback).toHaveBeenCalledTimes(2);
	});
});
