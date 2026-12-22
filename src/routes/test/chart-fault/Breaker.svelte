<script lang="ts" module>
	/** Where the chart is made to throw: in its render pass, or in the frame's shared placement pass. */
	export type Break = 'draw' | 'placement' | 'once';
</script>

<script lang="ts">
	import { getContext, onDestroy } from 'svelte';
	import { getGPUContext } from '$lib/gpu';
	import type { ChartContext } from '$lib/types';

	interface Props {
		onready: (breaker: { fail(how: Break): void; repair(): void }) => void;
	}
	const { onready }: Props = $props();

	const gpu = getGPUContext();
	const { chartId } = getContext<ChartContext>('chart');
	const key = 'chart-fault-placement';
	let layer: { remove(): void } | null = null;

	function repair() {
		layer?.remove();
		layer = null;
		gpu.removePlacement(key);
		gpu.rebuildRenderPlan(chartId);
	}

	function fail(how: Break) {
		repair();
		if (how === 'draw') {
			// Not a pipeline: the browser itself throws, in the chart's open pass.
			layer = gpu.registerLayer(chartId, {
				markType: 'broken',
				zIndex: 100,
				msaa: 'any',
				draw: () => {},
				renderer: { pipeline: {} as GPURenderPipeline, perDataBindGroup: {} as GPUBindGroup }
			});
			return;
		}
		let threw = false;
		gpu.registerPlacement(key, chartId, (open) => {
			if (how === 'once' && threw) return;
			threw = true;
			open();
			throw new Error('thrown on purpose, in placement');
		});
		gpu.invalidateChart(chartId);
	}

	onready({ fail, repair });
	onDestroy(repair);
</script>
