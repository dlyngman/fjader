import { describe, it, expect } from 'vitest';
import { ChartConfig } from './ChartConfig.svelte';
import { ChartScales } from '$lib/scales/ChartScales.svelte';
import { ScaleRegistry } from '$lib/scales/ScaleRegistry.svelte';
import { clampBinMultiplier } from '$lib/lod/bin-multiplier';
import { exportSpec } from '$lib/spec/export';
import type { MarkLODSurface } from '$lib/lod/rung-types';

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

		it('undo returns false when stack is empty', () => {
			const { config } = createTestConfig();
			expect(config.undo()).toBe(false);
		});

		it('redo returns false when stack is empty', () => {
			const { config } = createTestConfig();
			expect(config.redo()).toBe(false);
		});
	});

	describe('MarkLODSurface registration', () => {
		it('registers and retrieves a MarkLODSurface', () => {
			const { config } = createTestConfig();
			const mockSurface = { adjustResolution: () => {} } as unknown as MarkLODSurface;

			config.registerMarkLOD('dot-test', mockSurface);
			expect(config.getMarkLOD('dot-test')).toBe(mockSurface);
		});

		it('returns undefined for unregistered mark', () => {
			const { config } = createTestConfig();
			expect(config.getMarkLOD('nonexistent')).toBeUndefined();
		});

		it('unregisters a MarkLODSurface', () => {
			const { config } = createTestConfig();
			const mockSurface = { adjustResolution: () => {} } as unknown as MarkLODSurface;

			config.registerMarkLOD('dot-test', mockSurface);
			config.unregisterMarkLOD('dot-test');
			expect(config.getMarkLOD('dot-test')).toBeUndefined();
		});

		it('replaces existing surface on re-register', () => {
			const { config } = createTestConfig();
			const surface1 = { adjustResolution: () => {}, id: 1 } as unknown as MarkLODSurface;
			const surface2 = { adjustResolution: () => {}, id: 2 } as unknown as MarkLODSurface;

			config.registerMarkLOD('dot-test', surface1);
			config.registerMarkLOD('dot-test', surface2);
			expect(config.getMarkLOD('dot-test')).toBe(surface2);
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

describe('binnedMarkLOD', () => {
	const surface = (...names: string[]) =>
		({
			adjustResolution: () => false,
			getRungs: () => names.map((name) => ({ name, destroyed: false })),
			getDensityCtx: () => null,
			getDensityHost: () => null
		}) as never as MarkLODSurface;

	it('a mark with bins, for a Shift+scroll over no mark the chart knows', () => {
		const config = new ChartConfig();
		const line = surface('dots', 'smooth');
		const bars = surface('bins');
		config.registerMarkLOD('line', line);
		config.registerMarkLOD('bars', bars);
		expect(config.binnedMarkLOD()).toBe(bars);
	});

	it('none without bins', () => {
		const config = new ChartConfig();
		config.registerMarkLOD('line', surface('dots'));
		expect(config.binnedMarkLOD()).toBeNull();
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
