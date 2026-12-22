import { describe, expect, it, vi } from 'vitest';
import {
	createKdeParams,
	KDE_ADJUST_MAX,
	KDE_ADJUST_MIN,
	recipeOrder,
	roundAdjust
} from './recipe-params';
import { KDE_COMMON, KDE_PER_SERIES, kde } from '$lib/transforms/kde';
import { ChartConfig } from '$lib/config/ChartConfig.svelte';
import { exportSpec } from '$lib/spec/export';
import type { MarkParamSurface, ParamDescriptor } from './param-types';

/** Params over a plain store, as ChartConfig's override channel is for one mark. */
function store() {
	const values = new Map<string, number | string>();
	return {
		values,
		getParam: <T extends number | string>(id: string, base: T): T => (values.get(id) as T) ?? base,
		setParam: (id: string, value: number | string) => void values.set(id, value)
	};
}

describe('createKdeParams', () => {
	it('kde.adjust: Shift+scroll moves it continuously, a factor of 1.25 every 60 pixels', () => {
		const s = store();
		const onScrub = vi.fn();
		const [adjust] = createKdeParams({
			getBaseAdjust: () => 1,
			getBaseCommon: null,
			onScrub,
			...s
		});
		expect(adjust.scrub!.step(20)).toBe(true);
		expect(adjust.get()).toBeCloseTo(1.25 ** (1 / 3), 12);
		expect(adjust.scrub!.step(40)).toBe(true);
		expect(adjust.get()).toBeCloseTo(1.25, 12);
		// One pixel moves it: no notches.
		const before = adjust.get() as number;
		adjust.scrub!.step(-1);
		expect(adjust.get()).toBeLessThan(before);
		// 20 and 1 pixels snap; 40 (a factor of 1.16) morphs.
		expect(onScrub).toHaveBeenCalledTimes(2);
		expect(adjust.scrub!.readout()).toBe('bandwidth ×1.2');
	});

	it('a trackpad’s small step snaps; a mouse wheel’s notch (60 px and more) morphs', () => {
		const s = store();
		const onScrub = vi.fn();
		const [adjust] = createKdeParams({
			getBaseAdjust: () => 1,
			getBaseCommon: null,
			onScrub,
			...s
		});
		adjust.scrub!.step(4);
		expect(onScrub).toHaveBeenCalledTimes(1);
		adjust.scrub!.step(60);
		adjust.scrub!.step(-120);
		expect(onScrub).toHaveBeenCalledTimes(1);
		// Both changed the value all the same.
		expect(adjust.get()).toBeCloseTo(1.25 ** (4 / 60 + 1 - 2), 12);
	});

	it('stops at 0.1 and 10, says so, and a step there changes nothing', () => {
		const s = store();
		const [adjust] = createKdeParams({ getBaseAdjust: () => 1, getBaseCommon: null, ...s });
		adjust.scrub!.step(10000);
		expect(adjust.get()).toBe(KDE_ADJUST_MAX);
		expect(adjust.scrub!.bound()).toBe('max');
		expect(adjust.scrub!.step(60)).toBe(false);
		expect(adjust.scrub!.towards!(60)).toBe('max');
		adjust.scrub!.step(-100000);
		expect(adjust.get()).toBe(KDE_ADJUST_MIN);
		expect(adjust.scrub!.readout()).toBe('bandwidth ×0.1 · sharpest');
	});

	it('a palette edit writes a rounded factor and is no scrub (it morphs)', () => {
		const s = store();
		const onScrub = vi.fn();
		const [adjust] = createKdeParams({
			getBaseAdjust: () => 1,
			getBaseCommon: null,
			onScrub,
			...s
		});
		adjust.set(2.3456);
		expect(adjust.get()).toBe(2.3);
		expect(onScrub).not.toHaveBeenCalled();
		expect(roundAdjust(1.2345)).toBe(1.2);
	});

	it('kde.common, for a density only: one total or each its own', () => {
		const s = store();
		const params = createKdeParams({ getBaseAdjust: () => 1, getBaseCommon: () => true, ...s });
		const common = params.find((p) => p.id === 'kde.common')!;
		expect(common.options).toEqual([KDE_COMMON, KDE_PER_SERIES]);
		expect(common.get()).toBe(KDE_COMMON);
		common.set(KDE_PER_SERIES);
		expect(common.get()).toBe(KDE_PER_SERIES);
		expect(createKdeParams({ getBaseAdjust: () => 1, getBaseCommon: null, ...s })).toHaveLength(1);
	});
});

describe('recipeOrder: what Shift+scroll reaches on a smoothed curve', () => {
	const param = (id: string, scrub: boolean): ParamDescriptor => ({
		id,
		label: id,
		get: () => 0,
		set: () => {},
		...(scrub ? { scrub: { step: () => true, readout: () => id, bound: () => null } } : {})
	});
	/** A surface as MarkLifecycleV2 builds one: its first scrubbable param is the wheel's. */
	const surfaceOf = (params: ParamDescriptor[]): MarkParamSurface =>
		({
			getParams: () => params,
			getScrubParam: () => params.find((p) => p.scrub) ?? null,
			scrub: (wheel: number) => params.find((p) => p.scrub)?.scrub?.step(wheel) ?? false,
			readout: () => params.find((p) => p.scrub)?.scrub?.readout() ?? null,
			bound: () => null,
			getDensityCtx: () => null,
			getDensityHost: () => null
		}) as MarkParamSurface;

	it('puts the bandwidth ahead of the bins, which stay in the palette', () => {
		const order = recipeOrder({
			kde: [param('kde.adjust', true), param('kde.common', false)],
			bin: param('bin.multiplier', true),
			topN: null,
			rolling: []
		});
		expect(order.map((p) => p.id)).toEqual(['kde.adjust', 'kde.common', 'bin.multiplier']);
	});

	it('Shift+scroll over no mark reaches a standalone KDE chart’s bandwidth, not its bins', () => {
		const config = new ChartConfig();
		const surface = surfaceOf(
			recipeOrder({
				kde: [param('kde.adjust', true)],
				bin: param('bin.multiplier', true),
				topN: null,
				rolling: []
			})
		);
		config.registerMarkParams('kde-line', surface);
		// ChartCell's fallback: binnedMarkParams() ?? singleScrubParams().
		const fallback = config.binnedMarkParams() ?? config.singleScrubParams();
		expect(fallback).toBe(surface);
		expect(fallback!.getScrubParam()!.id).toBe('kde.adjust');
		expect(fallback!.readout()).toBe('kde.adjust');
	});
});

describe('exportSpec folds the KDE params', () => {
	it('writes a scrubbed factor, rounded, and a density total chosen in the palette', () => {
		const config = new ChartConfig();
		config.registerMark('kde-1', 'line', {
			table: () => 'flights',
			x: () => 'delay',
			y: () => 'n',
			transforms: () => [kde({ bandwidth: 3 })]
		});
		config.setParam('kde-1', 'kde.adjust', 1.6789, 1);
		config.setParam('kde-1', 'kde.common', KDE_COMMON, KDE_PER_SERIES);
		const transforms = (exportSpec(config).marks[0] as { transforms?: unknown[] }).transforms;
		expect(transforms).toEqual([{ transform: 'kde', bandwidth: 3, adjust: 1.7, common: true }]);
	});

	it('writes per series for a stacked density, whose default is one total', () => {
		const config = new ChartConfig();
		config.registerMark('kde-1', 'areay', {
			table: () => 'flights',
			x: () => 'delay',
			y: () => 'n',
			fill: () => 's',
			stack: () => true,
			transforms: () => [kde()]
		});
		const exported = () => (exportSpec(config).marks[0] as { transforms?: unknown[] }).transforms;
		expect(exported()).toEqual([{ transform: 'kde' }]);
		config.setParam('kde-1', 'kde.common', KDE_PER_SERIES, KDE_COMMON);
		expect(exported()).toEqual([{ transform: 'kde', common: false }]);
	});

	it.each([
		['explicit edges', { y1: () => 0, fill: () => 's' }],
		['no series', {}]
	])('keeps a picked total where stack: true stacks nothing: %s', (_name, props) => {
		const config = new ChartConfig();
		config.registerMark('kde-1', 'areay', {
			table: () => 'flights',
			x: () => 'delay',
			y: () => 'n',
			stack: () => true,
			transforms: () => [kde()],
			...props
		});
		config.setParam('kde-1', 'kde.common', KDE_COMMON, KDE_PER_SERIES);
		const transforms = (exportSpec(config).marks[0] as { transforms?: unknown[] }).transforms;
		expect(transforms).toEqual([{ transform: 'kde', common: true }]);
	});

	it('writes nothing for a factor of 1 and an unchanged total', () => {
		const config = new ChartConfig();
		config.registerMark('kde-1', 'line', {
			table: () => 'flights',
			x: () => 'delay',
			y: () => 'n',
			transforms: () => [kde()]
		});
		const transforms = (exportSpec(config).marks[0] as { transforms?: unknown[] }).transforms;
		expect(transforms).toEqual([{ transform: 'kde' }]);
	});
});
