<script lang="ts">
	import { UNIFORM_BYTES } from './uniform-sizes';
	import { getContext, onMount, onDestroy, untrack } from 'svelte';
	import { RendererHost } from './RendererHost.svelte';
	import type { RendererCommit } from './BaseGPURenderer.svelte';
	import { getGPUContext } from '$lib/gpu';
	import { AXIS_BINDINGS as BINDINGS, axisDefinition, axisShader } from './axis-shader';
	import type { ChartContext, WebGPUCanvasContext } from '$lib/types';
	import type { AxisTitle } from '../axes/axis-spec';

	/**
	 * One axis, drawn on the GPU in the chart's margins (a `cell`-space layer):
	 * its tick marks, its tick labels from the chart's text atlas, and its title.
	 * One instanced draw: instances [0, n) are the marks, [n, 2n) the labels,
	 * 2n the title.
	 *
	 * A tick is placed as the grid places its line (GridLine): as a value through
	 * the axis's own scale code, so a pan moves it with nothing written; as a
	 * fraction of the plot while the axis crossfades, so a set stays where its
	 * own domain put it; and on a band axis as a category id through the slot
	 * table, so a reorder moves the labels with their bars, on the GPU.
	 *
	 * Per tick, written when the axis changes (GpuAxis): its position, its
	 * opacity, its label's atlas slot, and the sub-band it names, if any: such
	 * a tick is a label alone, centred under the sub-band on the GPU. No DOM, no per-tick work on the main
	 * thread beyond those numbers.
	 */

	interface Props {
		axis: 'x' | 'y';
		/**
		 * Four floats per tick: position, opacity, label slot (−1 none), and the
		 * sub-band of its band it names, −1 for a tick of the axis, or −2 for a
		 * label alone in a second row, under the tick at its position. One held off
		 * its tick while the axis moves (period-hold.ts) is followed by where: its
		 * anchor, its cap, whether its period begins at the tick, and −3.
		 */
		ticks: Float32Array;
		count: number;
		/** Whether positions are fractions of the plot (a crossfade) rather than values. */
		plotSpace: boolean;
		/**
		 * What the tick values are counted from, on a time scale (GpuAxis's own
		 * origin near the view): committed as the layer's origin on its axis, so
		 * it is drawn through the scale's params counted from it, exact at any
		 * depth. Null or absent: none said, drawn through the chart's params.
		 */
		origin?: number | null;
		title: AxisTitle | null;
		/** How many sub-bands each band is split in, where ticks name them. */
		subBandCount?: number;
		/** CSS pixels the axis's own labels move out, past the row naming the sub-bands. */
		outerShift?: number;
		/** How far held labels have gone from where they were held to their ticks, 0 to 1. */
		glide?: number;
		color: [number, number, number, number];
		/** CSS pixels. */
		tickLength?: number;
		/** CSS pixels from the axis line to the near edge of a tick label. */
		labelGap?: number;
		lineWidth?: number;
		version?: number;
		/**
		 * The layer's alpha before its first draw, read once (a handoff's
		 * incoming axis starts at 0). Default 1.
		 */
		fadeFrom?: number;
		/** The alpha the layer fades to (BaseGPURenderer.fadeLayerTo). Default 1. */
		fadeTo?: number;
		/** Called once a fade to 0 has settled: the axis is gone. */
		onFaded?: () => void;
	}

	let {
		axis,
		ticks,
		count,
		plotSpace,
		origin = null,
		title,
		subBandCount = 0,
		outerShift = 0,
		glide = 0,
		color,
		tickLength = 5,
		labelGap = 8,
		lineWidth = 1,
		version = 0,
		fadeFrom = 1,
		fadeTo = 1,
		onFaded
	}: Props = $props();

	/** Above the marks, below labels on them (BoxLabels): the margins are the axes'. */
	const AXIS_Z_INDEX = 900;

	const chartContext = getContext<ChartContext>('chart');
	const webGPUContext = getContext<WebGPUCanvasContext>('webgpu-canvas');
	const gpuCoordinator = getGPUContext();

	const host = new RendererHost({
		markType: `axis-${axis}`,
		webGPUContext,
		gpuCoordinator,
		chartContext,
		zIndex: AXIS_Z_INDEX,
		space: 'cell',
		label: `Axis (${axis})`,
		// After the eight fields: the renderer eases it (fadeLayerTo) and writes it back.
		layerAlpha: { binding: BINDINGS.CONSTANTS, offset: 48 },
		initialLayerAlpha: untrack(() => fadeFrom)
	});
	// The layer fades to `fadeTo` on the renderer's own clock; a fade to 0 says so
	// when settled, if anyone asks. Whether someone asks is tracked, not the
	// callback (a new arrow on every render of the parent): a layer frozen while
	// already at 0 (it never faded in) is told again, and settles at once.
	$effect(() => {
		const r = renderer;
		const target = fadeTo;
		const asked = !!onFaded;
		if (!r) return;
		untrack(() => r.fadeLayerTo(target, target === 0 && asked ? () => onFaded?.() : undefined));
	});
	const renderer = $derived(host.renderer);
	const initializationError = $derived(host.error);
	let quadBuffer: GPUBuffer;

	const shaderCode = axisShader(axis);
	const rendererDefinition = axisDefinition(axis);

	const dataBindingConfig = [
		{ binding: BINDINGS.TICKS, type: 'read-only-storage', visibility: GPUShaderStage.VERTEX },
		{
			binding: BINDINGS.CONSTANTS,
			type: 'uniform',
			visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT
		}
	];

	const vertexBufferLayout: GPUVertexBufferLayout[] = [
		{
			arrayStride: 2 * 4,
			attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x2' as GPUVertexFormat }]
		}
	];

	// The ticks and the constants as ONE commit, made of reused parts: the ticks
	// change every frame of a pan, so the commit, its columns and the constants'
	// bytes are kept, and only refilled. The renderer skips what it already
	// holds: a uniform by its bytes, a column by its array AND its version. The
	// ticks need the version: GpuAxis double-buffers them, refilling the back
	// array in place, and two updates within one frame hand back the array the
	// GPU holds with other values (the second commit replaces the first before
	// the flush). No count: the layer draws its own.
	const constantsBuffer = new ArrayBuffer(UNIFORM_BYTES.axisConstants);
	const constantsView = new DataView(constantsBuffer);
	const constantsBytes = new Uint8Array(constantsBuffer);
	const tickColumn: [number, Float32Array, number] = [BINDINGS.TICKS, new Float32Array(0), 0];
	const WITH_TICKS: RendererCommit['columns'] = [tickColumn];
	const NO_TICKS: RendererCommit['columns'] = [];
	const axisCommit: RendererCommit = {
		binning: null,
		morphed: null,
		columns: NO_TICKS,
		uniforms: [[BINDINGS.CONSTANTS, constantsBytes]]
	};
	$effect(() => {
		if (!renderer?.resourcesCreated) return;
		void version;
		const view = constantsView;
		const LE = true;
		for (let k = 0; k < 4; k++) view.setFloat32(k * 4, color[k], LE);
		view.setUint32(16, count, LE);
		view.setUint32(20, plotSpace ? 1 : 0, LE);
		view.setFloat32(24, title ? title.slot : -1, LE);
		view.setUint32(28, title ? title.mode : 0, LE);
		view.setFloat32(32, tickLength, LE);
		view.setFloat32(36, labelGap, LE);
		view.setFloat32(40, title ? title.offset : 0, LE);
		view.setFloat32(44, lineWidth, LE);
		view.setFloat32(52, subBandCount, LE);
		view.setFloat32(56, outerShift, LE);
		view.setFloat32(60, glide, LE);
		// The renderer writes its eased value back over this (fadeLayerTo).
		view.setFloat32(48, 1, LE);
		if (count > 0) {
			tickColumn[1] = ticks;
			// A new version each commit of ticks: their array may be the one the GPU
			// holds, refilled.
			tickColumn[2]++;
			axisCommit.columns = WITH_TICKS;
		} else {
			axisCommit.columns = NO_TICKS;
		}
		// The ticks' origin, in the same commit as the ticks it counts them from.
		axisCommit.originX = origin !== null && axis === 'x' ? origin : undefined;
		axisCommit.originY = origin !== null && axis === 'y' ? origin : undefined;
		renderer.commit(axisCommit);
	});

	const corners = new Float32Array([0, 0, 1, 0, 0, 1, 1, 0, 1, 1, 0, 1]);

	function draw(pass: GPURenderPassEncoder) {
		if (!quadBuffer) return;
		pass.setVertexBuffer(0, quadBuffer);
		// Every tick's mark and label, and the title.
		pass.draw(6, 2 * count + 1);
	}

	onMount(() =>
		host.mount({
			init: {
				markShaderCode: shaderCode,
				vertexBufferLayout,
				dataBindingConfig,
				rendererDefinition
			},
			async ready(r) {
				const device = webGPUContext.getDevice()!;
				quadBuffer = device.createBuffer({
					size: corners.byteLength,
					usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
					label: `axis-${axis}-geometry`
				});
				device.queue.writeBuffer(quadBuffer, 0, corners);
				r.registerLayer(draw);
			}
		})
	);

	onDestroy(() => {
		quadBuffer?.destroy();
		renderer?.destroy();
	});
</script>

{#if initializationError}
	<div class="axis-error">{initializationError}</div>
{/if}
