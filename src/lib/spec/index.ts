/**
 * Fjader Spec API — render charts from JSON specs.
 *
 * Usage:
 *   import { Fjader } from '@fjader/svelte';
 *
 *   const handle = await Fjader.render(element, {
 *     data: { penguins: { url: 'penguins.parquet', type: 'parquet' } },
 *     plot: {
 *       width: 600, height: 400,
 *       marks: [{ mark: 'dot', table: 'penguins', x: 'bill_length_mm', y: 'bill_depth_mm' }]
 *     }
 *   });
 *
 *   handle.destroy(); // cleanup
 */

import { mount, unmount } from 'svelte';
import { ScaleRegistry } from '$lib/scales/ScaleRegistry.svelte';
import { GPUCoordinator } from '$lib/gpu/GPUCoordinator.svelte';
import { createQueryServices } from '$lib/query-engine';
import { getOrCreateQueryEngine, loadData } from './LazyQueryEngine';
import LayoutFromSpec from './LayoutFromSpec.svelte';
import type { FjaderSpec, RenderOptions, FjaderHandle } from './types';

/**
 * Render a Fjader chart from a JSON spec into a target DOM element.
 *
 * The QueryEngine (DuckDB-WASM) is lazily created as a singleton —
 * multiple render() calls share it. ScaleRegistry and GPUCoordinator are
 * per-call so each chart group gets independent scale/GPU state.
 */
export async function render(
	target: HTMLElement,
	spec: FjaderSpec,
	options: RenderOptions = {}
): Promise<FjaderHandle> {
	// 1. Lazy-create or reuse QueryEngine
	const queryEngine = await getOrCreateQueryEngine(options.queryEngine);

	// 2. Load data tables (idempotent)
	if (spec.data) {
		await loadData(queryEngine, spec.data, options.baseUrl);
	}

	// 3. Create per-render Fjader services
	const scaleRegistry = new ScaleRegistry(spec.theme);
	// The theme's font for everything the spec lays out, titles and legends included.
	if (spec.theme?.font) target.style.setProperty('--fjader-font', spec.theme.font);
	const gpuCoordinator = new GPUCoordinator({ msaaSampleCount: 4 });

	// Wire bidirectional references
	gpuCoordinator.setScaleRegistry(scaleRegistry);
	scaleRegistry.setGPUCoordinator(gpuCoordinator);

	// Initialize GPU (async — waits for WebGPU adapter/device)
	if (typeof window !== 'undefined') {
		await gpuCoordinator.initialize();
	}

	// 4. Build context map — injected into Svelte mount() so child components
	//    find these via getContext() calls (same keys as initFjader())
	const { filterGroups } = createQueryServices(queryEngine);
	gpuCoordinator.setFilterGroups(filterGroups);
	const context = new Map<string, unknown>();
	context.set('query-engine', queryEngine);
	context.set('filter-groups', filterGroups);
	context.set('gpu-coordinator', gpuCoordinator);
	context.set('scale-registry', scaleRegistry);

	// 5. Mount the Svelte component tree
	const component = mount(LayoutFromSpec, {
		target,
		props: { spec },
		context
	});

	// 6. Return handle for cleanup
	return {
		destroy() {
			unmount(component);
			gpuCoordinator.destroy();
		}
	};
}

export const Fjader = { render };

// Re-export spec export
export { exportSpec, exportSpecJSON } from './export';

// Re-export types
export type { FjaderSpec, FjaderHandle, RenderOptions } from './types';
export type { MarkSpec, PlotSpec, DataSpec, TransformSpec, FieldSpec } from './types';
