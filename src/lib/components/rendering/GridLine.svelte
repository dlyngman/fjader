<script lang="ts">
	import { UNIFORM_BYTES } from './uniform-sizes';
	import { getContext, onMount, onDestroy, untrack } from 'svelte';
	import { RendererHost } from './RendererHost.svelte';
	import type { RendererCommit } from './BaseGPURenderer.svelte';
	import { getGPUContext } from '$lib/gpu';
	import type { ChartContext, WebGPUCanvasContext } from '$lib/types';

	// Full-span grid lines along one axis: vertical lines at x positions, or
	// horizontal lines at y positions. Binds only that axis's scale.
	function rendererDefinitionFor(axis: 'x' | 'y') {
		return axis === 'x'
			? {
					x: { concept: 'position', channels: ['x'] },
					y: null,
					placeholders: { x: '{{X_AXIS_LOGIC}}' }
				}
			: {
					x: null,
					y: { concept: 'position', channels: ['y'] },
					placeholders: { y: '{{Y_AXIS_LOGIC}}' }
				};
	}

	const BINDINGS = {
		POSITIONS: 0,
		ALPHA: 1,
		CONSTANTS: 6
	};

	const UNIFORM_OFFSETS = {
		LINE_WIDTH: 0,
		/** u32: 1 when `positions` are fractions along the plot (`space: 'plot'`). */
		PLOT_SPACE: 4,
		/** f32: the layer's presence alpha (BaseGPURenderer.fadeLayerTo), written back by the renderer. */
		LAYER_ALPHA: 8,
		// 12: padding
		COLOR: 16
	};

	interface Props {
		/** Which axis the lines mark: vertical lines for x, horizontal for y. Fixed at creation. */
		axis: 'x' | 'y';
		positions: Float32Array;
		/**
		 * Per-line opacity, 0..1. On a band axis the lines are every id in the
		 * dim and this is 1 for the displayed ones, so a line fades in and out
		 * with its category — morphed on the GPU on the band axis's clock, the
		 * way a bar's height is. Omitted, every line is fully drawn.
		 */
		alpha?: Float32Array | null;
		/**
		 * The band layout whose first opacity write lands without morphing, or 0
		 * (a layout that landed at once; see BandScaleState.slotsLandedLayout).
		 */
		landsFor?: number;
		/** The band axis these lines belong to, when `alpha` should morph. */
		bandAxis?: 'x' | 'y' | null;
		/**
		 * What `positions` are: values on the axis's scale (default), placed
		 * through it on the GPU, or fractions along the plot (`'plot'`: 0 at the
		 * domain's min, 1 at its max), placed at fixed pixels whatever the domain
		 * does. A crossfading axis's lines stay where their own set put them, so
		 * they go as fractions: as values they would be converted under the domain
		 * of one frame and drawn under the next, trailing a tween.
		 */
		space?: 'value' | 'plot';
		/**
		 * What `positions` are counted from on a time scale (a grid's or a
		 * constant rule's own origin): committed as the layer's origin on its
		 * axis, so the lines are drawn through the scale's params counted from
		 * it, exact at any depth. Null or absent: none said, drawn through the
		 * chart's params.
		 */
		origin?: number | null;
		color?: [number, number, number, number];
		lineWidth?: number;
		zIndex?: number;
		/**
		 * The layer's alpha before its first draw, read once (a handoff's
		 * incoming lines start at 0). Default 1.
		 */
		fadeFrom?: number;
		/** The alpha the layer fades to (BaseGPURenderer.fadeLayerTo). Default 1. */
		fadeTo?: number;
		/** Called once a fade to 0 has settled: the lines are gone. */
		onFaded?: () => void;
	}

	let {
		axis,
		positions,
		alpha = null,
		landsFor = 0,
		bandAxis = null,
		space = 'value',
		origin = null,
		color = [0.8, 0.8, 0.8, 0.3],
		lineWidth = 1,
		zIndex = -10,
		fadeFrom = 1,
		fadeTo = 1,
		onFaded
	}: Props = $props();

	const chartContext = getContext<ChartContext>('chart');
	const webGPUContext = getContext<WebGPUCanvasContext>('webgpu-canvas');
	const gpuCoordinator = getGPUContext();
	const faceted = !!chartContext.fx;

	const host = new RendererHost({
		markType: `grid-line-${axis}`,
		webGPUContext,
		gpuCoordinator,
		chartContext,
		zIndex,
		label: `Grid line (${axis})`,
		layerAlpha: { binding: BINDINGS.CONSTANTS, offset: UNIFORM_OFFSETS.LAYER_ALPHA },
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
	let lineGeometryBuffer: GPUBuffer;

	/**
	 * The two orientations differ only in which coordinate is scaled and which
	 * spans the plot; everything else is shared.
	 */
	function shaderFor(axis: 'x' | 'y'): string {
		const placement =
			axis === 'x'
				? `
      let x = positions[instanceIdx];
      {{X_AXIS_LOGIC}}
      // In plot space x is a fraction along the plot, at fixed pixels.
      let plotX = frameUniforms.rangeMin.x + x * (frameUniforms.rangeMax.x - frameUniforms.rangeMin.x);
      let lineX = select(scaledX, plotX, ruleConstants.plotSpace != 0u);
      // Vertical: fixed x, spanning the full height.
      let screenY = mix(0.0, frameUniforms.resolution.y, lineVertex.y);
      let offsetX = (lineVertex.x - 0.5) * 2.0 * halfWidth;
      let worldPos = vec2<f32>(lineX + offsetX, screenY);`
				: `
      let y = positions[instanceIdx];
      {{Y_AXIS_LOGIC}}
      // In plot space y is a fraction along the plot (0 at the bottom), at fixed pixels.
      let plotY = frameUniforms.rangeMax.y - y * (frameUniforms.rangeMax.y - frameUniforms.rangeMin.y);
      let lineY = select(scaledY, plotY, ruleConstants.plotSpace != 0u);
      // Horizontal: fixed y, spanning the full width.
      let screenX = mix(0.0, frameUniforms.resolution.x, lineVertex.x);
      let offsetY = (lineVertex.y - 0.5) * 2.0 * halfWidth;
      let worldPos = vec2<f32>(screenX, lineY + offsetY);`;
		return `
    struct RuleConstants {
      lineWidth: f32,
      plotSpace: u32,
      layerAlpha: f32,
      _pad2: u32,
      color: vec4<f32>,
    };
    @group(1) @binding(6) var<uniform> ruleConstants: RuleConstants;

    @group(1) @binding(0) var<storage, read> positions: array<f32>;
    @group(1) @binding(1) var<storage, read> alphaValues: array<f32>;

    struct VertexOutput {
      @builtin(position) position: vec4<f32>,
      @location(0) color: vec4<f32>,
    };

    @vertex
    fn vertexMain(
      @location(0) lineVertex: vec2<f32>,
      @builtin(instance_index) instanceIdx: u32,
    ) -> VertexOutput {
      // Rendered as a thin quad.
      let halfWidth = ruleConstants.lineWidth * 0.5 * frameUniforms.devicePixelRatio;
${placement}

      let normalizedPos = (worldPos / frameUniforms.resolution) * 2.0 - 1.0;

      var output: VertexOutput;
      output.position = vec4<f32>(normalizedPos.x, -normalizedPos.y, 0.0, 1.0);
      output.color = vec4<f32>(
        ruleConstants.color.rgb,
        ruleConstants.color.a * alphaValues[instanceIdx] * ruleConstants.layerAlpha
      );
      return output;
    }

    @fragment
    fn fragmentMain(input: VertexOutput) -> @location(0) vec4<f32> {
      return vec4<f32>(input.color.rgb * input.color.a, input.color.a);
    }
  `;
	}

	const vertexBufferLayout: GPUVertexBufferLayout[] = [
		{
			arrayStride: 2 * 4,
			attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x2' as GPUVertexFormat }]
		}
	];

	const dataBindingConfig = [
		{ binding: BINDINGS.POSITIONS, type: 'read-only-storage', visibility: GPUShaderStage.VERTEX },
		{ binding: BINDINGS.ALPHA, type: 'read-only-storage', visibility: GPUShaderStage.VERTEX },
		{
			binding: BINDINGS.CONSTANTS,
			type: 'uniform',
			visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT
		}
	];

	// --- DATA WRITING EFFECTS ---

	// The positions, the opacities, the constants and the count as ONE commit.
	//
	// Opacity. On a band axis it morphs like a bar's height does: the rows are
	// every id in the dim, so row i is the same category on every update, and
	// the positions are that id list, which is what a morph checks rows against.
	// A continuous axis with opacities (its tick frame crossfading through a
	// discrete change) takes them as given, one per line. Otherwise every line
	// is fully drawn.
	//
	// A continuous axis's positions change on every pan frame, so its commit is
	// made of reused parts: the commit, its columns and the constants' bytes are
	// kept and refilled, and the ones are one array of exactly the line count,
	// made again only when the count changes (a fresh view each frame would be a
	// new array, uploaded each frame). The renderer skips what it already holds:
	// a column by its array, a uniform by its bytes. A band axis's `morphed` is
	// made anew each time: the renderer keeps the one on the GPU by reference
	// and compares the next against it, so one refilled in place would compare
	// equal to itself and no later fade would be written.
	const morphs = $derived(!!bandAxis && !!alpha && alpha.length === positions?.length);
	const fades = $derived(!bandAxis && !!alpha && alpha.length === positions?.length);
	// The landed layout last written; plain, read and set by the commit alone.
	let lastLandedLayout = 0;
	let ones = new Float32Array(0);
	const constantsBuffer = new ArrayBuffer(UNIFORM_BYTES.gridLineRuleConstants);
	const constantsView = new DataView(constantsBuffer);
	const constantsBytes = new Uint8Array(constantsBuffer);
	const positionsColumn: [number, Float32Array] = [BINDINGS.POSITIONS, new Float32Array(0)];
	const alphaColumn: [number, Float32Array] = [BINDINGS.ALPHA, new Float32Array(0)];
	const BOTH: RendererCommit['columns'] = [positionsColumn, alphaColumn];
	const POSITIONS_ONLY: RendererCommit['columns'] = [positionsColumn];
	const gridCommit: RendererCommit = {
		binning: null,
		morphed: null,
		columns: BOTH,
		uniforms: [[BINDINGS.CONSTANTS, constantsBytes]],
		count: 0
	};
	$effect(() => {
		if (!renderer?.resourcesCreated || !positions) return;

		const view = constantsView;
		const LE = true;
		view.setFloat32(UNIFORM_OFFSETS.LINE_WIDTH, lineWidth, LE);
		view.setUint32(UNIFORM_OFFSETS.PLOT_SPACE, space === 'plot' ? 1 : 0, LE);
		// The renderer writes its eased value back over this (fadeLayerTo).
		view.setFloat32(UNIFORM_OFFSETS.LAYER_ALPHA, 1, LE);
		view.setFloat32(UNIFORM_OFFSETS.COLOR + 0, color[0], LE);
		view.setFloat32(UNIFORM_OFFSETS.COLOR + 4, color[1], LE);
		view.setFloat32(UNIFORM_OFFSETS.COLOR + 8, color[2], LE);
		view.setFloat32(UNIFORM_OFFSETS.COLOR + 12, color[3], LE);

		positionsColumn[1] = positions;
		if (morphs) {
			// Only the first write after that layout lands: the opacity it changed.
			const first = landsFor !== lastLandedLayout;
			lastLandedLayout = landsFor;
			const land = first && landsFor !== 0 ? 'all' : undefined;
			gridCommit.morphed = {
				bandAxis: bandAxis!,
				bandIds: positions,
				channels: [[BINDINGS.ALPHA, alpha!]],
				land
			};
			gridCommit.columns = POSITIONS_ONLY;
		} else {
			gridCommit.morphed = null;
			if (fades) {
				alphaColumn[1] = alpha!;
			} else {
				if (ones.length !== positions.length) ones = new Float32Array(positions.length).fill(1);
				alphaColumn[1] = ones;
			}
			gridCommit.columns = BOTH;
		}
		gridCommit.count = positions.length;
		// The lines' origin, in the same commit as the positions counted from it.
		gridCommit.originX = origin !== null && axis === 'x' ? origin : undefined;
		gridCommit.originY = origin !== null && axis === 'y' ? origin : undefined;
		renderer.commit(gridCommit);
	});

	// Facet layer registration (reactive — fires when FacetCells resolve)
	$effect(() => {
		if (!renderer?.resourcesCreated || !faceted) return;
		const ids = chartContext.facetChartIds;
		if (!ids?.length) return;
		renderer.registerFacetLayers(ids, drawRules);
	});

	function createLineGeometry() {
		return new Float32Array([0, 0, 1, 0, 0, 1, 1, 0, 1, 1, 0, 1]);
	}

	async function initializeLineGeometry() {
		const device = webGPUContext.getDevice();
		const lineVertices = createLineGeometry();
		lineGeometryBuffer = device.createBuffer({
			size: lineVertices.byteLength,
			usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
			label: `grid-line-${axis}-geometry`
		});
		device.queue.writeBuffer(lineGeometryBuffer, 0, lineVertices);
	}

	function drawRules(passEncoder: GPURenderPassEncoder) {
		if (!lineGeometryBuffer || renderer.instanceCount === 0) return;
		passEncoder.setVertexBuffer(0, lineGeometryBuffer);
		passEncoder.draw(6, renderer.instanceCount);
	}

	onMount(() =>
		host.mount({
			init: {
				markShaderCode: shaderFor(axis),
				vertexBufferLayout,
				dataBindingConfig,
				rendererDefinition: rendererDefinitionFor(axis)
			},
			async ready(r) {
				await initializeLineGeometry();

				// Non-faceted: register with the single chart canvas.
				// Faceted: registration handled by the reactive $effect above.
				if (!faceted) r.registerLayer(drawRules);
			}
		})
	);

	onDestroy(() => {
		if (lineGeometryBuffer) lineGeometryBuffer.destroy();
		if (renderer) renderer.destroy();
	});
</script>

{#if initializationError}
	<div class="rule-error">{initializationError}</div>
{/if}
