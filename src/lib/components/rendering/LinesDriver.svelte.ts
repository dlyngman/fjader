/**
 * The lines renderer, as a driver a mark holds: its shader, its renderer and
 * the effects that write a mark's channels to it. It was a component with no
 * markup; a mark now makes one where it mounted that, in an effect, and
 * destroys it there.
 */
import { activityReads, connectedActivityWGSL } from './activity-reads';
import { UNIFORM_BYTES } from './uniform-sizes';
import { RendererHost } from './RendererHost.svelte';
import type { BaseGPURenderer, ColumnData, RendererCommit } from './BaseGPURenderer.svelte';
import { columnReady, type GpuColumn } from '$lib/gpu/gpu-column';
import { MarkColumns, type ColumnName, type CommitRows } from './MarkColumns';
import { ONE_SERIES, PATH_BINNING, pathStoreScales, runPoints, runSeriesIds } from './path-store';
import { untrack } from 'svelte';
import type { GPUCoordinator } from '$lib/gpu';
import { getCurveWGSL, getCurveResolution } from '$lib/gpu/CurveShaderLib';
import { NAN_WGSL } from '$lib/gpu/NanShaderLib';
import { PATH_WGSL, pathFacetWGSL } from '$lib/gpu/PathShaderLib';
import type { RebinSource } from '$lib/gpu/bin-remap';
import { RUNS } from '$lib/components/marks/lifecycle/row-layout';
import { foldsBetweenUpdates, landingTracker } from './path-fold';
import { DEFAULT_STROKE_COLOR } from '$lib/scales/color-utils';
import type { ChartContext, WebGPUCanvasContext, CurveType } from '$lib/types';
import type { M4Decimator } from '$lib/gpu/decimation/M4Decimator.svelte';

// Lines uses projectToPixels() directly, so we don't need placeholder replacement.
// We still define x/y so that scaleX/scaleY functions are generated.
const lineRendererDefinition = {
	x: { concept: 'position', channels: ['x'] },
	y: { concept: 'position', channels: ['y'] }
	// No placeholders - Lines calls projectToPixels() which uses scaleX/scaleY internally
};

const BINDINGS = {
	X: 0,
	Y: 1,
	SERIES: 2,
	COLOR: 3,
	CONSTANTS: 4,
	FACET: 5
};

// Uniform struct offsets (matching WGSL MarkConstants; size in uniform-sizes.ts)
const UNIFORM_OFFSETS = {
	STROKE_WIDTH: 0, // f32
	POINT_COUNT: 4, // u32
	COLOR_MODE: 8, // u32
	COLOR_SCALE_INDEX: 12, // u32
	CONSTANT_COLOR: 16, // vec4<f32>
	DOT_RADIUS: 32, // f32
	GLOBAL_ALPHA: 36, // f32
	GROUP_INDEX: 40, // u32
	ACTIVITY_COLOR_MODE: 44, // u32
	ACTIVITY_COLOR_SCALE_INDEX: 48, // u32
	ACTIVITY_SERIES_MODE: 52, // u32
	ACTIVITY_SERIES_SCALE_INDEX: 56, // u32
	ENTRANCE_AXIS: 60, // u32 (0 fades, 1 grows along x, 2 along y)
	GRID_BINS: 64, // u32 (0: the rows are runs)
	GRID_SERIES: 68, // u32
	SAMPLED: 72, // u32 (1: the rows are a transition's samples)
	LAYER_ALPHA: 76 // f32 (animated presence/handoff alpha; distinct from authored/dimming globalAlpha)
};

/**
 * What a lines driver draws from: what the component took as props. Each is
 * read through its property, so an object of getters over a mark's state
 * keeps the driver's effects tracking it.
 */
export interface LinesInputs {
	/**
	 * What the GPU counts the positions on each axis from, where they were
	 * made less it (MarkLifecycleV2.gpuOrigins): put in the commit as it is
	 * (RendererCommit.originX, originY). Absent: 0 on both.
	 */
	origins?: { readonly x: number; readonly y: number };
	/** x and y: a result's rows as an array, or a column already on the GPU bound where it is. */
	xData: Float32Array | GpuColumn;
	yData: Float32Array | GpuColumn;
	seriesData?: Float32Array | null;
	colorValueData?: Float32Array | null;
	facetData?: Float32Array | null;
	dataVersion?: number;
	zIndex?: number;
	curve?: CurveType;
	strokeWidth?: number;
	dotRadius?: number;
	colorMode?: number;
	colorScaleIndex?: number;
	/** The page-wide index of this mark's filter group: which run of a field's activity block it reads. */
	groupIndex?: number;
	/**
	 * The colour mode and scale index selection activity is read through,
	 * from `colorValueData`; null for the line's own colour. An area's
	 * outline in a constant stroke passes its fill's, with the fill's values.
	 */
	activityColorMode?: number | null;
	activityColorScaleIndex?: number | null;
	/**
	 * The series scale selection activity is also read through, from
	 * `seriesData`: mode 1 and its index when the mark groups by a `by` of
	 * its own, mode 0 (no read) otherwise. MarkSeries decides.
	 */
	activitySeriesMode?: number;
	activitySeriesScaleIndex?: number;
	constantColor?: [number, number, number, number];
	m4Decimator?: M4Decimator | null;
	/**
	 * How many series the mark's series scale has, when it groups by one:
	 * what a line of runs may have rows of. From the scale's domain, never
	 * from the rows. Absent with `seriesData`, a line of runs that no
	 * decimator draws does not travel between results.
	 */
	seriesCount?: number;
	dotsRung?: import('$lib/lod/DotsRung.svelte').DotsRung | null;
	globalAlpha?: number;
	markId?: string;
	/**
	 * The mark this line is a part of, when it is not that mark's own
	 * renderer: an area's outline. It draws at that mark's place in the
	 * chart's declaration order.
	 */
	partOf?: string;
	/**
	 * Another renderer whose buffers this line draws from, in place of
	 * columns of its own: an area's outline draws its fill's edge, as the
	 * fill has it on the GPU (travelling, held), with no upload and no morph
	 * of its own. Read once, when the driver is made; its `renderer` is read
	 * each time it is needed.
	 */
	source?: LinesSource;
	/**
	 * The axis this line grows along when its chart enters, or null to fade
	 * in. A line mark fades; an area's outline grows with its fill.
	 */
	grow?: 'x' | 'y' | null;
	/**
	 * The mark's rebin source (MarkLifecycleV2.rebinSource), read here for
	 * how the rows are laid out: a grid's rows are ordered bin first, and a
	 * point's neighbour is then a series count away, not the next row.
	 * Absent, the rows are runs.
	 */
	rebinSource?: RebinSource | null;
	/**
	 * The axis the path runs along, whose values are the rows' positions in
	 * their bins: x for a line mark and a vertical area's outline, y for a
	 * horizontal area's. The other axis's channel is the value, which travels
	 * between results on a grid.
	 */
	dimAxis?: 'x' | 'y';
	/**
	 * The data version whose first write lands at once, not travelling: a
	 * catch-up result (MarkLifecycleV2.landsFor). 0: none.
	 */
	landsFor?: number;
	/**
	 * The rows' version (MarkLifecycleV2.rowsVersion), which `landsFor` is in
	 * when given: it moves with a JS transform's parameter as well as a
	 * result. Absent: `dataVersion`.
	 */
	rowsVersion?: number;
	/**
	 * Told when the rows of a commit are at rest (MarkColumnsOptions.onRest):
	 * once a commit, however it got there. A getter, asked when it happens.
	 */
	onRest?: (() => void) | null;
}

/** Where a line's columns are when it draws from another renderer's buffers. */
export interface LinesSource {
	/** That renderer, once it is up. A getter over reactive state. */
	readonly renderer: BaseGPURenderer | null;
	/** Its bindings for this line's x, y, series, colour and facet index. */
	x: number;
	y: number;
	series: number;
	color: number;
	facet: number;
	/**
	 * That renderer's store, when it has one, and the store's names for this
	 * line's x and y. While the source draws a transition's samples this line
	 * draws them too: the same buffers, so an outline cannot leave its fill.
	 * A getter: the store is made after the renderer.
	 */
	readonly columns?: MarkColumns | null;
	names?: { x: ColumnName; y: ColumnName };
}

/** What a driver is handed in place of a component's context. */
export interface LinesContext {
	chartContext: ChartContext;
	webGPUContext: WebGPUCanvasContext;
	gpuCoordinator: GPUCoordinator;
}

export interface LinesDriver {
	/** Its renderer's failure message, if bringing it up threw. */
	readonly error: string | null;
	/** As the component's destroy: the renderer is retained by mark id, or destroyed. */
	destroy(): void;
}

/**
 * Make a lines driver. Inside an effect (its own effects are that effect's
 * children) and untracked: what it reads at construction (the curve, whether
 * the chart is faceted) is compiled into its shader, and another curve is
 * another driver.
 */
export function linesDriver(context: LinesContext, inputs: LinesInputs): LinesDriver {
	const { chartContext, webGPUContext, gpuCoordinator } = context;
	// The inputs by the names the props had, each tracking its getter.
	const originX = $derived(inputs.origins?.x ?? 0);
	const originY = $derived(inputs.origins?.y ?? 0);
	const xData = $derived(inputs.xData);
	const yData = $derived(inputs.yData);
	const seriesData = $derived(inputs.seriesData ?? null);
	const colorValueData = $derived(inputs.colorValueData ?? null);
	const facetData = $derived(inputs.facetData ?? null);
	const dataVersion = $derived(inputs.dataVersion ?? 0);
	const zIndex = $derived(inputs.zIndex ?? 0);
	const curve = $derived(inputs.curve ?? 'linear');
	const strokeWidth = $derived(inputs.strokeWidth ?? 2);
	const dotRadius = $derived(inputs.dotRadius ?? 0);
	const colorMode = $derived(inputs.colorMode ?? 0);
	const colorScaleIndex = $derived(inputs.colorScaleIndex ?? 0);
	const groupIndex = $derived(inputs.groupIndex ?? 0);
	const activityColorMode = $derived(inputs.activityColorMode ?? null);
	const activityColorScaleIndex = $derived(inputs.activityColorScaleIndex ?? null);
	const activitySeriesMode = $derived(inputs.activitySeriesMode ?? 0);
	const activitySeriesScaleIndex = $derived(inputs.activitySeriesScaleIndex ?? 0);
	const constantColor = $derived(inputs.constantColor ?? DEFAULT_STROKE_COLOR);
	const m4Decimator = $derived(inputs.m4Decimator ?? null);
	const seriesCount = $derived(inputs.seriesCount ?? 0);
	const dotsRung = $derived(inputs.dotsRung ?? null);
	const globalAlpha = $derived(inputs.globalAlpha ?? 1.0);
	const markId = $derived(inputs.markId ?? '');
	const partOf = $derived(inputs.partOf ?? '');
	const source = inputs.source ?? null;
	const grow = $derived(inputs.grow ?? null);
	const rebinSource = $derived(inputs.rebinSource ?? null);
	const dimAxis = $derived(inputs.dimAxis ?? 'x');
	const landsFor = $derived(inputs.landsFor ?? 0);

	/** How the rows are laid out; a refused layout draws nothing (the lifecycle says why). */
	const rowLayout = $derived(rebinSource?.layout() ?? RUNS);
	/**
	 * The decimator, for runs only. It reads rows as runs and takes over the
	 * draw (its bind group, its instance count) by existing, decimating or not,
	 * so a grid never goes through one: not even one still alive in the frames
	 * a mark's results cross from runs to a grid.
	 */
	const decimator = $derived(rowLayout.kind === 'runs' ? m4Decimator : null);

	const faceted = !!chartContext.fx;
	const baseMarkType = curve === 'linear' ? 'lines' : `lines-${curve}`;
	const effectiveMarkType = faceted ? `${baseMarkType}-faceted` : baseMarkType;

	/** The selection activity this shader reads; routing reads the same table. */
	const ACTIVITY_READS = activityReads('lines');

	// Faceted: the facet index buffer and its two discards (PathShaderLib).
	const FACET_WGSL = pathFacetWGSL(BINDINGS.FACET);

	const host = new RendererHost({
		markType: effectiveMarkType,
		webGPUContext,
		gpuCoordinator,
		chartContext,
		markId: markId || partOf,
		zIndex,
		label: 'Lines',
		layerAlpha: { binding: BINDINGS.CONSTANTS, offset: UNIFORM_OFFSETS.LAYER_ALPHA },
		// Drawing a source's buffers: drawn through params counted from the
		// origins that source's positions count from, not this line's.
		originsFrom: inputs.source ? () => inputs.source!.renderer : undefined,
		// Destroyed by this driver's destroy, not with a component.
		detached: true
	});
	const renderer = $derived(host.renderer);
	const initializationError = $derived(host.error);
	let quadGeometryBuffer: GPUBuffer;

	/**
	 * This line's columns as it draws them: its own rows, or a transition's
	 * samples while its shape travels (MarkColumns). Every commit goes through
	 * it, and each binding asks it at the draw. For a line of its own rows,
	 * whatever its curve: one drawn from a source (an area's outline) is not
	 * taken yet. Made the first time it is needed (`ensureStore`).
	 */
	let store: MarkColumns | null = null;
	const alongDimX = dimAxis === 'x';
	/**
	 * For a line drawn from a source: its own constants for the source's
	 * samples, the uniform it last committed, and what the buffer was last
	 * written from. The commit's effect does not run when the source starts
	 * or restarts a transition, so the buffer is brought up to date at the
	 * draw, when the count or the uniform is not what was written.
	 */
	let sourceSampleConstants: GPUBuffer | null = null;
	let lastUniform: Uint8Array | null = null;
	let writtenUniform: Uint8Array | null = null;
	let writtenCount = -1;
	/** The uniform for `count` samples drawn as runs: this line's style, no grid. */
	const sampleConstants = (uniform: Uint8Array, count: number): Uint8Array => {
		const bytes = uniform.slice();
		const view = new DataView(bytes.buffer);
		view.setUint32(UNIFORM_OFFSETS.POINT_COUNT, count, true);
		view.setUint32(UNIFORM_OFFSETS.GRID_BINS, 0, true);
		view.setUint32(UNIFORM_OFFSETS.GRID_SERIES, 0, true);
		view.setUint32(UNIFORM_OFFSETS.SAMPLED, 1, true);
		view.setFloat32(UNIFORM_OFFSETS.LAYER_ALPHA, renderer?.layerAlpha ?? 1, true);
		return bytes;
	};
	const m4ComputeKey = `m4-${crypto.randomUUID()}`;

	// Resolution and vertex count derived from curve type
	const resolution = getCurveResolution(curve);
	const quadVertexCount = 6 * resolution + 6; // 6 circle + 6N segment
	/** The circle and one sub-segment: what a sample is drawn with. */
	const SAMPLED_VERTICES = 12;
	// Pipeline variant key includes curve type for separate shader compilation
	// Line shader: sub-segment quads + round join circles at data points.
	// evaluateCurve() and CURVE_RESOLUTION are prepended from CurveShaderLib.
	// With linear (resolution=1): single quad per segment, identical to original.
	// With step (resolution=2): two quads capture horizontal+vertical transition.
	// With catmull-rom (resolution=16): smooth cubic approximation.
	function buildShaderCode() {
		return `
	  ${getCurveWGSL(curve)}

	  struct MarkConstants {
	    strokeWidth: f32,
	    pointCount: u32,
	    colorMode: u32,
	    colorScaleIndex: u32,
	    constantColor: vec4<f32>,
	    dotRadius: f32,
	    // Authored opacity / smoothing step-back (0.3 behind overlay); distinct from
	    // layerAlpha, which is the renderer-owned presence/handoff fade.
	    globalAlpha: f32,
	    groupIndex: u32, // Page-wide filter group index, for activity reads
	    // Which colour scale this line's selection activity is read through. Its
	    // own colour by default; an area's outline, drawn in a constant stroke,
	    // reads its fill's so it dims with the fill.
	    activityColorMode: u32,
	    activityColorScaleIndex: u32,
	    // The series scale it is also read through, for a by of its own; mode 0
	    // reads nothing.
	    activitySeriesMode: u32,
	    activitySeriesScaleIndex: u32,
	    entranceAxis: u32, // 0 fades in, 1 grows along x, 2 along y
	    // A grid's bins and series per facet (PathShaderLib); gridBins 0 for runs.
	    gridBins: u32,
	    gridSeries: u32,
	    // The rows are a transition's samples (PathTransition): the curve is
	    // already in them, so each segment is drawn straight, and they are not
	    // points of the data, so no dots.
	    sampled: u32,
	    // Animated presence/handoff alpha (BaseGPURenderer.fadeLayerTo); distinct
	    // from globalAlpha (authored opacity / smoothing step-back).
	    layerAlpha: f32
	  };
	  @group(1) @binding(4) var<uniform> markConstants: MarkConstants;

	  // A point projected to pixels as it is during the chart's entrance.
	  fn enterPx(p: vec2<f32>) -> vec2<f32> {
	    return entrancePosition(projectToPixels(p), markConstants.entranceAxis);
	  }

	  struct VertexOutput {
	    @builtin(position) position: vec4<f32>,
	    @location(0) colorValue: f32,
	    @location(1) alpha: f32,
	    @location(2) circleUV: vec2<f32>,
	    @location(3) circleRadius: f32
	  };

	  @group(1) @binding(0) var<storage, read> xValues: array<f32>;
	  @group(1) @binding(1) var<storage, read> yValues: array<f32>;
	  @group(1) @binding(2) var<storage, read> seriesValues: array<f32>;
	  @group(1) @binding(3) var<storage, read> colorValues: array<f32>;
	  {{FACET_BINDING}}

	  ${NAN_WGSL}
	  ${PATH_WGSL}

	  const DISCARD_POS = vec4<f32>(2.0, 2.0, 2.0, 1.0);

	  @vertex
	  fn vertexMain(
	    @location(0) quadPosition: vec2<f32>,
	    @builtin(instance_index) instanceIdx: u32,
	    @builtin(vertex_index) vertexIdx: u32
	  ) -> VertexOutput {
	    // The row this instance draws from: itself in runs, by bin and series in a grid.
	    let path = pathRow(instanceIdx);
	    let rowIdx = path.row;
	    {{FACET_DISCARD}}
	    let pointCount = markConstants.pointCount;
	    let halfWidth = markConstants.strokeWidth * frameUniforms.devicePixelRatio * 0.5;
	    let sampled = markConstants.sampled != 0u;
	    // The circle's quad comes FIRST in the geometry, then the sub-segments:
	    // samples are then drawn with the first twelve vertices alone (the
	    // circle and one sub-segment), whatever the curve's resolution.
	    let isCircle = vertexIdx < 6u;

	    // === ROUND JOIN CIRCLE (vertices 0 .. 5) ===
	    if (isCircle) {
	      if (instanceIdx >= pointCount) {
	        var output: VertexOutput;
	        output.position = DISCARD_POS;
	        return output;
	      }
	      let x = xValues[rowIdx];
	      let y = yValues[rowIdx];
	      if (isNaN(x) || isNaN(y)) {
	        var output: VertexOutput;
	        output.position = DISCARD_POS;
	        return output;
	      }
	      let center = enterPx(vec2<f32>(x, y));

	      // JS computes dotRadius via DotsRung. 0 = no dots. >0 = show at this size.
	      // Never for samples: the join stays, the dots go. In the shader, not
	      // by the radius: the dots rung writes that while its spring runs.
	      // max(halfWidth, ...) keeps round line joins intact while dots fade out
	      // or sit at 0.
	      let dotR = select(0.0, markConstants.dotRadius * frameUniforms.devicePixelRatio, !sampled);
	      let circleR = max(halfWidth, dotR);
	      let pos = center + quadPosition * circleR * 1.2;

	      var output: VertexOutput;
	      output.position = pixelsToClip(pos);
	      output.colorValue = colorValues[rowIdx];
	      output.alpha = markConstants.globalAlpha * markConstants.layerAlpha * entranceAlpha(markConstants.entranceAxis) * selectionDim(
	        ${connectedActivityWGSL(ACTIVITY_READS, {
						color:
							'markConstants.activityColorMode, markConstants.activityColorScaleIndex, colorValues[rowIdx]',
						series:
							'markConstants.activitySeriesMode, markConstants.activitySeriesScaleIndex, seriesValues[rowIdx]',
						group: 'markConstants.groupIndex'
					})}
	      );
	      output.circleUV = quadPosition;
	      output.circleRadius = circleR;
	      return output;
	    }

	    // === LINE SEGMENT SUB-QUADS (vertices 6 .. 6N+5) ===
	    let currIdx = rowIdx;
	    let nextIdx = rowIdx + path.step;

	    // The last point along its path has no next segment
	    if (pathEnds(path)) {
	      var output: VertexOutput;
	      output.position = DISCARD_POS;
	      return output;
	    }
	    {{FACET_BOUNDARY}}

	    let xCurr = xValues[currIdx];
	    let yCurr = yValues[currIdx];
	    let xNext = xValues[nextIdx];
	    let yNext = yValues[nextIdx];
	    let seriesCurr = seriesValues[currIdx];
	    let seriesNext = seriesValues[nextIdx];

	    if (seriesCurr != seriesNext || isNaN(xCurr) || isNaN(yCurr) || isNaN(xNext) || isNaN(yNext)) {
	      var output: VertexOutput;
	      output.position = DISCARD_POS;
	      return output;
	    }

	    // Project segment endpoints to pixel space
	    let pCurr = enterPx(vec2<f32>(xCurr, yCurr));
	    let pNext = enterPx(vec2<f32>(xNext, yNext));

	    // Adaptive sub-segment resolution: more segments for longer pixel spans.
	    // Fixed-resolution curves (linear, step) have CURVE_RESOLUTION <= 3;
	    // smooth curves (catmull-rom, monotone) adapt up to CURVE_RESOLUTION.
	    let segVertex = vertexIdx - 6u;
	    let subSegIdx = segVertex / 6u;
	    var effectiveRes: u32;
	    if (sampled) {
	      effectiveRes = 1u;
	    } else if (CURVE_RESOLUTION > 3u) {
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

	    // Compute t values from effective resolution (not geometry buffer)
	    let subSegSize = 1.0 / f32(effectiveRes);
	    let tLeft = f32(subSegIdx) * subSegSize;
	    let tRight = tLeft + subSegSize;

	    // The sub-segment's ends. Samples: the two points, straight. No
	    // neighbour is read: none is needed, and a curve that reads its
	    // neighbours would drop a sample's segment beside a gap.
	    var pPrev = pCurr;
	    var pAfter = pNext;
	    var pLeft = pCurr;
	    var pRight = pNext;
	    if (!sampled) {
	      // Neighbour indices for the curve, clamped at the ends of the series
	      let prevIdx = pathPrev(path, seriesCurr);
	      let afterIdx = pathAfter(path, seriesNext);
	      // Project neighbor control points
	      pPrev = enterPx(vec2<f32>(xValues[prevIdx], yValues[prevIdx]));
	      pAfter = enterPx(vec2<f32>(xValues[afterIdx], yValues[afterIdx]));
	      // Evaluate curve at sub-segment endpoints for tangent direction
	      pLeft = evaluateCurve(pPrev, pCurr, pNext, pAfter, tLeft);
	      pRight = evaluateCurve(pPrev, pCurr, pNext, pAfter, tRight);
	    }

	    let segmentDir = pRight - pLeft;
	    let segmentLen = length(segmentDir);

	    if (segmentLen < 0.001) {
	      var output: VertexOutput;
	      output.position = DISCARD_POS;
	      return output;
	    }

	    // Constant tangent per sub-segment for clean perpendicular expansion
	    let tangent = segmentDir / segmentLen;
	    let normal = vec2<f32>(-tangent.y, tangent.x);
	    let side = quadPosition.y;

	    // Compute t for this vertex from vertex index (adaptive-resolution aware)
	    let localVert = segVertex % 6u;
	    let isRight = localVert == 1u || localVert == 3u || localVert == 4u;
	    let t = select(tLeft, tRight, isRight);
	    var curvePos = select(pCurr, pNext, isRight);
	    if (!sampled) {
	      curvePos = evaluateCurve(pPrev, pCurr, pNext, pAfter, t);
	    }
	    let finalPos = curvePos + normal * side * halfWidth;

	    var output: VertexOutput;
	    output.position = pixelsToClip(finalPos);
	    output.colorValue = colorValues[currIdx];
	    output.alpha = markConstants.globalAlpha * markConstants.layerAlpha * entranceAlpha(markConstants.entranceAxis) * selectionDim(
	      ${connectedActivityWGSL(ACTIVITY_READS, {
					color:
						'markConstants.activityColorMode, markConstants.activityColorScaleIndex, colorValues[currIdx]',
					series:
						'markConstants.activitySeriesMode, markConstants.activitySeriesScaleIndex, seriesValues[currIdx]',
					group: 'markConstants.groupIndex'
				})}
	    );
	    output.circleUV = vec2<f32>(-2.0, -2.0);
	    output.circleRadius = 0.0;
	    return output;
	  }

	  @fragment
	  fn fragmentMain(input: VertexOutput) -> @location(0) vec4<f32> {
	    var baseColor: vec4<f32>;
	    if (markConstants.colorMode == 0u) {
	      baseColor = markConstants.constantColor;
	    } else {
	      baseColor = getColorFromScale(
	        markConstants.colorScaleIndex,
	        input.colorValue,
	        frameUniforms.nullColor,
	        frameUniforms.otherColor
	      );
	    }

	    var finalAlpha = baseColor.a * input.alpha;

	    // Circle SDF: circleUV is (-2,-2) for line fragments, (-1..1) for circles
	    if (input.circleUV.x > -1.5) {
	      let dist = length(input.circleUV);
	      // Pixel-accurate AA matching Dots renderer
	      let sdf = dist - (1.0 / 1.2);
	      let pixelSize = frameUniforms.devicePixelRatio / (input.circleRadius * 2.0);
	      let circleAlpha = 1.0 - smoothstep(-pixelSize, pixelSize, sdf);
	      if (circleAlpha < 0.01) { discard; }
	      finalAlpha *= circleAlpha;
	    }

	    return vec4<f32>(baseColor.rgb * finalAlpha, finalAlpha);
	  }
	  `;
	}

	const linesShaderCode = buildShaderCode()
		.replace('{{FACET_BINDING}}', faceted ? FACET_WGSL.binding : '')
		.replace('{{FACET_DISCARD}}', faceted ? FACET_WGSL.discard : '')
		.replace('{{FACET_BOUNDARY}}', faceted ? FACET_WGSL.boundary : '');

	const vertexBufferLayout: GPUVertexBufferLayout[] = [
		{
			arrayStride: 2 * 4, // 2 floats per vertex
			attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x2' as GPUVertexFormat }]
		}
	];

	const baseDataBindingConfig = [
		{ binding: BINDINGS.X, type: 'read-only-storage', visibility: GPUShaderStage.VERTEX },
		{ binding: BINDINGS.Y, type: 'read-only-storage', visibility: GPUShaderStage.VERTEX },
		{ binding: BINDINGS.SERIES, type: 'read-only-storage', visibility: GPUShaderStage.VERTEX },
		{ binding: BINDINGS.COLOR, type: 'read-only-storage', visibility: GPUShaderStage.VERTEX },
		{
			binding: BINDINGS.CONSTANTS,
			type: 'uniform',
			visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT
		}
	];

	const dataBindingConfig = faceted
		? [
				...baseDataBindingConfig,
				{ binding: BINDINGS.FACET, type: 'read-only-storage', visibility: GPUShaderStage.VERTEX }
			]
		: baseDataBindingConfig;

	// --- THE COMMIT ---

	// One effect hands the renderer one data version whole: how its rows
	// follow rebins, its columns, its uniform, its count. They reach the GPU
	// together, in the frame. The renderer skips what it already holds
	// (BaseGPURenderer.commit), so this runs again whole when one input
	// changes and uploads only that.
	//
	// The binning: the mark's rebin source decides, once per data version, what
	// each result is relative to the rows written; a rebin's map gives each new
	// point its start on the old path (path-fold.ts).
	// The dim: static. On a grid it is the same for every result of one layout.
	// The value: on a grid it TRAVELS from what is drawn to the new result, as
	// ONE write per data update, so one update starts one transition. The dim's
	// values go with it: they are how a result of another layout is noticed and
	// snapped. Measured on the value axis, so it resolves in pixel space and
	// glides while that axis refits. Runs are replaced.
	const SCALED_Y = [BINDINGS.Y];
	const SCALED_X = [BINDINGS.X];
	/** Whether the result before this one was runs: a grid after it has no map to say it moved. */
	let saidRuns = false;
	const aggregated = (source: RebinSource) => source.aggregated?.() ?? false;
	const seriesIdsOf = runSeriesIds();
	const lands = landingTracker();
	/** Zeros for a series or colour not yet arrived: one array while the row count stays. */
	let zeros: Float32Array | null = null;
	$effect(() => {
		if (!renderer?.resourcesCreated) return;
		// Whole or not made: until the columns this mark uses are all there,
		// what was committed last stays drawn. Series, colour and facet are
		// left out by a mark that has none (zeros stand in for the first two).
		if (!xData || !yData) return;
		// A column on the GPU is there once it has a buffer: reading its
		// `version` runs this again when it does.
		if (!(xData instanceof Float32Array) && !columnReady(xData)) return;
		if (!(yData instanceof Float32Array) && !columnReady(yData)) return;
		const activityMode = activityColorMode ?? colorMode;
		const activityScale = activityColorScaleIndex ?? colorScaleIndex;
		if ((colorMode === 1 || activityMode === 1) && !colorValueData) return;

		const alongX = dimAxis === 'x';
		const dim = alongX ? xData : yData;
		const value = alongX ? yData : xData;
		const valueBinding = alongX ? BINDINGS.Y : BINDINGS.X;
		// Drawing from a source's buffers, the columns are not this driver's to
		// write: its commit is its uniform and its count.
		const columns: [number, ColumnData][] = [];
		let morphed: RendererCommit['morphed'] = null;
		// Once per data version, whichever branch below reads it.
		const landing = lands(inputs.rowsVersion ?? dataVersion, landsFor);
		if (source) {
			// Nothing: see above.
		} else if (
			foldsBetweenUpdates(rowLayout) &&
			// Folded rows are matched and morphed as arrays: a column on the
			// GPU (no mark gives one on a grid) is drawn as it is.
			dim instanceof Float32Array &&
			value instanceof Float32Array
		) {
			columns.push([alongX ? BINDINGS.X : BINDINGS.Y, dim]);
			morphed = {
				bandAxis: dimAxis,
				bandIds: dim,
				channels: [[valueBinding, value]],
				land: landing ? 'all' : undefined,
				scaled: alongX ? SCALED_Y : SCALED_X
			};
		} else {
			columns.push([alongX ? BINDINGS.X : BINDINGS.Y, dim], [valueBinding, value]);
		}
		if (!source) {
			// Series and colour are zeros until their data arrives: one array, kept
			// while the row count stays (so it is not uploaded again), at least one
			// element (a buffer of no bytes cannot be bound).
			const rows = Math.max(1, xData.length);
			if ((!seriesData || !colorValueData) && zeros?.length !== rows)
				zeros = new Float32Array(rows);
			columns.push([BINDINGS.SERIES, seriesData ?? zeros!]);
			columns.push([BINDINGS.COLOR, colorValueData ?? zeros!]);
			if (facetData) columns.push([BINDINGS.FACET, facetData]);
		}

		const buffer = new ArrayBuffer(UNIFORM_BYTES.linesMarkConstants);
		const view = new DataView(buffer);
		const LE = true;

		const rawCount = xData.length;
		// With drawIndirect, GPU controls instance count. pointCount in MarkConstants
		// is used for bounds checking only — set to max of both modes.
		const pointCount = decimator?.configured ? Math.max(decimator.outputSize, rawCount) : rawCount;
		view.setFloat32(UNIFORM_OFFSETS.STROKE_WIDTH, strokeWidth, LE);
		view.setUint32(UNIFORM_OFFSETS.POINT_COUNT, pointCount, LE);
		view.setUint32(UNIFORM_OFFSETS.COLOR_MODE, colorMode, LE);
		view.setUint32(UNIFORM_OFFSETS.COLOR_SCALE_INDEX, colorScaleIndex, LE);
		view.setUint32(UNIFORM_OFFSETS.GROUP_INDEX, groupIndex, LE);
		view.setUint32(UNIFORM_OFFSETS.ACTIVITY_COLOR_MODE, activityMode, LE);
		view.setUint32(UNIFORM_OFFSETS.ACTIVITY_COLOR_SCALE_INDEX, activityScale, LE);
		view.setUint32(UNIFORM_OFFSETS.ACTIVITY_SERIES_MODE, activitySeriesMode, LE);
		view.setUint32(UNIFORM_OFFSETS.ACTIVITY_SERIES_SCALE_INDEX, activitySeriesScaleIndex, LE);
		view.setUint32(UNIFORM_OFFSETS.ENTRANCE_AXIS, grow === 'x' ? 1 : grow === 'y' ? 2 : 0, LE);
		view.setFloat32(UNIFORM_OFFSETS.CONSTANT_COLOR + 0, constantColor[0], LE);
		view.setFloat32(UNIFORM_OFFSETS.CONSTANT_COLOR + 4, constantColor[1], LE);
		view.setFloat32(UNIFORM_OFFSETS.CONSTANT_COLOR + 8, constantColor[2], LE);
		view.setFloat32(UNIFORM_OFFSETS.CONSTANT_COLOR + 12, constantColor[3], LE);
		// The dots rung's radius where it has one: the last it wrote. It writes
		// only while its spring runs, so a new result under a view whose count
		// stays (a brush) would otherwise put the mark's 0 here for good.
		view.setFloat32(UNIFORM_OFFSETS.DOT_RADIUS, dotsRung ? dotsRung.dotRadius : dotRadius, LE);
		view.setFloat32(UNIFORM_OFFSETS.GLOBAL_ALPHA, globalAlpha, LE);
		const grid = rowLayout.kind === 'grid' ? rowLayout : null;
		view.setUint32(UNIFORM_OFFSETS.GRID_BINS, grid?.bins ?? 0, LE);
		view.setUint32(UNIFORM_OFFSETS.GRID_SERIES, grid?.series ?? 0, LE);
		view.setFloat32(UNIFORM_OFFSETS.LAYER_ALPHA, 1, LE);

		// The count: with drawIndirect the GPU controls the actual one, but a
		// CPU-side value keeps the renderer.instanceCount === 0 guard working.
		// None for a layout the lifecycle refused: its rows cannot be joined.
		const count = rowLayout.kind !== 'refused' && rawCount > 1 ? pointCount : 0;

		const uniform = new Uint8Array(buffer);
		lastUniform = uniform;
		const commit: RendererCommit = {
			// The source's rows follow its rebins; this driver has none to.
			binning: source
				? null
				: {
						source: rebinSource,
						// A path: no row is mapped onto another and nothing holds.
						// The source is here for the layout's bookkeeping.
						options: PATH_BINNING
					},
			morphed,
			columns,
			// What each axis's positions were made less (MarkLifecycleV2.gpuOrigins):
			// a commit after either moved is the same rows again, and lands.
			originX,
			originY,
			uniforms: [[BINDINGS.CONSTANTS, uniform]],
			count
		};
		if (source?.columns) {
			// With the source's rows, not ahead of them: its store applies this
			// in the frame it writes them (MarkColumns.commitFollower).
			source.columns.commitFollower(renderer, commit);
			return;
		}
		const columnsStore = ensureStore(renderer);
		if (!columnsStore) {
			renderer.commit(commit);
			// No store to carry them anywhere: at rest as they are written.
			if (!source) inputs.onRest?.();
			return;
		}
		// What the store needs to know of these rows, to resample them.
		let said: CommitRows | null = null;
		if (rowLayout.kind === 'grid' && !decimator) {
			said = {
				count: rawCount,
				layout: rowLayout,
				// A grid's rows are bin first: its series are its first rows.
				seriesIds: seriesData ? Array.from(seriesData.subarray(0, rowLayout.series)) : [0],
				// The rebin source's word, asked without holding: any decision at all
				// says the rows are not the ones on screen. Untracked: it reads
				// the lifecycle's state, which this effect must not follow.
				// After runs there is no map (theirs is no grid's side): a grid's
				// rows are aggregates, and those are then other values.
				rowsMoved: rebinSource
					? untrack(
							() => rebinSource.takeRebin(false) !== null || (saidRuns && aggregated(rebinSource))
						)
					: false,
				lands: landing
			};
			saidRuns = false;
		} else if (rowLayout.kind === 'runs' && rawCount > 1 && !(faceted && decimator)) {
			// Runs. Their series are the scale's, with the NULL series (a
			// decimator drops it; raw rows may have it): no row is read for
			// them. A decimator bins along x only, and in one facet. Faceted,
			// their facets are the facet scale's ids, the same for every result;
			// none said until the facet column and scale are there.
			const m4 = decimator;
			const series = !seriesData ? 0 : m4 ? m4.series : seriesCount;
			// Untracked: read for this result, not followed (the facet scale is not
			// this effect's to re-run on).
			const facets = faceted ? untrack(() => chartContext.facetBandScale?.idSpan ?? 0) : 1;
			const facetsReady = !faceted || (!!facetData && facets > 0);
			if ((!seriesData || series > 0) && (!m4 || alongX) && facetsReady) {
				const seriesIds = seriesData ? seriesIdsOf(series) : ONE_SERIES;
				// Only AGGREGATES are a shape that moved: a count a bin, a mean
				// a date, other values under a filter or other bins. The data's
				// own rows stay where they are, a filter changing which of
				// them there are: nothing travels, as ever.
				const moved = rebinSource ? untrack(() => aggregated(rebinSource)) : false;
				said = {
					count: rawCount,
					layout: rowLayout,
					seriesIds,
					facets,
					rowsMoved: moved,
					lands: landing,
					// What a decimator says a series has; else the longest series
					// in one facet, read from aggregated rows only and only when one
					// travels.
					points: m4
						? () => m4.pointsFor(rawCount)
						: runPoints(seriesData, rawCount, moved, faceted ? facetData : null),
					drawn: m4
						? () => {
								const out = m4.outputFor(rawCount);
								return (
									out && {
										dim: out.x,
										value: out.y,
										series: out.series,
										colour: out.color,
										count: out.count
									}
								);
							}
						: undefined
				};
			}
		}
		if (rowLayout.kind === 'runs') saidRuns = true;
		columnsStore.commit(commit, said);
	});

	// Wire DotsRung render target: its radius, one field of the constants. Through
	// the renderer, not into a buffer taken here: the rung needs no buffer to
	// exist when this runs, and never writes to one that has been replaced.
	$effect(() => {
		if (!dotsRung || !renderer?.resourcesCreated) {
			dotsRung?.clearRenderTarget();
			return;
		}

		const r = renderer; // capture for closure
		const f32Buf = new Float32Array(1); // pre-allocated, reused per frame
		dotsRung.setRenderTarget(
			(radius: number) => {
				f32Buf[0] = radius;
				r.writeBufferAt(BINDINGS.CONSTANTS, UNIFORM_OFFSETS.DOT_RADIUS, f32Buf);
			},
			() => r.invalidateLayer()
		);

		return () => dotsRung?.clearRenderTarget();
	});

	// M4 compute work: register/unregister with GPUCoordinator
	$effect(() => {
		const m4 = decimator;
		if (!renderer?.resourcesCreated || !m4?.configured) {
			gpuCoordinator.removeComputeWork(m4ComputeKey);
			return;
		}

		// Ensure decimator knows the vertex count for drawIndirect
		m4.setVertexCount(quadVertexCount);

		const chartId = chartContext.chartId;
		// One object for every frame: the decimator compares its fields.
		const inputs = { x: null, y: null, series: null, color: null };
		gpuCoordinator.registerComputeWork(
			m4ComputeKey,
			(commandEncoder) => {
				inputs.x = renderer.getBuffer(BINDINGS.X);
				inputs.y = renderer.getBuffer(BINDINGS.Y);
				inputs.series = renderer.getBuffer(BINDINGS.SERIES);
				inputs.color = renderer.getBuffer(BINDINGS.COLOR);

				if (!inputs.x || !inputs.y || !inputs.series || !inputs.color) return;

				// What the output is drawn through, asked here, in the frame: the
				// constants buffer exists by now, and is the current one.
				const layout = renderer.perDataLayout;
				const constants = renderer.getBuffer(BINDINGS.CONSTANTS);
				if (layout && constants) m4.bindForRender(layout, constants);

				// The contents' version lets a frame that would bin the same rows
				// through the same scale be skipped. Not with a morphing channel:
				// its buffer changes on every frame it resolves, with no write.
				// As many rows as the buffers hold: a commit its store keeps for
				// the next frame (a transition's old side is read first) is not
				// in them yet.
				m4.encode(
					commandEncoder,
					inputs,
					store?.rowCount ?? xData?.length ?? 0,
					// A column bound where it is may change under its buffer with
					// no write: its version counts too.
					renderer.morphs ? NaN : renderer.attributeVersion + renderer.columnContentVersion,
					// x as the line's rows count it (its commit's origin).
					renderer.originX
				);
			},
			// Only this chart reads the decimated output; M4 is never on a facet grid.
			chartId
		);

		return () => {
			gpuCoordinator.removeComputeWork(m4ComputeKey);
		};
	});

	// Facet layer registration (reactive — fires when FacetCells resolve)
	$effect(() => {
		if (!renderer?.resourcesCreated || !faceted) return;
		const ids = chartContext.facetChartIds;
		if (!ids?.length) return;
		renderer.registerFacetLayers(ids, drawLines);
	});

	// Geometry: N sub-segment quads (6N vertices) + 1 join circle quad (6 vertices).
	// Sub-segment quads: quadPosition.x = t value [0..1], .y = side {-1, 1}
	// Circle quad: quadPosition = [-1..1] for SDF
	function createLineGeometry(res: number) {
		const verts = [];
		// Circle quad FIRST (vertices 0 to 5): x,y = local position for SDF. A
		// transition's samples are drawn with it and the first sub-segment
		// alone: SAMPLED_VERTICES.
		// prettier-ignore
		verts.push(
			-1, -1,   1, -1,  -1,  1,
			 1, -1,   1,  1,  -1,  1
		);
		for (let i = 0; i < res; i++) {
			const tLeft = i / res;
			const tRight = (i + 1) / res;
			// prettier-ignore
			verts.push(
				tLeft, -1,  tRight, -1,  tLeft,  1,
				tRight, -1, tRight,  1,  tLeft,  1
			);
		}
		return new Float32Array(verts);
	}

	/**
	 * The store, made the first time it is needed: by the commit below or by
	 * `ready`, whichever runs first. Which does is not this driver's to say:
	 * the renderer's resources are announced (and the commit's effect may run)
	 * before `ready` is called. A first commit that missed the store would
	 * leave it with no rows to compare the next with, and the first rebin
	 * would not travel.
	 */
	let destroyed = false;
	function ensureStore(r: BaseGPURenderer): MarkColumns | null {
		if (store || destroyed || source) return store;
		const bindings = {
			dim: alongDimX ? BINDINGS.X : BINDINGS.Y,
			value: alongDimX ? BINDINGS.Y : BINDINGS.X,
			series: BINDINGS.SERIES,
			colour: BINDINGS.COLOR,
			facet: BINDINGS.FACET,
			constants: BINDINGS.CONSTANTS
		};
		const columns = new MarkColumns({
			device: webGPUContext.getDevice()!,
			host: gpuCoordinator,
			label: `lines-${markId || partOf || m4ComputeKey}`,
			renderer: () => host.renderer ?? null,
			charts: () => r.flushCharts() as string[],
			curve,
			swap: !alongDimX,
			faceted,
			bindings,
			...pathStoreScales(chartContext, alongDimX),
			constantsFor: sampleConstants,
			onRest: () => inputs.onRest?.()
		});
		store = columns;
		// Every binding asks the store at the draw: the samples' buffer
		// while a transition's are drawn, this renderer's own otherwise.
		const from = (name: ColumnName, binding: number) => () =>
			columns.buffer(name) ?? r.getBuffer(binding);
		(Object.keys(bindings) as ColumnName[]).forEach((name) => {
			if (name === 'facet' && !faceted) return;
			r.setExternalBinding(bindings[name], from(name, bindings[name]));
		});
		return store;
	}

	function initializeGeometry() {
		const device = webGPUContext.getDevice();
		const quadVertices = createLineGeometry(resolution);
		quadGeometryBuffer = device.createBuffer({
			size: quadVertices.byteLength,
			usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
			label: `lines-geometry-${curve}`
		});
		device.queue.writeBuffer(quadGeometryBuffer, 0, quadVertices);
	}

	function drawLines(passEncoder: GPURenderPassEncoder) {
		// The samples while a transition's are drawn, the rows otherwise: a
		// result of one row draws nothing itself, and its samples still do.
		// Its own store's, or its source's.
		const samples = store?.drawing ? store : source?.columns?.drawing ? source.columns : null;
		const count = samples ? samples.count : renderer.instanceCount;
		if (!quadGeometryBuffer || count === 0) return;
		if (samples && source && sourceSampleConstants && lastUniform) {
			// This line's constants for its source's samples, when either changed.
			if (writtenCount !== count || writtenUniform !== lastUniform) {
				webGPUContext
					.getDevice()!
					.queue.writeBuffer(
						sourceSampleConstants,
						0,
						sampleConstants(lastUniform, count) as Uint8Array<ArrayBuffer>
					);
				writtenCount = count;
				writtenUniform = lastUniform;
			}
		}
		if (source || store || renderer.bindsElsewhere) {
			// Nothing to draw until every buffer is there (a source's, or this
			// line's own: see `store`). Set again after the sync: a rebuild
			// this frame replaced the bind group the coordinator set before
			// calling this.
			if (!renderer.syncExternal()) return;
			passEncoder.setBindGroup(1, renderer.perDataBindGroup!);
		}
		// By the current result's layout, not by whether a decimator exists.
		// Not while a transition's samples are drawn: they are the line.
		const m4 = samples ? null : decimator;
		if (m4?.renderBindGroup) {
			passEncoder.setBindGroup(1, m4.renderBindGroup);
		}
		passEncoder.setVertexBuffer(0, quadGeometryBuffer);
		if (m4?.indirectBuffer) {
			passEncoder.drawIndirect(m4.indirectBuffer, 0);
		} else {
			passEncoder.draw(samples ? SAMPLED_VERTICES : quadVertexCount, count);
		}
	}

	// As the component mounted: the renderer, its geometry, its layer.
	void host.mount({
		init: {
			markShaderCode: linesShaderCode,
			vertexBufferLayout,
			dataBindingConfig,
			rendererDefinition: lineRendererDefinition
		},
		async ready(r) {
			initializeGeometry();

			// Non-faceted: register with the single chart canvas.
			// Faceted: registration handled by the reactive $effect above.
			if (!faceted) r.registerLayer(drawLines);

			if (source) {
				// The source's buffers, looked up when this binds
				// (BaseGPURenderer.syncExternal). The facet index only on a facet
				// grid: elsewhere the source has none, and a binding that never
				// finds its buffer would keep this from ever drawing.
				// Its store first: the samples while it draws a transition's.
				const from = (binding: number, name: ColumnName | undefined) => () =>
					(name ? source.columns?.buffer(name) : undefined) ?? source.renderer?.bufferFor(binding);
				r.setExternalBinding(BINDINGS.X, from(source.x, source.names?.x));
				r.setExternalBinding(BINDINGS.Y, from(source.y, source.names?.y));
				r.setExternalBinding(BINDINGS.SERIES, from(source.series, 'series'));
				r.setExternalBinding(BINDINGS.COLOR, from(source.color, 'colour'));
				if (faceted) r.setExternalBinding(BINDINGS.FACET, from(source.facet, 'facet'));
				// And constants of this line's own for the samples: its style,
				// their count. Written at the draw (see drawLines).
				sourceSampleConstants = webGPUContext.getDevice()!.createBuffer({
					size: UNIFORM_BYTES.linesMarkConstants,
					usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
					label: 'lines-source-sample-constants'
				});
				r.setExternalBinding(BINDINGS.CONSTANTS, () =>
					source.columns?.drawing
						? (sourceSampleConstants ?? undefined)
						: r.getBuffer(BINDINGS.CONSTANTS)
				);
			}
			// Otherwise series and colour are in the commit (zeros until their data).

			ensureStore(r);

			// Tell M4 the vertex count for drawIndirect.
			m4Decimator?.setVertexCount(quadVertexCount);
		}
	});

	// Release retained renderer from a previous instance once this one has data
	$effect(() => {
		if (renderer?.resourcesCreated && markId) {
			gpuCoordinator?.releaseRetained(markId);
		}
	});

	const destroy = (): void => {
		destroyed = true;
		store?.destroy();
		store = null;
		if (source?.columns && host.renderer) source.columns.forget(host.renderer);
		if (sourceSampleConstants) gpuCoordinator.retire(sourceSampleConstants);
		sourceSampleConstants = null;
		host.destroy();
		// From the host and the inputs, not through this function's deriveds:
		// it runs as the effect that made the driver is torn down, after them.
		const r = host.renderer;
		const id = inputs.markId ?? '';
		const qgb = quadGeometryBuffer;
		const key = m4ComputeKey;
		const retained =
			r &&
			id &&
			gpuCoordinator?.retainRenderer(id, {
				destroy() {
					gpuCoordinator.removeComputeWork(key);
					qgb?.destroy();
					r.destroy();
				}
			});
		if (retained) return;
		gpuCoordinator.removeComputeWork(m4ComputeKey);
		if (qgb) qgb.destroy();
		if (r) r.destroy();
	};

	return {
		get error() {
			return initializationError;
		},
		destroy
	};
}
