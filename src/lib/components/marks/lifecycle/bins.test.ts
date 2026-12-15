import { describe, expect, it, vi } from 'vitest';
import { count } from '@uwdata/mosaic-sql';
import { bin } from '$lib/sql/bin';
import { RUNS } from './row-layout';
import { Bins, type BinsHost } from './bins.svelte';

const HISTOGRAM = { x1: bin('v'), x2: bin('v', { offset: 1 }), y: count() };
const HEATMAP = {
	x1: bin('v'),
	x2: bin('v', { offset: 1 }),
	y1: bin('w'),
	y2: bin('w', { offset: 1 }),
	fill: count()
};
const STATS = {
	v: { column: 'v', min: 0, max: 1000 },
	w: { column: 'w', min: 0, max: 10 }
};

/** A result, as far as the bins read one: the bin spec its parts were built from. */
const result = (binKey: string | null) => ({ params: {}, resultParts: { binKey } });

function bins(select: Record<string, unknown>, over: Partial<BinsHost> = {}) {
	const host: BinsHost = {
		select,
		path: false,
		passiveScales: false,
		fieldStats: () => STATS,
		scaleTypeOf: () => 'linear',
		timeOrigin: () => null,
		stepMultiplier: () => 1,
		identity: () => null,
		handle: () => null,
		parts: () => null,
		data: () => null,
		dataVersion: () => 0,
		rowLayout: () => RUNS,
		grid: () => null,
		hasJSTransforms: () => false,
		fit: () => null,
		domainsSet: () => true,
		resetDomains: () => {},
		...over
	};
	return new Bins(host);
}

describe('the bin channels of a mark', () => {
	it('are found in its select, with their axes', () => {
		expect(bins({ x: 'v', y: count() }).size).toBe(0);
		expect(bins(HISTOGRAM).size).toBe(2);
		expect(bins(HISTOGRAM).axes).toEqual(['x', 'x']);
		expect(bins(HEATMAP).axes).toEqual(['x', 'x', 'y', 'y']);
	});

	it('name one binned axis when exactly one is binned', () => {
		expect(bins(HISTOGRAM).binnedAxis()).toBe('x');
		expect(bins({ x: count(), y1: bin('v'), y2: bin('v', { offset: 1 }) }).binnedAxis()).toBe('y');
		expect(bins(HEATMAP).binnedAxis()).toBeNull();
		expect(bins({ x: 'v', y: count() }).binnedAxis()).toBeNull();
	});
});

describe('the plan, before the field is known', () => {
	it('has no padding, no level and nothing held without statistics', () => {
		const unknown = bins(HISTOGRAM, { fieldStats: () => null });
		expect(unknown.padding()).toBeNull();
		expect(unknown.viewLevel('x', 0, 100)).toBe(0);
		expect(unknown.held).toBeNull();
	});

	it('has none without a bin channel', () => {
		expect(bins({ x: 'v', y: count() }).padding()).toBeNull();
		expect(bins({ x: 'v', y: count() }).nominalSteps()).toBeNull();
	});
});

describe('the plan of a histogram', () => {
	it('pads its lower edge channel from the field’s extent', () => {
		const padding = bins(HISTOGRAM).padding();
		expect(padding).not.toBeNull();
		expect(Object.keys(padding!)).toContain('x1');
	});

	it('resolves other bins once re-binned at a much narrower view', () => {
		const plan = bins(HISTOGRAM);
		const whole = JSON.stringify(plan.padding());
		expect(plan.binsDifferAt('x', 0, 10)).toBe(true);
		plan.rebinTo('x', [0, 10]);
		expect(JSON.stringify(plan.padding())).not.toBe(whole);
	});

	it('sets its window around a view many levels down by that view’s own bins, not the bins on screen', () => {
		// A histogram that pads a window (it fits y), at its whole extent: bins
		// some tens wide. Its view is set to under one unit at once.
		const windows: ([number, number] | null)[] = [];
		const handle = {
			params: {} as { binWindow?: [number, number] | null },
			setBinWindow(window: [number, number] | null) {
				handle.params.binWindow = window;
				windows.push(window);
			}
		};
		const plan: Bins = bins(HISTOGRAM, {
			fit: () => ({ axis: 'y', mode: 'settle' }) as never,
			handle: () => handle as never,
			parts: () => ({ bins: plan.padding() }) as never
		});
		const onScreen = plan.padding()!.x1;
		expect(onScreen.kind === 'number' && onScreen.alpha).toBeGreaterThan(10);

		plan.rebinTo('x', [500, 500.6]);
		const [lo, hi] = windows.at(-1)!;
		// The view and its margin: a few views wide, not a bin of the old step.
		expect(lo).toBeLessThanOrEqual(500);
		expect(hi).toBeGreaterThanOrEqual(500.6);
		expect(hi - lo).toBeLessThan(6);

		// One level down (a zoom that passes each level): the bins on screen, as before.
		const gradual: ([number, number] | null)[] = [];
		const other = { params: {}, setBinWindow: (w: [number, number] | null) => gradual.push(w) };
		const wide: Bins = bins(HISTOGRAM, {
			fit: () => ({ axis: 'y', mode: 'settle' }) as never,
			handle: () => other as never,
			parts: () => ({ bins: wide.padding() }) as never
		});
		const step = (wide.padding()!.x1 as { alpha: number }).alpha;
		wide.rebinTo('x', [200, 800]);
		const [glo, ghi] = gradual.at(-1)!;
		expect(Math.abs(glo % step)).toBe(0);
		expect(Math.abs(ghi % step)).toBe(0);
	});

	it('seeds initial bins from initialView when seedInitialView runs after setup domains', () => {
		const viewX: [number, number] = [100, 140];
		const viewY: [number, number] = [2, 3];
		const zoomed = bins(HEATMAP, {
			initialView: (axis) => (axis === 'x' ? viewX : viewY)
		});
		// Construction does not read initialView prematurely (before setup registers domains).
		expect(JSON.stringify(zoomed.padding())).toBe(JSON.stringify(bins(HEATMAP).padding()));

		zoomed.seedInitialView();
		const afterRebin = bins(HEATMAP);
		afterRebin.rebinTo('x', [100, 140]);
		afterRebin.rebinTo('y', [2, 3]);

		expect(JSON.stringify(zoomed.padding())).toBe(JSON.stringify(afterRebin.padding()));
		expect(JSON.stringify(zoomed.padding())).not.toBe(JSON.stringify(bins(HEATMAP).padding()));

		// The view is read when seedInitialView runs, not at construction: one that
		// has become the field's whole extent by then seeds the whole extent's bins.
		let sharedScaleTarget: [number, number] = [100, 140];
		const switched = bins(HISTOGRAM, {
			initialView: () => sharedScaleTarget
		});
		sharedScaleTarget = [0, 1000];
		switched.seedInitialView();
		expect(JSON.stringify(switched.padding())).toBe(JSON.stringify(bins(HISTOGRAM).padding()));
	});

	it('says each view it seeds from, and none it does not take', () => {
		const seeded: Array<[string, number, number]> = [];
		const zoomed = bins(HEATMAP, {
			initialView: (axis) => (axis === 'x' ? [100, 140] : null)
		});
		zoomed.seedInitialView((axis, lo, hi) => seeded.push([axis, lo, hi]));
		expect(seeded).toEqual([['x', 100, 140]]);

		// Seeded already: not again, and nothing said.
		zoomed.seedInitialView((axis, lo, hi) => seeded.push([axis, lo, hi]));
		expect(seeded).toHaveLength(1);
	});

	it('counts a view’s level from the binned field’s extent, and none on the other axis', () => {
		const plan = bins(HISTOGRAM);
		expect(plan.viewLevel('x', 0, 1000)).not.toBe(plan.viewLevel('x', 0, 10));
		expect(plan.viewLevel('y', 0, 10)).toBe(plan.viewLevel('y', 0, 1000));
	});
});

describe('a rebin of the mark’s domains', () => {
	it('resets them for 2D bins, whose colour registers from the next result', () => {
		const resetDomains = vi.fn();
		bins(HEATMAP, { resetDomains }).rebinTo('x', [0, 10]);
		expect(resetDomains).toHaveBeenCalledWith('x');
	});

	it('does not for a mark binned on one axis: its result says it is a rebin', () => {
		const resetDomains = vi.fn();
		bins(HISTOGRAM, { resetDomains }).rebinTo('x', [0, 10]);
		expect(resetDomains).not.toHaveBeenCalled();
	});
});

describe('the window of a mark binned on both axes', () => {
	/** A handle as far as the window reads one: a requery sends the window. */
	function windowHandle() {
		const handle = {
			params: {} as { binWindow?: [number, number] | null },
			sentWindow: null as [number, number] | null,
			setBinWindow(window: [number, number] | null, requery: boolean) {
				handle.params.binWindow = window;
				if (requery) handle.sentWindow = window;
			}
		};
		return handle;
	}
	function heatmap(over: Partial<BinsHost> = {}) {
		const handle = windowHandle();
		const plan: Bins = bins(HEATMAP, {
			handle: () => handle as never,
			parts: () => ({ bins: plan.padding() }) as never,
			...over
		});
		return { plan, handle };
	}

	it('is on x, around a view that leaves part of the extent out', () => {
		const { plan, handle } = heatmap();
		plan.onViewport('x', [500, 510]);
		const window = handle.params.binWindow!;
		expect(window[0]).toBeLessThanOrEqual(500);
		expect(window[1]).toBeGreaterThanOrEqual(510);
		expect(window[1] - window[0]).toBeLessThan(100);
	});

	it('is kept by the y axis’s view in the same frame', () => {
		const { plan, handle } = heatmap();
		plan.onViewport('x', [500, 510]);
		const window = handle.params.binWindow;
		plan.onViewport('x', [500, 510]);
		plan.onViewport('y', [0, 10]);
		expect(handle.params.binWindow).toBe(window);
	});

	it('is dropped zoomed out to a view whose window holds the whole extent', () => {
		const { plan, handle } = heatmap();
		plan.onViewport('x', [500, 510]);
		plan.onViewport('x', [500, 510]);
		plan.onViewport('x', [0, 1000]);
		expect(handle.params.binWindow ?? null).toBeNull();
	});

	it('is kept through its own rebin, which resets the domains for the colour', () => {
		let registered = true;
		const { plan, handle } = heatmap({
			domainsSet: () => registered,
			resetDomains: () => {
				registered = false;
			}
		});
		plan.onViewport('x', [500, 510]);
		expect(handle.params.binWindow).toBeTruthy();
		// The rebin reset the domains: the next frames, before its result lands.
		expect(registered).toBe(false);
		plan.onViewport('x', [500, 510]);
		plan.onViewport('x', [500, 510]);
		expect(handle.params.binWindow).toBeTruthy();
	});

	it('is not set at the whole extent, nor before the domains are registered', () => {
		const whole = heatmap();
		whole.plan.onViewport('x', [0, 1000]);
		expect(whole.handle.params.binWindow ?? null).toBeNull();
		const early = heatmap({ domainsSet: () => false });
		early.plan.onViewport('x', [500, 510]);
		expect(early.handle.params.binWindow ?? null).toBeNull();
	});
});

describe('whether a result is a rebin result', () => {
	it('is never the first, then any result computed from other bins', () => {
		let handle = result('a');
		const plan = bins(HISTOGRAM, { handle: () => handle as never });
		expect(plan.takeBinStep()).toBe(false);
		// A filter result: the same bins.
		expect(plan.takeBinStep()).toBe(false);
		handle = result('b');
		expect(plan.takeBinStep()).toBe(true);
		expect(plan.takeBinStep()).toBe(false);
	});

	it('is never for a path mark, which replaces a rebin’s rows', () => {
		let handle = result('a');
		const plan = bins(HISTOGRAM, { path: true, handle: () => handle as never });
		plan.takeBinStep();
		handle = result('b');
		expect(plan.takeBinStep()).toBe(false);
	});

	it('is never for 2D bins or a mark without bins', () => {
		let handle = result('a');
		for (const select of [HEATMAP, { x: 'v', y: count() }]) {
			const plan = bins(select, { handle: () => handle as never });
			plan.takeBinStep();
			handle = result('b');
			expect(plan.takeBinStep()).toBe(false);
			handle = result('a');
		}
	});
});

describe('the rebin source of a renderer', () => {
	it('decides nothing before a first result is committed', () => {
		const plan = bins(HISTOGRAM);
		expect(plan.rebinSource.takeRebin(true)).toBeNull();
		expect(plan.rebinSource.aggregated()).toBe(false);
		expect(plan.rebinSource.layout()).toBe(RUNS);
	});
});

describe('whether a result is aggregates', () => {
	const of = (resultParts: Record<string, unknown>) =>
		bins(HISTOGRAM, {
			handle: () => ({ params: {}, resultParts }) as never
		}).rebinSource.aggregated();

	it('a grouped aggregate is', () => {
		expect(of({ hasAggregates: true, hasWindowAggregates: false })).toBe(true);
	});

	it('a window alone is: its values are computed over the rows before each', () => {
		expect(of({ hasAggregates: false, hasWindowAggregates: true })).toBe(true);
	});

	it('the data’s own rows are not', () => {
		expect(of({ hasAggregates: false, hasWindowAggregates: false })).toBe(false);
	});
});
