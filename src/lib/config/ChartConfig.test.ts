import { describe, it, expect, vi } from 'vitest';
import { ChartConfig, HANDOFF_TIMEOUT_MS } from './ChartConfig.svelte';
import { MarkPresence } from '$lib/lod/MarkPresence.svelte';
import { ChartScales } from '$lib/scales/ChartScales.svelte';
import { ScaleRegistry } from '$lib/scales/ScaleRegistry.svelte';
import { clampBinMultiplier } from '$lib/lod/bin-multiplier';
import { exportSpec } from '$lib/spec/export';
import { createDynamicLayerResolver } from '$lib/spec/MarkRegistry';
import { topN } from '$lib/transforms';
import { RollingAvgNode } from '$lib/sql/rolling-avg';
import type { MarkParamSurface } from '$lib/lod/param-types';

function createTestConfig() {
	const config = new ChartConfig();
	const entry = config.registerMark('dot-test', 'dot', {
		table: () => 'penguins',
		fill: () => 'species',
		opacity: () => 0.5
	});
	return { config, entry };
}

describe('ChartConfig', () => {
	describe('setMarkProp / revertMarkProp', () => {
		it('overrides a property via setMarkProp', () => {
			const { config, entry } = createTestConfig();
			expect(entry.fill).toBe('species');

			config.setMarkProp('dot-test', 'fill', 'island');
			expect(entry.fill).toBe('island');
		});

		it('reverts a property via revertMarkProp', () => {
			const { config, entry } = createTestConfig();
			config.setMarkProp('dot-test', 'fill', 'island');
			expect(entry.fill).toBe('island');

			config.revertMarkProp('dot-test', 'fill');
			expect(entry.fill).toBe('species');
		});

		it('reverts all properties via revertMark', () => {
			const { config, entry } = createTestConfig();
			config.setMarkProp('dot-test', 'fill', 'island');
			config.setMarkProp('dot-test', 'opacity', 0.9);

			config.revertMark('dot-test');
			expect(entry.fill).toBe('species');
			expect(entry.opacity).toBe(0.5);
		});
	});

	describe('setMarkProp on unregistered key', () => {
		it('should not create a plain property for an unregistered key', () => {
			const { config, entry } = createTestConfig();

			// 'bogus' was never registered as a prop getter
			config.setMarkProp('dot-test', 'bogus', 'surprise');

			// Bug: currently creates a plain property, so this will be 'surprise'
			// After fix: entry.bogus should remain undefined
			expect((entry as Record<string, unknown>).bogus).toBe(undefined);
		});

		it('revertMarkProp on unregistered key should be safe', () => {
			const { config } = createTestConfig();
			// Should not throw
			config.revertMarkProp('dot-test', 'bogus');
		});
	});

	describe('re-registration returns existing entry', () => {
		it('returns the same entry on re-register', () => {
			const { config, entry } = createTestConfig();
			config.setMarkProp('dot-test', 'fill', 'island');

			const entry2 = config.registerMark('dot-test', 'dot', {
				table: () => 'penguins',
				fill: () => 'species',
				opacity: () => 0.5
			});

			expect(entry2).toBe(entry);
			// Override should persist across re-registration
			expect(entry2.fill).toBe('island');
		});
	});

	describe('unregisterMark', () => {
		it('removes the entry', () => {
			const { config } = createTestConfig();
			expect(config.entries.size).toBe(1);

			config.unregisterMark('dot-test');
			expect(config.entries.size).toBe(0);
		});
	});

	describe('preview', () => {
		it('beginPreview applies value, cancelPreview reverts', () => {
			const { config, entry } = createTestConfig();
			expect(entry.fill).toBe('species');

			config.beginPreview('dot-test', 'fill', 'island');
			expect(entry.fill).toBe('island');
			expect(config.previewing).toBe(true);

			config.cancelPreview();
			expect(entry.fill).toBe('species');
			expect(config.previewing).toBe(false);
		});

		it('commitPreview keeps the value', () => {
			const { config, entry } = createTestConfig();

			config.beginPreview('dot-test', 'fill', 'island');
			expect(entry.fill).toBe('island');

			config.commitPreview();
			expect(entry.fill).toBe('island');
			expect(config.previewing).toBe(false);
		});

		it('stacks multiple previews and reverts in order', () => {
			const { config, entry } = createTestConfig();

			config.beginPreview('dot-test', 'fill', 'island');
			config.beginPreview('dot-test', 'opacity', 0.9);
			expect(entry.fill).toBe('island');
			expect(entry.opacity).toBe(0.9);

			config.cancelPreview();
			expect(entry.fill).toBe('species');
			expect(entry.opacity).toBe(0.5);
		});

		it('ignores unregistered keys', () => {
			const { config, entry } = createTestConfig();

			config.beginPreview('dot-test', 'bogus', 'surprise');
			expect((entry as Record<string, unknown>).bogus).toBe(undefined);
			expect(config.previewing).toBe(false);
		});
	});

	describe('undo / redo', () => {
		it('checkpoint + undo restores previous state', () => {
			const { config, entry } = createTestConfig();
			expect(config.canUndo).toBe(false);

			config.checkpoint('before color change');
			config.setMarkProp('dot-test', 'fill', 'island');
			expect(entry.fill).toBe('island');
			expect(config.canUndo).toBe(true);

			config.undo();
			expect(entry.fill).toBe('species');
			expect(config.canUndo).toBe(false);
		});

		it('redo restores undone state', () => {
			const { config, entry } = createTestConfig();

			config.checkpoint();
			config.setMarkProp('dot-test', 'fill', 'island');

			config.undo();
			expect(entry.fill).toBe('species');
			expect(config.canRedo).toBe(true);

			config.redo();
			expect(entry.fill).toBe('island');
			expect(config.canRedo).toBe(false);
		});

		it('new checkpoint clears redo stack', () => {
			const { config, entry } = createTestConfig();

			config.checkpoint();
			config.setMarkProp('dot-test', 'fill', 'island');

			config.undo();
			expect(config.canRedo).toBe(true);

			config.checkpoint();
			config.setMarkProp('dot-test', 'fill', 'sex');
			expect(config.canRedo).toBe(false);
		});

		it('multiple checkpoints create undo chain', () => {
			const { config, entry } = createTestConfig();

			config.checkpoint('step 1');
			config.setMarkProp('dot-test', 'fill', 'island');

			config.checkpoint('step 2');
			config.setMarkProp('dot-test', 'fill', 'sex');
			expect(entry.fill).toBe('sex');

			config.undo();
			expect(entry.fill).toBe('island');

			config.undo();
			expect(entry.fill).toBe('species');
		});

		it('undo takes back every channel changed since the checkpoint, and keeps an earlier edit', () => {
			const { config, entry } = createTestConfig();
			config.setMarkProp('dot-test', 'fill', 'island');
			config.checkpoint();
			config.setMarkProp('dot-test', 'fill', 'sex');
			config.setMarkProp('dot-test', 'opacity', 0.9);

			config.undo();
			expect([entry.fill, entry.opacity]).toEqual(['island', 0.5]);
			config.redo();
			expect([entry.fill, entry.opacity]).toEqual(['sex', 0.9]);
		});

		it('undo takes back a chart prop, and cancelling a preview goes back to an earlier edit', () => {
			const { config, entry } = createTestConfig();
			const chart = config.registerChart({ marginLeft: () => 40 });
			config.checkpoint();
			config.setChartProp('marginLeft', 90);
			config.undo();
			expect(chart.marginLeft).toBe(40);

			config.setMarkProp('dot-test', 'fill', 'island');
			config.beginPreview('dot-test', 'fill', 'sex');
			config.beginPreview('__chart__', 'marginLeft', 60);
			config.cancelPreview();
			expect([entry.fill, chart.marginLeft]).toEqual(['island', 40]);
		});

		it('undo returns false when stack is empty', () => {
			const { config } = createTestConfig();
			expect(config.undo()).toBe(false);
		});

		it('redo returns false when stack is empty', () => {
			const { config } = createTestConfig();
			expect(config.redo()).toBe(false);
		});
	});

	describe('MarkParamSurface registration', () => {
		it('registers and retrieves a MarkParamSurface', () => {
			const { config } = createTestConfig();
			const mockSurface = { scrub: () => false } as unknown as MarkParamSurface;

			config.registerMarkParams('dot-test', mockSurface);
			expect(config.getMarkParams('dot-test')).toBe(mockSurface);
		});

		it('returns undefined for unregistered mark', () => {
			const { config } = createTestConfig();
			expect(config.getMarkParams('nonexistent')).toBeUndefined();
		});

		it('unregisters a MarkParamSurface', () => {
			const { config } = createTestConfig();
			const mockSurface = { scrub: () => false } as unknown as MarkParamSurface;

			config.registerMarkParams('dot-test', mockSurface);
			config.unregisterMarkParams('dot-test');
			expect(config.getMarkParams('dot-test')).toBeUndefined();
		});

		it('replaces existing surface on re-register', () => {
			const { config } = createTestConfig();
			const surface1 = { scrub: () => false, id: 1 } as unknown as MarkParamSurface;
			const surface2 = { scrub: () => false, id: 2 } as unknown as MarkParamSurface;

			config.registerMarkParams('dot-test', surface1);
			config.registerMarkParams('dot-test', surface2);
			expect(config.getMarkParams('dot-test')).toBe(surface2);
		});
	});

	describe('orderFor', () => {
		const two = () => {
			const config = new ChartConfig();
			config.registerMark('bars', 'rectx', {});
			config.registerMark('area', 'areax', {});
			return config;
		};

		it('is the order marks were registered in, whichever is asked for first', () => {
			const config = two();
			// The second mark's renderer is created first: its data came sooner.
			const area = config.orderFor('area');
			const bars = config.orderFor('bars');
			expect(bars).toBeLessThan(area);
		});

		it('is the same for every renderer of a mark, and when one remounts', () => {
			const config = two();
			expect(config.orderFor('area')).toBe(config.orderFor('area'));
		});

		it('is unchanged by a registration that returns the existing entry', () => {
			const config = two();
			const before = config.orderFor('bars');
			config.registerMark('bars', 'rectx', {});
			expect(config.orderFor('bars')).toBe(before);
		});

		it('gives a layer of no registered mark the next place, after the marks', () => {
			const config = two();
			const loose = config.orderFor();
			expect(loose).toBeGreaterThan(config.orderFor('area'));
			expect(config.orderFor('gone')).toBeGreaterThan(loose);
		});
	});
});

describe('choosing the mark Shift+scroll tunes', () => {
	const tunable = () =>
		({
			getParams: () => [],
			getScrubParam: () => ({ id: 'p', label: 'p', get: () => 0, set: () => {}, scrub: {} }),
			scrub: () => false,
			readout: () => null,
			bound: () => null,
			getDensityCtx: () => null,
			getDensityHost: () => null
		}) as never as MarkParamSurface;
	const untunable = () => ({ ...(tunable() as object), getScrubParam: () => null }) as never;

	function chart() {
		const config = new ChartConfig();
		for (const id of ['rects', 'line', 'dots']) config.registerMark(id, 'x', {});
		config.registerMarkParams('rects', tunable());
		config.registerMarkParams('line', untunable());
		config.registerMarkParams('dots', tunable());
		return config;
	}

	it('chooses among the tunable marks, top first by draw order, kept at the ends', () => {
		const config = chart();
		expect(config.tunableCount).toBe(2);
		expect(config.chosenMark).toBeNull();
		// None chosen: up starts at the top, down at the bottom.
		expect(config.chooseNext(-1, null)).toBe('dots');
		expect(config.chooseNext(1, null)).toBe('rects');
		expect(config.chooseNext(1, null)).toBe('rects');
		expect(config.chooseNext(-1, null)).toBe('dots');
		expect(config.chooseNext(-1, null)).toBe('dots');
	});

	it('starts from the hovered mark, and forgets one that is no longer tunable', () => {
		const config = chart();
		expect(config.chooseNext(-1, 'rects')).toBe('rects');
		config.unregisterMarkParams('rects');
		expect(config.chosenMark).toBeNull();
		config.chooseMark('dots');
		expect(config.chosenMark).toBe('dots');
		config.chooseMark(null);
		expect(config.chosenMark).toBeNull();
	});
});

describe('binnedMarkParams and singleScrubParams', () => {
	const surface = (ids: string[], scrubbable = true) =>
		({
			getParams: () =>
				ids.map((id) => ({
					id,
					label: id,
					get: () => 0,
					set: () => {},
					...(scrubbable
						? { scrub: { step: () => false, readout: () => null, bound: () => null } }
						: {})
				})),
			getScrubParam: () =>
				scrubbable && ids.length > 0
					? {
							id: ids[0],
							label: ids[0],
							get: () => 0,
							set: () => {},
							scrub: { step: () => false, readout: () => null, bound: () => null }
						}
					: null,
			scrub: () => false,
			readout: () => null,
			bound: () => null,
			getDensityCtx: () => null,
			getDensityHost: () => null
		}) as never as MarkParamSurface;

	it('finds a mark exposing bin.multiplier for chart-level fallback', () => {
		const config = new ChartConfig();
		const line = surface(['smooth.window']);
		const bars = surface(['bin.multiplier']);
		config.registerMarkParams('line', line);
		config.registerMarkParams('bars', bars);
		expect(config.binnedMarkParams()).toBe(bars);
	});

	it('names the only binned mark, and the mark a surface belongs to', () => {
		const config = new ChartConfig();
		const line = surface(['smooth.window']);
		const heat = surface(['bin.multiplier']);
		config.registerMarkParams('line', line);
		config.registerMarkParams('heat', heat);
		expect(config.soleBinnedMarkId()).toBe('heat');
		expect(config.markIdOfParams(heat)).toBe('heat');
		expect(config.markIdOfParams(surface([]))).toBeNull();
		config.registerMarkParams('heat-2', surface(['bin.multiplier']));
		expect(config.soleBinnedMarkId()).toBeNull();
	});

	it('returns null without bins', () => {
		const config = new ChartConfig();
		config.registerMarkParams('line', surface(['dots.threshold'], false));
		expect(config.binnedMarkParams()).toBeNull();
	});

	it('singleScrubParams returns the sole scrubbable mark, or null if zero or ambiguous', () => {
		const config = new ChartConfig();
		const dots = surface(['dots.threshold'], false);
		const bars = surface(['topN.n'], true);
		config.registerMarkParams('dots', dots);
		expect(config.singleScrubParams()).toBeNull();

		config.registerMarkParams('bars', bars);
		expect(config.singleScrubParams()).toBe(bars);

		config.registerMarkParams('line', surface(['smooth.window'], true));
		expect(config.singleScrubParams()).toBeNull();
	});

	it('gates getMarkParams, binnedMarkParams, and singleScrubParams on presence.interactive', () => {
		const config = new ChartConfig();
		const bars = surface(['bin.multiplier'], true);
		config.registerMarkParams('bars', bars);

		let visible = true;
		const presence = new MarkPresence({
			intent: () => visible,
			autoSync: false
		});
		presence.sync();
		const fadeRenderer = {
			setLayerAlpha: vi.fn(),
			fadeLayerTo: vi.fn()
		};
		presence.attachRenderer(fadeRenderer);
		config.registerPresence('bars', presence);

		// Visible: params and scrub routing work normally.
		expect(config.isMarkInteractive('bars')).toBe(true);
		expect(config.getMarkParams('bars')).toBe(bars);
		expect(config.binnedMarkParams()).toBe(bars);
		expect(config.singleScrubParams()).toBe(bars);

		// Fading out: mounted stays true, but interactive drops immediately so
		// Shift+scroll and palette param inspection stop targeting the outgoing mark.
		visible = false;
		presence.sync();
		expect(presence.mounted).toBe(true);
		expect(config.isMarkInteractive('bars')).toBe(false);
		expect(config.getMarkParams('bars')).toBeUndefined();
		expect(config.binnedMarkParams()).toBeNull();
		expect(config.singleScrubParams()).toBeNull();

		// Mid-fade reversal (e.g. Cmd+Z): interactive returns immediately.
		visible = true;
		presence.sync();
		expect(config.isMarkInteractive('bars')).toBe(true);
		expect(config.getMarkParams('bars')).toBe(bars);
		expect(config.binnedMarkParams()).toBe(bars);
		expect(config.singleScrubParams()).toBe(bars);

		config.unregisterPresence('bars', presence);
		presence.destroy();
	});

	it('presenceForRenderer routes derived layers to their parent mark presence', () => {
		const config = new ChartConfig();
		const presence = new MarkPresence({ intent: () => true, autoSync: false });
		presence.sync();
		config.registerPresence('line-1', presence);

		const derivedId = config.mountDerivedLayer({
			id: 'line-1:smooth',
			mark: 'line',
			parentId: 'line-1',
			props: () => ({})
		});

		expect(config.presenceFor('line-1')).toBe(presence);
		expect(config.presenceFor(derivedId)).toBeNull();
		expect(config.presenceForRenderer(derivedId)).toBe(presence);

		config.unmountDerivedLayer(derivedId);
		config.unregisterPresence('line-1', presence);
		presence.destroy();
	});
});

describe('deferred dynamic layer removal and crossfade handoffs', () => {
	function makeFadeRenderer() {
		const fades: number[] = [];
		const sets: number[] = [];
		let pendingRest: (() => void) | null = null;
		return {
			fades,
			sets,
			setLayerAlpha(v: number) {
				sets.push(v);
				pendingRest = null;
			},
			fadeLayerTo(target: number, onRest?: () => void) {
				fades.push(target);
				pendingRest = () => onRest?.();
			},
			finishFade() {
				const cb = pendingRest;
				pendingRest = null;
				cb?.();
			}
		};
	}

	function attachMarkPresence(
		config: ChartConfig,
		markId: string,
		isHidden: () => boolean,
		withRenderer = true,
		reading?: () => boolean
	) {
		const presence = new MarkPresence({
			intent: () => !isHidden() && !config.isDynamicLayerExiting(markId),
			shouldStartAtZero: () => true,
			holdAtZero: () => config.isCrossfadeIncoming(markId),
			onSettledHidden: () => config.onPresenceSettledHidden(markId),
			autoSync: false,
			reading
		});
		presence.sync();
		config.registerPresence(markId, presence);
		const renderer = makeFadeRenderer();
		if (withRenderer) presence.attachRenderer(renderer);
		return { presence, renderer };
	}

	it('keeps a removed dynamic layer mounted in mountedDynamicLayers while fading out, excludes it from exportSpec, and rescues on undo', () => {
		const config = new ChartConfig();
		config.checkpoint('add scatter');
		const dynId = config.addMark({ mark: 'dot', table: 't', x: 'a', y: 'b' }, { id: 'dyn-dot-1' });
		const entry = config.registerMark(dynId, 'dot', {
			table: () => 't',
			x: () => 'a',
			y: () => 'b',
			hidden: () => false
		});
		const { presence, renderer } = attachMarkPresence(config, dynId, () => Boolean(entry.hidden));
		renderer.finishFade();

		// Remove dynamic layer: leaves intent + exportSpec immediately, stays in mountedDynamicLayers while fading.
		config.checkpoint('remove scatter');
		expect(config.removeMark(dynId)).toBe(true);
		expect(config.dynamicLayers).toHaveLength(0);
		expect(config.mountedDynamicLayers.map((l) => l.id)).toEqual([dynId]);
		expect(config.isDynamicLayerExiting(dynId)).toBe(true);
		expect(exportSpec(config).marks).toHaveLength(0);

		presence.sync();
		expect([presence.mounted, presence.interactive]).toEqual([true, false]);
		expect(renderer.fades.at(-1)).toBe(0);

		// Mid-fade undo rescues the layer in place without unmounting.
		expect(config.undo()).toBe(true);
		expect(config.dynamicLayers.map((l) => l.id)).toEqual([dynId]);
		expect(config.isDynamicLayerExiting(dynId)).toBe(false);
		presence.sync();
		expect([presence.mounted, presence.interactive]).toEqual([true, true]);
		expect(renderer.fades.at(-1)).toBe(1);

		// Redo remove and let fade-out complete → dropped from mountedDynamicLayers.
		expect(config.redo()).toBe(true);
		presence.sync();
		renderer.finishFade();
		expect(presence.mounted).toBe(false);
		expect(config.mountedDynamicLayers).toHaveLength(0);
	});

	it('replaceMark holds outgoing at alpha 1 until incoming reports rest, then fades both together', () => {
		const config = new ChartConfig();
		const heatEntry = config.registerMark('rect-1', 'rect', {
			table: () => 't',
			x1: () => 'x1',
			x2: () => 'x2',
			y1: () => 'y1',
			y2: () => 'y2',
			hidden: () => false
		});
		const heat = attachMarkPresence(config, 'rect-1', () => Boolean(heatEntry.hidden));
		heat.renderer.finishFade();
		heat.renderer.fades.length = 0;

		config.checkpoint('to scatter');
		const scatterId = config.replaceMark('rect-1', {
			mark: 'dot',
			table: 't',
			x: 'x',
			y: 'y'
		});

		// Outgoing is held at alpha 1 (still interactive) while incoming waits.
		expect(heatEntry.hidden).toBe(true);
		expect(config.isCrossfadeIncoming(scatterId)).toBe(true);
		expect(config.hasRestListener(scatterId)).toBe(true);
		heat.presence.sync();
		expect([heat.presence.mounted, heat.presence.interactive, heat.presence.heldAtOne]).toEqual([
			true,
			true,
			true
		]);
		expect(heat.renderer.fades).toEqual([]);

		// Incoming mounts held at alpha 0 (non-interactive).
		const scatterEntry = config.registerMark(scatterId, 'dot', {
			table: () => 't',
			x: () => 'x',
			y: () => 'y',
			hidden: () => false
		});
		const scatter = attachMarkPresence(config, scatterId, () => Boolean(scatterEntry.hidden));
		expect([
			scatter.presence.mounted,
			scatter.presence.interactive,
			scatter.presence.heldAtZero
		]).toEqual([true, false, true]);
		expect(scatter.renderer.sets).toEqual([0]);
		expect(scatter.renderer.fades).toEqual([]);

		// Incoming commits and reports rest → both start fading in the same turn.
		config.notifyRest(scatterId);
		expect(config.isCrossfadeIncoming(scatterId)).toBe(false);
		expect(config.hasRestListener(scatterId)).toBe(false);
		expect([scatter.presence.interactive, heat.presence.interactive]).toEqual([true, false]);
		expect(scatter.renderer.fades).toEqual([1]);
		expect(heat.renderer.fades).toEqual([0]);

		// Complete both fades → outgoing unmounts, incoming stays live.
		scatter.renderer.finishFade();
		heat.renderer.finishFade();
		expect([scatter.presence.mounted, heat.presence.mounted]).toEqual([true, false]);

		// Undo after settle: scatter holds at alpha 1 in mountedDynamicLayers while rect-1 remounts at 0.
		scatter.renderer.fades.length = 0;
		expect(config.undo()).toBe(true);
		expect(heatEntry.hidden).toBe(false);
		expect(config.isCrossfadeIncoming('rect-1')).toBe(true);
		expect(config.mountedDynamicLayers.map((l) => l.id)).toEqual([scatterId]);
		scatter.presence.sync();
		expect([
			scatter.presence.mounted,
			scatter.presence.interactive,
			scatter.presence.heldAtOne
		]).toEqual([true, true, true]);
		expect(heat.presence.heldAtZero).toBe(true);

		// Static heatmap rests → both crossfade back; scatter unmounts on fade rest.
		const heatRenderer2 = makeFadeRenderer();
		heat.presence.attachRenderer(heatRenderer2);
		config.notifyRest('rect-1');
		expect(heatRenderer2.fades).toEqual([1]);
		expect(scatter.renderer.fades).toEqual([0]);
		scatter.renderer.finishFade();
		expect(config.mountedDynamicLayers).toHaveLength(0);
	});

	it('reversing mid-crossfade via undo skips waiting and reverses both immediately', () => {
		const config = new ChartConfig();
		const heatEntry = config.registerMark('rect-1', 'rect', {
			table: () => 't',
			hidden: () => false
		});
		const heat = attachMarkPresence(config, 'rect-1', () => Boolean(heatEntry.hidden));
		heat.renderer.finishFade();
		heat.renderer.fades.length = 0;

		config.checkpoint('to scatter');
		const scatterId = config.replaceMark('rect-1', { mark: 'dot', table: 't', x: 'x', y: 'y' });
		const scatterEntry = config.registerMark(scatterId, 'dot', {
			table: () => 't',
			hidden: () => false
		});
		const scatter = attachMarkPresence(config, scatterId, () => Boolean(scatterEntry.hidden));

		// Start the crossfade, but do NOT finish either fade.
		config.notifyRest(scatterId);
		expect(scatter.renderer.fades).toEqual([1]);
		expect(heat.renderer.fades).toEqual([0]);

		// Undo mid-fade: rect-1 still has a live renderer, so no wait — both reverse immediately.
		expect(config.undo()).toBe(true);
		expect(config.isCrossfadeIncoming('rect-1')).toBe(false);
		heat.presence.sync();
		scatter.presence.sync();
		expect(heat.renderer.fades).toEqual([0, 1]);
		expect(scatter.renderer.fades).toEqual([1, 0]);
		expect([heat.presence.interactive, scatter.presence.interactive]).toEqual([true, false]);
	});

	it('fatal problem on waiting incoming mark cancels handoff, reverts intent, and surfaces warning', () => {
		const config = new ChartConfig();
		const heatEntry = config.registerMark('rect-1', 'rect', {
			table: () => 't',
			hidden: () => false
		});
		const heat = attachMarkPresence(config, 'rect-1', () => Boolean(heatEntry.hidden));
		heat.renderer.finishFade();
		heat.renderer.fades.length = 0;

		config.checkpoint('to broken scatter');
		const badId = config.replaceMark('rect-1', {
			mark: 'dot',
			table: 't',
			x: 'missing_col',
			y: 'y'
		});
		const badEntry = config.registerMark(badId, 'dot', {
			table: () => 't',
			hidden: () => false
		});
		const bad = attachMarkPresence(config, badId, () => Boolean(badEntry.hidden), false);

		// Incoming reports fatal query error while waiting.
		config.report({
			markId: badId,
			kind: 'query',
			severity: 'fatal',
			message: 'column "missing_col" does not exist'
		});

		// Handoff cancelled, intent reverted to rect-1, outgoing never faded, warning strip reported.
		expect(config.isCrossfadeIncoming(badId)).toBe(false);
		expect(config.hasRestListener(badId)).toBe(false);
		expect(heatEntry.hidden).toBe(false);
		expect(config.dynamicLayers).toHaveLength(0);
		expect(config.mountedDynamicLayers).toHaveLength(0);
		expect([heat.presence.mounted, heat.presence.interactive, heat.presence.heldAtOne]).toEqual([
			true,
			true,
			false
		]);
		expect(heat.renderer.fades).toEqual([]);
		expect(bad.presence.mounted).toBe(false);
		expect(config.problems).toEqual([
			{
				markId: null,
				kind: 'handoff:failed',
				severity: 'warning',
				message: 'Couldn\'t switch mark: column "missing_col" does not exist'
			}
		]);
	});

	/** A static heatmap at rest, replaced by a scatter that is now waiting at alpha 0. */
	function replacedHeatmap(opts: { reading?: () => boolean } = {}) {
		const config = new ChartConfig();
		const heatEntry = config.registerMark('rect-1', 'rect', {
			table: () => 't',
			hidden: () => false
		});
		const heat = attachMarkPresence(config, 'rect-1', () => Boolean(heatEntry.hidden));
		heat.renderer.finishFade();
		heat.renderer.fades.length = 0;

		config.checkpoint('to scatter');
		const scatterId = config.replaceMark('rect-1', { mark: 'dot', table: 't', x: 'x', y: 'y' });
		const scatterEntry = config.registerMark(scatterId, 'dot', {
			table: () => 't',
			hidden: () => false
		});
		const scatter = attachMarkPresence(
			config,
			scatterId,
			() => Boolean(scatterEntry.hidden),
			true,
			opts.reading
		);
		return { config, heatEntry, heat, scatterId, scatterEntry, scatter };
	}

	it('a fatal revert takes back only the replacement: edits made while it waited stay', () => {
		const { config, heatEntry, scatterId } = replacedHeatmap();
		const lineEntry = config.registerMark('line-1', 'line', {
			table: () => 't',
			opacity: () => 1,
			hidden: () => false
		});

		// While the scatter waits: an edit to another mark, and a new layer.
		config.setMarkProp('line-1', 'opacity', 0.4);
		const textId = config.addMark({ mark: 'text', table: 't', x: 'x', y: 'y', text: 'label' });

		config.report({ markId: scatterId, kind: 'query', severity: 'fatal', message: 'boom' });

		expect(heatEntry.hidden).toBe(false);
		expect(config.dynamicLayers.map((l) => l.id)).toEqual([textId]);
		expect(lineEntry.opacity).toBe(0.4);
	});

	it('times out only when the incoming mark is not reading, then fades to it and says so until it rests', () => {
		vi.useFakeTimers();
		try {
			let reading = true;
			const { config, heat, scatterId, scatter } = replacedHeatmap({ reading: () => reading });

			// Still reading when the timeout runs out: a slow read, keep waiting.
			vi.advanceTimersByTime(HANDOFF_TIMEOUT_MS);
			expect(config.isCrossfadeIncoming(scatterId)).toBe(true);
			expect(heat.presence.heldAtOne).toBe(true);
			expect(config.problems).toEqual([]);

			// Done reading without resting: a stall. Fade to the scatter as it is.
			reading = false;
			vi.advanceTimersByTime(HANDOFF_TIMEOUT_MS);
			expect(config.isCrossfadeIncoming(scatterId)).toBe(false);
			expect(config.dynamicLayers.map((l) => l.id)).toEqual([scatterId]);
			expect(scatter.renderer.fades).toEqual([1]);
			expect(heat.renderer.fades).toEqual([0]);
			expect(config.problems.map((p) => [p.markId, p.kind, p.severity])).toEqual([
				[scatterId, 'handoff:stalled', 'warning']
			]);

			// It rests after all: the warning goes, and so does the listener.
			config.notifyRest(scatterId);
			expect(config.problems).toEqual([]);
			expect(config.hasRestListener(scatterId)).toBe(false);
		} finally {
			vi.useRealTimers();
		}
	});

	it('does not time out a handoff that rested or was cancelled', () => {
		vi.useFakeTimers();
		try {
			const { config, scatterId, scatter } = replacedHeatmap();
			config.notifyRest(scatterId);
			vi.advanceTimersByTime(HANDOFF_TIMEOUT_MS * 2);
			expect(config.problems).toEqual([]);
			expect(scatter.renderer.fades).toEqual([1]);
		} finally {
			vi.useRealTimers();
		}
	});

	it('a stalled mark that is undone before it ever registered leaves no warning or listener', () => {
		vi.useFakeTimers();
		try {
			const config = new ChartConfig();
			const heatEntry = config.registerMark('rect-1', 'rect', {
				table: () => 't',
				hidden: () => false
			});
			const heat = attachMarkPresence(config, 'rect-1', () => Boolean(heatEntry.hidden));
			heat.renderer.finishFade();
			config.checkpoint('to scatter');
			const scatterId = config.replaceMark('rect-1', { mark: 'dot', table: 't', x: 'x', y: 'y' });

			vi.advanceTimersByTime(HANDOFF_TIMEOUT_MS);
			expect(config.problems.map((p) => p.kind)).toEqual(['handoff:stalled']);
			expect(config.hasRestListener(scatterId)).toBe(true);

			expect(config.undo()).toBe(true);
			expect(config.problems).toEqual([]);
			expect(config.hasRestListener(scatterId)).toBe(false);
		} finally {
			vi.useRealTimers();
		}
	});

	it('an outgoing mark that unmounts cancels the crossfade, so its timeout never fires', () => {
		vi.useFakeTimers();
		try {
			const { config, heat, scatterId } = replacedHeatmap();
			config.unregisterPresence('rect-1', heat.presence);
			expect(config.isCrossfadeIncoming(scatterId)).toBe(false);
			vi.advanceTimersByTime(HANDOFF_TIMEOUT_MS * 2);
			expect(config.problems).toEqual([]);
		} finally {
			vi.useRealTimers();
		}
	});

	it('a fatal revert of an undo puts the undo entry back, so undo and redo stay in step', () => {
		const { config, heatEntry, heat, scatterId, scatter } = replacedHeatmap();
		config.notifyRest(scatterId);
		scatter.renderer.finishFade();
		heat.renderer.finishFade();
		expect(heat.presence.mounted).toBe(false);

		// Undo: the heatmap comes back, waiting at 0, and fails.
		expect(config.undo()).toBe(true);
		expect(config.isCrossfadeIncoming('rect-1')).toBe(true);
		expect([config.canUndo, config.canRedo]).toEqual([false, true]);
		config.report({ markId: 'rect-1', kind: 'query', severity: 'fatal', message: 'boom' });

		// The undo did not happen: the scatter stays, and the stacks say so.
		expect(heatEntry.hidden).toBe(true);
		expect(config.dynamicLayers.map((l) => l.id)).toEqual([scatterId]);
		expect([config.canUndo, config.canRedo]).toEqual([true, false]);

		// Undo again tries the same step.
		expect(config.undo()).toBe(true);
		expect(heatEntry.hidden).toBe(false);
		expect(config.dynamicLayers).toHaveLength(0);
	});

	it('a replacing layer remembers the static mark it hid, and restoring it crossfades back without a second layer', () => {
		const { config, heatEntry, heat, scatterId, scatter } = replacedHeatmap();
		expect(config.dynamicLayers[0].replacedId).toBe('rect-1');
		expect(config.replacedMarkType(scatterId)).toBe('rect');
		config.notifyRest(scatterId);
		scatter.renderer.finishFade();
		heat.renderer.finishFade();
		scatter.renderer.fades.length = 0;

		expect(config.restoreReplacedMark(scatterId, { checkpoint: 'Restore binned rects' })).toBe(
			true
		);
		expect(heatEntry.hidden).toBe(false);
		expect(config.dynamicLayers).toHaveLength(0);
		// The scatter holds at 1 until the heatmap rests, then both fade.
		expect(config.isCrossfadeIncoming('rect-1')).toBe(true);
		scatter.presence.sync();
		expect(scatter.presence.heldAtOne).toBe(true);
		const heatRenderer = { setLayerAlpha() {}, fadeLayerTo: vi.fn() };
		heat.presence.attachRenderer(heatRenderer);
		config.notifyRest('rect-1');
		expect(heatRenderer.fadeLayerTo).toHaveBeenCalledWith(1, expect.any(Function));
		expect(scatter.renderer.fades).toEqual([0]);

		// One undo step: back to the scatter.
		expect(config.undo()).toBe(true);
		expect(heatEntry.hidden).toBe(true);
		expect(config.dynamicLayers.map((l) => l.id)).toEqual([scatterId]);
	});

	it('restoring mid-fade swaps both sides at once, the outgoing first', () => {
		const { config, heat, scatterId, scatter } = replacedHeatmap();
		// The crossfade runs: the heatmap fades out, still drawn.
		config.notifyRest(scatterId);
		heat.presence.sync();
		expect([heat.presence.interactive, scatter.presence.interactive]).toEqual([false, true]);

		// No wait (the heatmap is still drawn): reconciled now, not in effect order.
		expect(config.restoreReplacedMark(scatterId)).toBe(true);
		expect(config.isCrossfadeIncoming('rect-1')).toBe(false);
		expect([heat.presence.interactive, scatter.presence.interactive]).toEqual([true, false]);
	});

	it('has nothing to restore once the replaced mark is shown by hand', () => {
		const { config, scatterId } = replacedHeatmap();
		config.setMarkHidden('rect-1', false);
		expect(config.replacedMarkType(scatterId)).toBeNull();
		expect(config.restoreReplacedMark(scatterId)).toBe(false);
	});

	it('a switch that takes its own checkpoint takes it back if it fails, unless an edit checkpointed since', () => {
		const setup = () => {
			const config = new ChartConfig();
			const heatEntry = config.registerMark('rect-1', 'rect', {
				table: () => 't',
				opacity: () => 1,
				hidden: () => false
			});
			const heat = attachMarkPresence(config, 'rect-1', () => Boolean(heatEntry.hidden));
			heat.renderer.finishFade();
			config.checkpoint('earlier edit');
			config.setMarkProp('rect-1', 'opacity', 0.5);
			expect(config.undo()).toBe(true);
			expect([config.canUndo, config.canRedo]).toEqual([false, true]);
			return config;
		};
		const fail = (config: ChartConfig, id: string) =>
			config.report({ markId: id, kind: 'query', severity: 'fatal', message: 'boom' });

		const config = setup();
		const id = config.replaceMark(
			'rect-1',
			{ mark: 'dot', table: 't', x: 'x', y: 'y' },
			{ checkpoint: 'Switch to dots' }
		);
		expect([config.canUndo, config.canRedo]).toEqual([true, false]);
		fail(config, id);
		// As if the switch was never asked for: the redo it cleared is back.
		expect([config.canUndo, config.canRedo]).toEqual([false, true]);

		const edited = setup();
		const id2 = edited.replaceMark(
			'rect-1',
			{ mark: 'dot', table: 't', x: 'x', y: 'y' },
			{ checkpoint: 'Switch to dots' }
		);
		edited.checkpoint('edit while waiting');
		edited.setMarkProp('rect-1', 'opacity', 0.3);
		fail(edited, id2);
		expect(edited.canUndo).toBe(true);
		expect(edited.undo()).toBe(true);
		expect(edited.canUndo).toBe(true);
	});

	/** A static heatmap of opacity 1 at rest, and dots laid over it, waiting at alpha 0. */
	function layeredHeatmap() {
		const config = new ChartConfig();
		const heatEntry = config.registerMark('rect-1', 'rect', {
			table: () => 't',
			opacity: () => 1,
			hidden: () => false
		});
		const heat = attachMarkPresence(config, 'rect-1', () => Boolean(heatEntry.hidden));
		heat.renderer.finishFade();
		const dotsId = config.layerMark(
			'rect-1',
			{ mark: 'dot', table: 't', x: 'x', y: 'y' },
			{ checkpoint: 'Dots on top', dim: 0.35 }
		);
		const dotsEntry = config.registerMark(dotsId, 'dot', { table: () => 't', hidden: () => false });
		const dots = attachMarkPresence(config, dotsId, () => Boolean(dotsEntry.hidden));
		return { config, heatEntry, heat, dotsId, dots };
	}

	it('lays dots over rects: they wait at 0, then fade in as the rects dim, one undo step', () => {
		const { config, heat, dotsId, dots } = layeredHeatmap();
		expect(config.layerOver('rect-1')).toBe(dotsId);
		expect(config.laidOverMarkType(dotsId)).toBe('rect');
		// Waiting: the rects stay as they are, still interactive.
		expect(dots.presence.heldAtZero).toBe(true);
		expect(config.getParam('rect-1', 'opacity', 1)).toBe(1);
		expect(heat.presence.interactive).toBe(true);

		config.notifyRest(dotsId);
		expect(dots.renderer.fades).toEqual([1]);
		expect(config.getParam('rect-1', 'opacity', 1)).toBe(0.35);
		expect(heat.presence.interactive).toBe(true);

		expect(config.undo()).toBe(true);
		expect(config.dynamicLayers).toHaveLength(0);
		expect(config.getParam('rect-1', 'opacity', 1)).toBe(1);
	});

	it('a stack is the mark and the layers over it; the one laid is chosen for Shift+scroll', () => {
		const { config, dotsId } = layeredHeatmap();
		expect(config.stackOf('rect-1')).toEqual(['rect-1', dotsId]);
		expect(config.stackOf(dotsId)).toEqual(['rect-1', dotsId]);
		// Chosen as it is laid, though not yet tunable: no surface registered here.
		expect(config.chosenMark).toBeNull();
		config.chooseMark(null);
		config.notifyRest(dotsId);
		config.removeLayer(dotsId);
		expect(config.stackOf('rect-1')).toEqual(['rect-1']);
	});

	it('a layer that fails is taken back with its checkpoint, the rects never dimmed', () => {
		const { config, dotsId } = layeredHeatmap();
		config.report({ markId: dotsId, kind: 'query', severity: 'fatal', message: 'boom' });
		expect(config.dynamicLayers).toHaveLength(0);
		expect(config.getParam('rect-1', 'opacity', 1)).toBe(1);
		expect(config.canUndo).toBe(false);
	});

	it('removing the layer leaves an opacity the app has changed since, and no dim behind it', () => {
		const { config, heatEntry, dotsId } = layeredHeatmap();
		config.notifyRest(dotsId);
		const before = heatEntry.opacity as number;
		heatEntry.opacity = 0.8;
		config.removeLayer(dotsId);
		expect(config.getParam('rect-1', 'opacity', 0.8)).toBe(0.8);
		expect(config.getParam('rect-1', 'opacity', before)).toBe(before);
	});

	it('removing the layer gives the rects back the opacity they had, one undo step', () => {
		const { config, dotsId } = layeredHeatmap();
		config.notifyRest(dotsId);
		expect(config.removeLayer(dotsId, { checkpoint: 'Remove dots' })).toBe(true);
		expect(config.dynamicLayers).toHaveLength(0);
		expect(config.layerOver('rect-1')).toBeNull();
		expect(config.getParam('rect-1', 'opacity', 1)).toBe(1);
		expect(config.undo()).toBe(true);
		expect(config.dynamicLayers.map((l) => l.id)).toEqual([dotsId]);
		expect(config.getParam('rect-1', 'opacity', 1)).toBe(0.35);
		expect(config.removeLayer('rect-1')).toBe(false);
	});

	it('does not stall waiting on mark types that do not report commit rest', () => {
		const config = new ChartConfig();
		const heatEntry = config.registerMark('rect-1', 'rect', {
			table: () => 't',
			hidden: () => false
		});
		const heat = attachMarkPresence(config, 'rect-1', () => Boolean(heatEntry.hidden));
		heat.renderer.finishFade();

		const textId = config.replaceMark('rect-1', {
			mark: 'text',
			table: 't',
			x: 'x',
			y: 'y',
			text: 'label'
		});
		expect(config.isCrossfadeIncoming(textId)).toBe(false);
		expect(config.hasRestListener(textId)).toBe(false);
		expect(heat.presence.heldAtOne).toBe(false);
	});
});

describe('params override channel', () => {
	it('is a pure read: applies while base matches, ignores when base differs, and supports undo/redo', () => {
		const { config } = createTestConfig();

		expect(config.getParam('dot-test', 'smooth.window', 0)).toBe(0);

		config.checkpoint('scrub smooth');
		config.setParam('dot-test', 'smooth.window', 12, 0);
		expect(config.getParam('dot-test', 'smooth.window', 0)).toBe(12);

		// Reading with a different authored base returns the new base without
		// mutating or corrupting the stored override (pure read).
		expect(config.getParam('dot-test', 'smooth.window', 3)).toBe(3);
		expect(config.getParam('dot-test', 'smooth.window', 0)).toBe(12);

		// Explicit undo / redo restores snapshots cleanly.
		config.setParam('dot-test', 'smooth.window', 7, 0);
		expect(config.getParam('dot-test', 'smooth.window', 0)).toBe(7);
		expect(config.undo()).toBe(true);
		expect(config.getParam('dot-test', 'smooth.window', 0)).toBe(0);
		expect(config.redo()).toBe(true);
		expect(config.getParam('dot-test', 'smooth.window', 0)).toBe(7);

		// revertMark clears param overrides too.
		config.revertMark('dot-test');
		expect(config.getParam('dot-test', 'smooth.window', 0)).toBe(0);
	});

	it('registerChart does not add a params channel to chartProps', () => {
		const config = new ChartConfig();
		const props = config.registerChart({
			marginTop: () => 30,
			binStepMultiplier: () => 1.0
		});
		expect('params' in props).toBe(false);
	});

	it('exportSpec folds topN, lod, and RollingAvgNode overrides, skips derived overlays, and never exports raw params', () => {
		const config = new ChartConfig();
		const topNTransform = topN(5, { includeOthers: true });
		config.registerMark('bar-1', 'bary', {
			table: () => 'sales',
			x: () => 'category',
			y: () => 'revenue',
			transforms: () => [topNTransform]
		});
		config.registerMark('line-1', 'line', {
			table: () => 'ts',
			x: () => 'day',
			y: () => 'value',
			lod: () => true
		});
		// Internal smoothing overlay registered beside line-1 must be omitted from export.
		config.registerMark('line-overlay', 'line', {
			table: () => 'ts',
			x: () => 'day',
			y: () => new RollingAvgNode('value', 'day', null, 9, 'trailing'),
			derived: () => true
		});
		const rolling = new RollingAvgNode('value', 'day', 'series', 3, 'centered');
		config.registerMark('line-2', 'line', {
			table: () => 'ts',
			x: () => 'day',
			y: () => rolling
		});

		config.checkpoint('scrub all');
		config.setParam('bar-1', 'topN.n', 8, 5);
		config.setParam('line-1', 'smooth.window', 9, 0);
		config.setParam('line-1', 'smooth.mode', 'trailing', 'centered');
		config.setParam('line-1', 'dots.threshold', 24, 18);
		config.setParam('line-2', 'rollingAvg.window', 6, 3);
		config.setParam('line-2', 'rollingAvg.mode', 'leading', 'centered');

		const spec = exportSpec(config);
		expect(spec.marks).toHaveLength(3);
		const [barSpec, lineSpec, rollingSpec] = spec.marks as unknown as Record<string, unknown>[];

		// Raw `params` and `derived` must never leak into exported mark specs.
		expect(barSpec.params).toBeUndefined();
		expect(lineSpec.params).toBeUndefined();
		expect(lineSpec.derived).toBeUndefined();
		expect(rollingSpec.params).toBeUndefined();

		// topN folded into transform spec without mutating shared transform.
		expect(barSpec.transforms).toEqual([{ transform: 'topN', n: 8, includeOthers: true }]);
		expect(topNTransform.spec?.n).toBe(5);

		// lod.smooth & lod.dots folded into lineSpec.lod.
		expect(lineSpec.lod).toEqual({
			smooth: { window: 9, mode: 'trailing' },
			dots: { threshold: 24 }
		});

		// RollingAvgNode folded into WindowFieldSpec with overridden frame.
		expect(rollingSpec.y).toEqual({
			window: 'avg',
			field: 'value',
			orderBy: 'day',
			partitionBy: 'series',
			frame: [0, 6]
		});

		// Undo reverts all exported specs back to authored defaults.
		expect(config.undo()).toBe(true);
		const reverted = exportSpec(config).marks as unknown as Record<string, unknown>[];
		expect(reverted).toHaveLength(3);
		expect(reverted[0].transforms).toEqual([{ transform: 'topN', n: 5, includeOthers: true }]);
		expect(reverted[1].lod).toBe(true);
		expect(reverted[2].y).toEqual({
			window: 'avg',
			field: 'value',
			orderBy: 'day',
			partitionBy: 'series',
			frame: [-3, 3]
		});
	});
});

describe('binStepMultiplier chart prop', () => {
	it('overrides, undoes, redoes, and exports when non-default', () => {
		const config = new ChartConfig();
		config.registerChart({
			marginTop: () => 30,
			marginRight: () => 50,
			marginBottom: () => 35,
			marginLeft: () => 75,
			binStepMultiplier: () => 1.0
		});

		expect(exportSpec(config).binStepMultiplier).toBeUndefined();

		config.checkpoint('adjust bins');
		config.setChartProp('binStepMultiplier', 2.5);
		expect(config.chartProps?.binStepMultiplier).toBe(2.5);
		expect(exportSpec(config).binStepMultiplier).toBe(2.5);

		expect(config.undo()).toBe(true);
		expect(config.chartProps?.binStepMultiplier).toBe(1.0);
		expect(exportSpec(config).binStepMultiplier).toBeUndefined();

		expect(config.redo()).toBe(true);
		expect(config.chartProps?.binStepMultiplier).toBe(2.5);
	});

	it('clamps out-of-range values identically across ChartScales and exportSpec', () => {
		const config = new ChartConfig();
		config.registerChart({
			marginTop: () => 30,
			marginRight: () => 50,
			marginBottom: () => 35,
			marginLeft: () => 75,
			binStepMultiplier: () => clampBinMultiplier(99)
		});
		const scales = new ChartScales({
			gpuCoordinator: {} as never,
			scaleRegistry: new ScaleRegistry(),
			layout: { chartId: 'chart-mult' } as never,
			getBinStepMultiplier: () => config.chartProps?.binStepMultiplier ?? 1.0,
			setBinStepMultiplier: (v) => config.setChartProp('binStepMultiplier', v)
		});

		expect(scales.binStepMultiplier).toBe(20);
		expect(exportSpec(config).binStepMultiplier).toBe(20);
		// At upper bound, adjusting finer returns false and changes nothing.
		expect(scales.adjustBinMultiplier(0.035)).toBe(false);
		expect(scales.binStepMultiplier).toBe(20);

		// Adjusting coarser writes back through ChartConfig (single home).
		expect(scales.adjustBinMultiplier(-0.035)).toBe(true);
		expect(config.chartProps?.binStepMultiplier).toBeCloseTo(20 * (1 - 0.035));
		expect(scales.binStepMultiplier).toBe(config.chartProps?.binStepMultiplier);

		// Out-of-range direct writes clamp too.
		scales.setBinStepMultiplier(0.001);
		expect(config.chartProps?.binStepMultiplier).toBe(0.1);
		expect(exportSpec(config).binStepMultiplier).toBe(0.1);
		expect(scales.adjustBinMultiplier(-0.035)).toBe(false);
	});
});

describe('checkpointIf', () => {
	it('pushes pre-change snapshot and clears redo only when fn returns true', () => {
		const { config, entry } = createTestConfig();

		// Make one real edit, then undo so the redo stack is non-empty.
		config.checkpoint('first');
		config.setMarkProp('dot-test', 'fill', 'island');
		expect(config.undo()).toBe(true);
		expect(entry.fill).toBe('species');
		expect(config.canUndo).toBe(false);
		expect(config.canRedo).toBe(true);

		// A no-op returns false: must not push an empty undo entry or wipe redo.
		const noop = config.checkpointIf(() => false, 'shift+scroll');
		expect(noop).toBe(false);
		expect(config.canUndo).toBe(false);
		expect(config.canRedo).toBe(true);

		// A real change returns true: captures pre-change state and clears redo.
		const changed = config.checkpointIf(() => {
			config.setMarkProp('dot-test', 'fill', 'sex');
			return true;
		}, 'shift+scroll');
		expect(changed).toBe(true);
		expect(entry.fill).toBe('sex');
		expect(config.canUndo).toBe(true);
		expect(config.canRedo).toBe(false);

		expect(config.undo()).toBe(true);
		expect(entry.fill).toBe('species');
	});
});

describe('dynamic layers and non-destructive hidden', () => {
	it('addMark, removeMark, and replaceMark manage dynamicLayers and hide static targets', () => {
		const config = new ChartConfig();
		const staticEntry = config.registerMark('dot-static', 'dot', {
			table: () => 'penguins',
			x: () => 'bill_length',
			y: () => 'bill_depth'
		});
		expect(staticEntry.hidden).toBe(false);
		expect(config.dynamicLayers).toEqual([]);

		// Add a dynamic layer
		const dynId = config.addMark({
			mark: 'line',
			table: 'penguins',
			x: 'bill_length',
			y: 'bill_depth'
		});
		expect(config.dynamicLayers).toHaveLength(1);
		expect(config.dynamicLayers[0].id).toBe(dynId);
		expect(config.dynamicLayers[0].spec.mark).toBe('line');

		// Replacing a static mark hides it and adds a dynamic replacement
		const repId = config.replaceMark('dot-static', {
			mark: 'rect',
			table: 'penguins',
			x: 'bill_length',
			y: 'bill_depth'
		});
		expect(staticEntry.hidden).toBe(true);
		expect(config.dynamicLayers).toHaveLength(2);
		expect(config.dynamicLayers[1]).toMatchObject({
			id: repId,
			spec: { mark: 'rect' }
		});

		// Replacing a dynamic mark removes it and appends the replacement
		const rep2Id = config.replaceMark(repId, {
			mark: 'barY',
			table: 'penguins',
			x: 'species',
			y: 'bill_length'
		});
		expect(config.dynamicLayers.map((l) => l.id)).toEqual([dynId, rep2Id]);

		// Removing a dynamic mark deletes it from dynamicLayers
		expect(config.removeMark(dynId)).toBe(true);
		expect(config.removeMark(dynId)).toBe(false);
		expect(config.dynamicLayers.map((l) => l.id)).toEqual([rep2Id]);
	});

	it('undo/redo restores dynamicLayers, hidden flags, and pending overrides across remount', () => {
		const config = new ChartConfig();
		const staticEntry = config.registerMark('dot-1', 'dot', {
			table: () => 'penguins',
			x: () => 'bill_length',
			y: () => 'bill_depth',
			fill: () => 'species'
		});

		config.checkpoint('hide static and add dynamic');
		config.setMarkHidden('dot-1', true);
		const dynId = config.addMark({
			mark: 'line',
			table: 'penguins',
			x: 'bill_length',
			y: 'bill_depth'
		});
		// Simulate the dynamic layer mounting and receiving an override
		const dynEntry = config.registerMark(dynId, 'line', {
			table: () => 'penguins',
			x: () => 'bill_length',
			y: () => 'bill_depth',
			stroke: () => 'species'
		});
		config.checkpoint('recolor dynamic');
		config.setMarkProp(dynId, 'stroke', 'island');
		expect(dynEntry.stroke).toBe('island');

		// Remove the dynamic layer and simulate component unmount
		config.checkpoint('remove dynamic');
		config.removeMark(dynId);
		config.unregisterMark(dynId);
		expect(config.dynamicLayers).toHaveLength(0);
		expect(config.entries.has(dynId)).toBe(false);

		// Undo removal: layer returns with same id, and pending override applies on remount
		expect(config.undo()).toBe(true);
		expect(config.dynamicLayers.map((l) => l.id)).toEqual([dynId]);
		const remounted = config.registerMark(dynId, 'line', {
			table: () => 'penguins',
			x: () => 'bill_length',
			y: () => 'bill_depth',
			stroke: () => 'species'
		});
		expect(remounted.stroke).toBe('island');

		// Undo recolor
		expect(config.undo()).toBe(true);
		expect(remounted.stroke).toBe('species');

		// Undo hide + add
		expect(config.undo()).toBe(true);
		expect(staticEntry.hidden).toBe(false);
		expect(config.dynamicLayers).toHaveLength(0);

		// Redo brings back hidden static mark and dynamic layer
		expect(config.redo()).toBe(true);
		expect(staticEntry.hidden).toBe(true);
		expect(config.dynamicLayers.map((l) => l.id)).toEqual([dynId]);
	});

	it('exportSpec skips hidden marks and never leaks hidden; derived dynamic layers are skipped too', () => {
		const config = new ChartConfig();
		config.registerMark('dot-1', 'dot', {
			table: () => 'penguins',
			x: () => 'bill_length',
			y: () => 'bill_depth'
		});
		config.registerMark('dot-2', 'dot', {
			table: () => 'penguins',
			x: () => 'flipper_length',
			y: () => 'body_mass'
		});
		const derivedId = config.mountDerivedLayer({
			mark: 'line',
			parentId: 'dot-1',
			props: () => ({ table: 'penguins', x: 'bill_length', y: 'bill_depth' })
		});
		const derivedEntry = config.registerMark(derivedId, 'line', {
			table: () => 'penguins',
			x: () => 'bill_length',
			y: () => 'bill_depth'
		});
		expect(derivedEntry.derived).toBe(true);

		expect(exportSpec(config).marks).toHaveLength(2);
		for (const m of exportSpec(config).marks as unknown as Record<string, unknown>[]) {
			expect(m.hidden).toBeUndefined();
		}

		config.checkpoint('hide dot-1');
		config.setMarkHidden('dot-1', true);
		const afterHide = exportSpec(config).marks as unknown as Record<string, unknown>[];
		expect(afterHide).toHaveLength(1);
		expect(afterHide[0].x).toBe('flipper_length');
		expect(afterHide[0].hidden).toBeUndefined();

		expect(config.undo()).toBe(true);
		expect(exportSpec(config).marks).toHaveLength(2);
	});

	it('a layer comes back with its override only over the prop it was set over, and hidden if it was', () => {
		for (const [stroke, want] of [
			['species', 'island'],
			['sex', 'sex']
		]) {
			const config = new ChartConfig();
			const spec = { mark: 'line', table: 'penguins', x: 'bill_length', y: 'bill_depth' } as const;
			const id = config.addMark(spec);
			const getters = { table: () => 'penguins', hidden: () => false };
			config.registerMark(id, 'line', { ...getters, stroke: () => 'species' });
			config.setMarkProp(id, 'stroke', 'island');
			config.setMarkHidden(id, true);
			config.checkpoint('remove');
			config.removeMark(id);
			config.unregisterMark(id);
			config.undo();

			const back = config.registerMark(id, 'line', { ...getters, stroke: () => stroke });
			expect([back.stroke, back.hidden]).toEqual([want, true]);
			expect(config.entrance.canEnter).toBe(true);
		}
	});

	it('initially hidden marks do not hold the chart entrance gate', () => {
		const config = new ChartConfig();
		config.registerMark('hidden-dot', 'dot', {
			table: () => 'penguins',
			x: () => 'bill_length',
			y: () => 'bill_depth',
			hidden: () => true
		});
		expect(config.entrance.canEnter).toBe(true);

		config.registerMark('visible-dot', 'dot', {
			table: () => 'penguins',
			x: () => 'bill_length',
			y: () => 'bill_depth',
			hidden: () => false
		});
		expect(config.entrance.canEnter).toBe(false);
	});

	it('preserves draw order when a dynamic layer unmounts and remounts via undo', () => {
		const config = new ChartConfig();
		const firstId = config.addMark({
			mark: 'line',
			table: 'penguins',
			x: 'bill_length',
			y: 'bill_depth'
		});
		config.registerMark(firstId, 'line', { table: () => 'penguins' });
		config.registerMark('top-dot', 'dot', { table: () => 'penguins' });

		const originalOrder = config.orderFor(firstId);
		const topOrder = config.orderFor('top-dot');
		expect(originalOrder).toBeLessThan(topOrder);

		// Remove and unmount the dynamic layer, then undo and remount it.
		config.checkpoint('remove first');
		config.removeMark(firstId);
		config.unregisterMark(firstId);

		expect(config.undo()).toBe(true);
		config.registerMark(firstId, 'line', { table: () => 'penguins' });
		expect(config.orderFor(firstId)).toBe(originalOrder);
		expect(config.orderFor(firstId)).toBeLessThan(topOrder);
	});

	it('createDynamicLayerResolver preserves resolved prop and transform identities for unchanged layers', () => {
		const config = new ChartConfig();
		const resolve = createDynamicLayerResolver();

		config.addMark({
			mark: 'barY',
			table: 'sales',
			x: 'category',
			y: { aggregate: 'sum', field: 'revenue' },
			transforms: [{ transform: 'topN', n: 5 }]
		});
		const [firstBefore] = config.dynamicLayers.map(resolve);

		// Adding a second layer changes the dynamicLayers array; the first layer's
		// resolved entry, expression nodes, and transform array must keep identity.
		const secondId = config.addMark({
			mark: 'line',
			table: 'sales',
			x: 'category',
			y: 'revenue'
		});
		const [firstAfterAdd, secondResolved] = config.dynamicLayers.map(resolve);
		expect(firstAfterAdd).toBe(firstBefore);
		expect(firstAfterAdd.props.y).toBe(firstBefore.props.y);
		expect(firstAfterAdd.props.transforms).toBe(firstBefore.props.transforms);
		expect(secondResolved.id).toBe(secondId);

		// Removing the second layer still preserves the first layer's identity.
		config.removeMark(secondId);
		const [firstAfterRemove] = config.dynamicLayers.map(resolve);
		expect(firstAfterRemove).toBe(firstBefore);
	});

	it('mountDerivedLayer/unmountDerivedLayer manage handoff layers outside user undo and export', () => {
		const config = new ChartConfig();
		config.registerMark('line-1', 'line', {
			table: () => 'stocks',
			x: () => 'date',
			y: () => 'close',
			lod: () => true
		});

		let restCalls = 0;
		config.checkpoint('scrub smooth');
		config.setParam('line-1', 'smooth.window', 5, 0);

		const derivedId = config.mountDerivedLayer({
			id: 'line-1:smooth',
			mark: 'line',
			parentId: 'line-1',
			props: () => ({ table: 'stocks', x: 'date', y: 'close', tooltip: false, lod: false }),
			onRest: () => {
				restCalls++;
			}
		});
		expect(derivedId).toBe('line-1:smooth');
		expect(config.isDerivedLayer(derivedId)).toBe(true);
		expect(config.derivedLayers).toHaveLength(1);
		expect(config.hasRestListener(derivedId)).toBe(true);

		// Mounting the derived mark sets entry.derived, skips entrance hold, and omits from exportSpec.
		const derivedEntry = config.registerMark(derivedId, 'line', {
			table: () => 'stocks',
			x: () => 'date',
			y: () => 'close'
		});
		expect(derivedEntry.derived).toBe(true);
		expect(exportSpec(config).marks).toHaveLength(1);

		// Rest notifications route to the handoff callback.
		config.notifyRest(derivedId);
		expect(restCalls).toBe(1);

		// Undoing the user's param edit reverts smooth.window to 0 WITHOUT yanking the
		// derived layer mid-handoff (so MarkHandoff can collapse it cleanly).
		expect(config.undo()).toBe(true);
		expect(config.getParam('line-1', 'smooth.window', 0)).toBe(0);
		expect(config.derivedLayers).toHaveLength(1);

		// Mounting with the same id replaces rather than duplicating.
		config.mountDerivedLayer({
			id: derivedId,
			mark: 'line',
			parentId: 'line-1',
			props: () => ({ table: 'stocks', x: 'date', y: 'open' })
		});
		expect(config.derivedLayers).toHaveLength(1);
		expect(config.hasRestListener(derivedId)).toBe(false);

		// Unmounting removes the derived layer and clears its rest listener.
		expect(config.unmountDerivedLayer(derivedId)).toBe(true);
		expect(config.unmountDerivedLayer(derivedId)).toBe(false);
		expect(config.derivedLayers).toHaveLength(0);
		expect(config.isDerivedLayer(derivedId)).toBe(false);
	});

	it('preserves param overrides and updates markParams across hide/show', () => {
		const config = new ChartConfig();
		const entry = config.registerMark('line-1', 'line', {
			table: () => 'stocks',
			x: () => 'date',
			y: () => 'close',
			lod: () => true
		});
		const surface1 = {
			getParams: () => [],
			getScrubParam: () => null,
			scrub: () => false,
			readout: () => null,
			bound: () => null,
			getDensityCtx: () => null,
			getDensityHost: () => null,
			getDiagnostics: () => ({})
		};
		const surface2 = { ...surface1 };

		config.registerMarkParams('line-1', surface1);
		config.setParam('line-1', 'smooth.window', 12, 0);

		config.setMarkHidden('line-1', true);
		config.unregisterMarkParams('line-1');
		expect(entry.hidden).toBe(true);
		expect(config.getMarkParams('line-1')).toBeUndefined();
		expect(config.getParam('line-1', 'smooth.window', 0)).toBe(12);

		config.setMarkHidden('line-1', false);
		config.registerMarkParams('line-1', surface2);
		expect(entry.hidden).toBe(false);
		expect(config.getMarkParams('line-1')).toBe(surface2);
		expect(config.getParam('line-1', 'smooth.window', 0)).toBe(12);
	});
});
