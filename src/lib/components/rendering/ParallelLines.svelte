<script lang="ts">
	import { activityReads, connectedActivityWGSL } from './activity-reads';
	import { PARALLEL_MAX_AXES, UNIFORM_BYTES } from './uniform-sizes';
	import { getContext, onMount, onDestroy } from 'svelte';
	import { RendererHost } from './RendererHost.svelte';
	import type { RendererCommit } from './BaseGPURenderer.svelte';
	import { getGPUContext } from '$lib/gpu';
	import { getCurveWGSL, getCurveResolution } from '$lib/gpu/CurveShaderLib';
	import { NAN_WGSL } from '$lib/gpu/NanShaderLib';
	import { DEFAULT_STROKE_COLOR } from '$lib/scales/color-utils';
	import type { ChartContext, CurveType, WebGPUCanvasContext } from '$lib/types';

	const MAX_AXES = PARALLEL_MAX_AXES;
	const UNIFORM_SIZE = UNIFORM_BYTES.parallelConfig;
	// One ScaleParam (16 bytes) per axis, filled by the coordinator.
	const AXIS_SCALES_SIZE = UNIFORM_BYTES.parallelAxisScales;

	// Both x and y so ScaleTemplateSystem generates scaleX(), scaleLinearY(), pixelsToClip()
	const rendererDefinition = {
		x: { concept: 'position', channels: ['x'] },
		y: { concept: 'position', channels: ['y'] }
	};

	const BINDINGS = {
		DATA: 0, // column-major packed storage buffer
		COLOR: 1, // per-row color values
		CONFIG: 2, // ParallelConfig uniform
		AXIS_SCALES: 3 // one ScaleParam per axis, in data order
	};

	interface Props {
		markId?: string;
		columnData: Record<string, Float32Array>;
		parallelColumns: string[];
		colorValueData?: Float32Array | null;
		colorMode?: number;
		colorScaleIndex?: number;
		/** The page-wide index of this mark's filter group: which run of a field's activity block it reads. */
		groupIndex?: number;
		constantColor?: [number, number, number, number];
		axisOrder: number[];
		/** Each axis's scale id, in data (not visual) order. */
		axisScaleIds: string[];
		axisXPositions: number[];
		strokeWidth?: number;
		opacity?: number;
		curve?: CurveType;
		rowCount: number;
		axisCount: number;
	}

	let {
		markId = '',
		columnData,
		parallelColumns,
		colorValueData = null,
		colorMode = 0,
		colorScaleIndex = 0,
		groupIndex = 0,
		constantColor = DEFAULT_STROKE_COLOR,
		axisOrder,
		axisScaleIds,
		axisXPositions,
		strokeWidth = 2,
		opacity = 1,
		curve = 'linear',
		rowCount,
		axisCount
	}: Props = $props();

	const resolution = getCurveResolution(curve);
	const markType = curve === 'linear' ? 'parallel-lines' : `parallel-lines-${curve}`;

	const chartContext = getContext<ChartContext>('chart');
	const webGPUContext = getContext<WebGPUCanvasContext>('webgpu-canvas');
	const gpuCoordinator = getGPUContext();

	const host = new RendererHost({
		markType: markType,
		webGPUContext,
		gpuCoordinator,
		chartContext,
		markId,
		zIndex: 0,
		yScaleType: 'linear',
		// Each axis has its own scale, and the chart registers no y scale at all.
		readsChartScales: false,
		label: 'ParallelLines',
		// `layerAlpha` lives at byte offset 28 (index 7) in ParallelConfig.
		layerAlpha: { binding: BINDINGS.CONFIG, offset: 28 }
	});
	const renderer = $derived(host.renderer);
	const initializationError = $derived(host.error);
	let quadGeometryBuffer: GPUBuffer;

	// (N-1) segments × resolution sub-quads × 6 verts + N circles × 6 verts
	const vertexCount = $derived((axisCount - 1) * 6 * resolution + axisCount * 6);

	/** The selection activity this shader reads; routing reads the same table. */
	const ACTIVITY_READS = activityReads('parallel');

	// evaluateCurve() and CURVE_RESOLUTION are prepended from CurveShaderLib.
	// With linear (resolution=1): single quad per segment, identical to original.
	// With bump-x (resolution=128): smooth S-curves between axes, adaptive.
	function buildShaderCode() {
		return `
  ${getCurveWGSL(curve)}

  struct ParallelConfig {
    axisCount: u32,
    rowCount: u32,
    strokeWidth: f32,
    opacity: f32,
    colorMode: u32,
    colorScaleIndex: u32,
    groupIndex: u32,
    // Animated presence/handoff alpha (BaseGPURenderer.fadeLayerTo); distinct from authored opacity.
    layerAlpha: f32,
    constantColor: vec4<f32>,
    axisOrder: array<vec4<u32>, 4>,
    axisXPositions: array<vec4<f32>, 4>,
  };

  struct VertexOutput {
    @builtin(position) position: vec4<f32>,
    @location(0) colorValue: f32,
    @location(1) alpha: f32,
    @location(2) circleUV: vec2<f32>,
    @location(3) circleRadius: f32,
    @location(4) @interpolate(flat) rowIdx: u32,
  };

  @group(1) @binding(0) var<storage, read> data: array<f32>;
  @group(1) @binding(1) var<storage, read> colorValues: array<f32>;
  @group(1) @binding(2) var<uniform> config: ParallelConfig;
  // Each axis's own scale params, written by the coordinator only when one
  // moves. Full ScaleParams, so an axis can be any scale type the template
  // writes; only linear math is applied to them today.
  @group(1) @binding(3) var<uniform> axisScales: array<ScaleParam, ${MAX_AXES}>;

  ${NAN_WGSL}
  const DISCARD_POS = vec4<f32>(2.0, 2.0, 2.0, 1.0);

  fn getAxisOrder(visualIdx: u32) -> u32 {
    return config.axisOrder[visualIdx / 4u][visualIdx % 4u];
  }

  fn getColumnValue(colIdx: u32, rowIdx: u32) -> f32 {
    return data[colIdx * config.rowCount + rowIdx];
  }

  // Axis x-position from per-axis normalized positions (0–1 mapped to range).
  fn axisXPosition(visualIdx: u32) -> f32 {
    let t = config.axisXPositions[visualIdx / 4u][visualIdx % 4u];
    return frameUniforms.rangeMin.x + t * (frameUniforms.rangeMax.x - frameUniforms.rangeMin.x);
  }

  fn scaleForAxis(value: f32, dataAxisIdx: u32) -> f32 {
    return scaleLinearYFrom(value, axisScales[dataAxisIdx]);
  }

  // Get pixel position for an axis value, with NaN fallback to a reference point.
  fn axisPoint(visualIdx: u32, rowIdx: u32) -> vec2<f32> {
    let dataIdx = getAxisOrder(visualIdx);
    let value = getColumnValue(dataIdx, rowIdx);
    return vec2<f32>(axisXPosition(visualIdx), scaleForAxis(value, dataIdx));
  }

  @vertex
  fn vertexMain(
    @location(0) quadPosition: vec2<f32>,
    @builtin(instance_index) rowIdx: u32,
    @builtin(vertex_index) vertexIdx: u32,
  ) -> VertexOutput {
    let N = config.axisCount;
    let segmentVertexCount = (N - 1u) * CURVE_RESOLUTION * 6u;
    let halfWidth = config.strokeWidth * frameUniforms.devicePixelRatio * 0.5;

    if (rowIdx >= config.rowCount) {
      var output: VertexOutput;
      output.position = DISCARD_POS;
      return output;
    }

    // === JOIN CIRCLE (vertices segmentVertexCount .. end) ===
    if (vertexIdx >= segmentVertexCount) {
      let joinIdx = (vertexIdx - segmentVertexCount) / 6u;
      if (joinIdx >= N) {
        var output: VertexOutput;
        output.position = DISCARD_POS;
        return output;
      }

      let dataIdx = getAxisOrder(joinIdx);
      let value = getColumnValue(dataIdx, rowIdx);
      if (isNaN(value)) {
        var output: VertexOutput;
        output.position = DISCARD_POS;
        return output;
      }

      let center = vec2<f32>(axisXPosition(joinIdx), scaleForAxis(value, dataIdx));
      let pos = center + quadPosition * halfWidth * 1.2;

      var output: VertexOutput;
      output.position = pixelsToClip(pos);
      output.colorValue = colorValues[rowIdx];
      output.alpha = config.opacity * config.layerAlpha * entranceAlpha(0u) * selectionDim(
        ${connectedActivityWGSL(ACTIVITY_READS, {
					color: 'config.colorMode, config.colorScaleIndex, colorValues[rowIdx]',
					group: 'config.groupIndex'
				})}
      );
      output.circleUV = quadPosition;
      output.circleRadius = halfWidth;
      output.rowIdx = rowIdx;
      return output;
    }

    // === LINE SEGMENT SUB-QUADS (vertices 0 .. segmentVertexCount-1) ===
    let totalSubSegIdx = vertexIdx / 6u;
    let segmentIdx = totalSubSegIdx / CURVE_RESOLUTION;
    let subSegIdx = totalSubSegIdx % CURVE_RESOLUTION;
    if (segmentIdx >= N - 1u) {
      var output: VertexOutput;
      output.position = DISCARD_POS;
      return output;
    }

    let leftDataIdx = getAxisOrder(segmentIdx);
    let rightDataIdx = getAxisOrder(segmentIdx + 1u);
    let leftValue = getColumnValue(leftDataIdx, rowIdx);
    let rightValue = getColumnValue(rightDataIdx, rowIdx);

    if (isNaN(leftValue) || isNaN(rightValue)) {
      var output: VertexOutput;
      output.position = DISCARD_POS;
      return output;
    }

    // 4 control points from neighboring axes (clamped at edges)
    let pCurr = vec2<f32>(axisXPosition(segmentIdx), scaleForAxis(leftValue, leftDataIdx));
    let pNext = vec2<f32>(axisXPosition(segmentIdx + 1u), scaleForAxis(rightValue, rightDataIdx));
    let pPrev = select(axisPoint(segmentIdx - 1u, rowIdx), pCurr, segmentIdx == 0u);
    let pAfter = select(axisPoint(segmentIdx + 2u, rowIdx), pNext, segmentIdx + 2u >= N);

    // Adaptive resolution: more sub-segments for longer pixel spans.
    var effectiveRes: u32;
    if (CURVE_RESOLUTION > 3u) {
      let chordPixelLen = length(pNext - pCurr);
      effectiveRes = clamp(u32(ceil(chordPixelLen / 4.0)), 1u, CURVE_RESOLUTION);
    } else {
      effectiveRes = CURVE_RESOLUTION;
    }

    if (subSegIdx >= effectiveRes) {
      var output: VertexOutput;
      output.position = DISCARD_POS;
      return output;
    }

    // Sub-segment t values
    let subSegSize = 1.0 / f32(effectiveRes);
    let tLeft = f32(subSegIdx) * subSegSize;
    let tRight = tLeft + subSegSize;

    // Evaluate curve at sub-segment endpoints for tangent direction
    let pLeft = evaluateCurve(pPrev, pCurr, pNext, pAfter, tLeft);
    let pRight = evaluateCurve(pPrev, pCurr, pNext, pAfter, tRight);

    let segDir = pRight - pLeft;
    let segLen = length(segDir);
    if (segLen < 0.001) {
      var output: VertexOutput;
      output.position = DISCARD_POS;
      return output;
    }

    let tangent = segDir / segLen;
    let normal = vec2<f32>(-tangent.y, tangent.x);
    let side = quadPosition.y;

    // Position vertex on curve with perpendicular expansion
    let localVert = vertexIdx % 6u;
    let isRight = localVert == 1u || localVert == 3u || localVert == 4u;
    let t = select(tLeft, tRight, isRight);
    let curvePos = evaluateCurve(pPrev, pCurr, pNext, pAfter, t);
    let finalPos = curvePos + normal * side * halfWidth;

    var output: VertexOutput;
    output.position = pixelsToClip(finalPos);
    output.colorValue = colorValues[rowIdx];
    output.alpha = config.opacity * config.layerAlpha * entranceAlpha(0u) * selectionDim(
      ${connectedActivityWGSL(ACTIVITY_READS, {
				color: 'config.colorMode, config.colorScaleIndex, colorValues[rowIdx]',
				group: 'config.groupIndex'
			})}
    );
    output.circleUV = vec2<f32>(-2.0, -2.0);
    output.circleRadius = 0.0;
    output.rowIdx = rowIdx;
    return output;
  }

  @fragment
  fn fragmentMain(input: VertexOutput) -> @location(0) vec4<f32> {
    var baseColor: vec4<f32>;
    if (config.colorMode == 0u) {
      baseColor = config.constantColor;
    } else {
      baseColor = getColorFromScale(
        config.colorScaleIndex,
        input.colorValue,
        frameUniforms.nullColor,
        frameUniforms.otherColor
      );
    }

    var finalAlpha = baseColor.a * input.alpha;

    // Circle SDF: circleUV is (-2,-2) for line fragments, (-1..1) for circles
    if (input.circleUV.x > -1.5) {
      let dist = length(input.circleUV);
      let sdf = dist - (1.0 / 1.2);
      let pixelSize = frameUniforms.devicePixelRatio / (input.circleRadius * 2.0);
      let circleAlpha = 1.0 - smoothstep(-pixelSize, pixelSize, sdf);
      if (circleAlpha < 0.01) { discard; }
      finalAlpha *= circleAlpha;
    }

    var out = vec4<f32>(baseColor.rgb * finalAlpha, finalAlpha);
    // Sub-LSB dithering (Interleaved Gradient Noise keyed by pixel + rowIdx) during
    // layer fades: prevents heavy line overdraw from hitting the 8-bit 0.5/255 floor
    // together and snapping off in a single frame. Adding the same scalar offset to
    // all four channels preserves the premultiplied invariant (rgb <= a) and hue.
    if (config.layerAlpha < 1.0 && finalAlpha > 0.0) {
      let r = f32(input.rowIdx & 1023u);
      let p = input.position.xy + vec2<f32>(r * 5.588238, r * 11.176476);
      let ign = fract(52.9829189 * fract(0.06711056 * p.x + 0.00583715 * p.y));
      out = max(out + vec4<f32>((ign - 0.5) / 255.0), vec4<f32>(0.0));
    }
    return out;
  }
  `;
	}

	const shaderCode = buildShaderCode();

	const vertexBufferLayout: GPUVertexBufferLayout[] = [
		{
			arrayStride: 2 * 4,
			attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x2' as GPUVertexFormat }]
		}
	];

	const dataBindingConfig = [
		{ binding: BINDINGS.DATA, type: 'read-only-storage', visibility: GPUShaderStage.VERTEX },
		{ binding: BINDINGS.COLOR, type: 'read-only-storage', visibility: GPUShaderStage.VERTEX },
		{
			binding: BINDINGS.CONFIG,
			type: 'uniform',
			visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT
		},
		{ binding: BINDINGS.AXIS_SCALES, type: 'uniform', visibility: GPUShaderStage.VERTEX }
	];

	// --- The data, packed: every column into one column-major buffer ---
	// Derived, so a frame of an axis reorder (which rewrites the config) does
	// not pack it again: the same array, which the commit then skips.
	const packed = $derived.by(() => {
		if (!columnData || !rowCount) return null;
		const out = new Float32Array(axisCount * rowCount);
		for (let colIdx = 0; colIdx < parallelColumns.length; colIdx++) {
			const colData = columnData[parallelColumns[colIdx]];
			if (colData) out.set(colData, colIdx * rowCount);
		}
		return out;
	});

	// --- The commit: the data, the colours, the config and the count ---
	// The config is one buffer for the mark's life: an axis reorder rewrites it
	// every frame it animates, and the renderer compares its bytes with what the
	// GPU holds. The commit and its columns are reused too: a reorder frame
	// allocates nothing. The axis scales are not in it: the coordinator fills
	// that block (registerScaleBlock), sized in `ready`.
	const configBytes = new Uint8Array(UNIFORM_SIZE);
	const f32 = new Float32Array(configBytes.buffer);
	const u32 = new Uint32Array(configBytes.buffer);
	const dataColumn: [number, Float32Array] = [BINDINGS.DATA, new Float32Array(0)];
	const colorColumn: [number, Float32Array] = [BINDINGS.COLOR, new Float32Array(0)];
	const DATA_AND_COLOR: RendererCommit['columns'] = [dataColumn, colorColumn];
	const DATA_ONLY: RendererCommit['columns'] = [dataColumn];
	const linesCommit: RendererCommit = {
		binning: null,
		morphed: null,
		columns: DATA_ONLY,
		uniforms: [[BINDINGS.CONFIG, configBytes]],
		count: 0
	};

	$effect(() => {
		if (!renderer?.resourcesCreated || !packed) return;
		// Whole or not made: a colour by value whose column has not arrived would
		// draw from a buffer never written.
		if (colorMode === 1 && !colorValueData) return;

		u32[0] = axisCount;
		u32[1] = rowCount;
		f32[2] = strokeWidth;
		f32[3] = opacity;
		u32[4] = colorMode;
		u32[5] = colorScaleIndex;
		u32[6] = groupIndex;
		// Default 1.0; BaseGPURenderer.#applyUniform overlays any active layer fade.
		f32[7] = 1.0;
		f32[8] = constantColor[0];
		f32[9] = constantColor[1];
		f32[10] = constantColor[2];
		f32[11] = constantColor[3];

		// axisOrder: offset 48 = u32 index 12
		for (let i = 0; i < MAX_AXES; i++) {
			u32[12 + i] = i < axisOrder.length ? axisOrder[i] : 0;
		}
		// axisXPositions: offset 112 = f32 index 28
		for (let i = 0; i < MAX_AXES; i++) {
			f32[28 + i] = i < axisXPositions.length ? axisXPositions[i] : 0;
		}

		dataColumn[1] = packed;
		if (colorValueData) {
			colorColumn[1] = colorValueData;
			linesCommit.columns = DATA_AND_COLOR;
		} else {
			linesCommit.columns = DATA_ONLY;
		}
		linesCommit.count = rowCount;
		renderer.commit(linesCommit);
	});

	// --- Axis scales ---
	// The coordinator fills them on frames this chart draws, from the scales
	// themselves: an axis transition moves `gpuState` outside Svelte's
	// reactivity, so nothing here could see it.
	$effect(() => {
		if (!renderer?.resourcesCreated || axisScaleIds.length === 0) return;
		const r = renderer;
		const block = gpuCoordinator.registerScaleBlock(chartContext.chartId, {
			scaleIds: [...axisScaleIds],
			buffer: () => r.getBuffer(BINDINGS.AXIS_SCALES)
		});
		return () => block.remove();
	});

	// --- Geometry buffer ---
	function createParallelGeometry(N: number, res: number): Float32Array {
		const verts: number[] = [];
		// Segment sub-quads: (N-1) segments × res sub-quads, 6 vertices each.
		// quadPosition.y (-1/1) is used for perpendicular expansion.
		// quadPosition.x isn't used — shader computes t from vertexIdx.
		for (let s = 0; s < N - 1; s++) {
			for (let r = 0; r < res; r++) {
				// prettier-ignore
				verts.push(
					0, -1,  1, -1,  0,  1,
					1, -1,  1,  1,  0,  1
				);
			}
		}
		// Join circles: N circles, 6 vertices each
		for (let j = 0; j < N; j++) {
			// prettier-ignore
			verts.push(
				-1, -1,   1, -1,  -1,  1,
				 1, -1,   1,  1,  -1,  1
			);
		}
		return new Float32Array(verts);
	}

	function drawParallelLines(passEncoder: GPURenderPassEncoder) {
		if (!quadGeometryBuffer || !renderer || renderer.instanceCount === 0) return;
		passEncoder.setVertexBuffer(0, quadGeometryBuffer);
		passEncoder.draw(vertexCount, renderer.instanceCount);
	}

	onMount(() =>
		host.mount({
			init: {
				markShaderCode: shaderCode,
				vertexBufferLayout,
				dataBindingConfig,
				rendererDefinition
			},
			ready(r) {
				const device = webGPUContext.getDevice();
				const quadVertices = createParallelGeometry(axisCount, resolution);
				quadGeometryBuffer = device.createBuffer({
					size: quadVertices.byteLength,
					usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
					label: 'parallel-lines-geometry'
				});
				device.queue.writeBuffer(quadGeometryBuffer, 0, quadVertices as Float32Array<ArrayBuffer>);

				// The axis scales sized once, before the layer can draw: their
				// contents are the coordinator's from the first frame on. Colour
				// zeros until its data arrives. Applied now, not staged: a commit
				// from the effect above before the first frame would replace a
				// staged one, and the block would never be made.
				r.applyCommit({
					binning: null,
					morphed: null,
					columns:
						!colorValueData && rowCount > 0 ? [[BINDINGS.COLOR, new Float32Array(rowCount)]] : [],
					uniforms: [[BINDINGS.AXIS_SCALES, new Uint8Array(AXIS_SCALES_SIZE)]]
				});
				r.registerLayer(drawParallelLines);
			}
		})
	);

	$effect(() => {
		if (renderer?.resourcesCreated && markId) {
			gpuCoordinator?.releaseRetained(markId);
		}
	});

	onDestroy(() => {
		const r = renderer;
		const qgb = quadGeometryBuffer;
		const retained =
			r &&
			markId &&
			gpuCoordinator?.retainRenderer(markId, {
				destroy() {
					qgb?.destroy();
					r.destroy();
				}
			});
		if (retained) return;
		if (qgb) qgb.destroy();
		if (r) r.destroy();
	});
</script>

{#if initializationError}
	<div class="parallel-lines-error">{initializationError}</div>
{/if}
