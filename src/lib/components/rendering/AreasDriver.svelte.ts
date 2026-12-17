/**
 * The areas renderer, as a driver a mark holds: its shader, its renderer and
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
import {
	gridExtents,
	ONE_SERIES,
	PATH_BINNING,
	pathStoreScales,
	runPoints,
	runSeriesIds
} from './path-store';
import { untrack } from 'svelte';
import type { GPUCoordinator } from '$lib/gpu/GPUCoordinator.svelte';
import { getCurveWGSL, getCurveResolution } from '$lib/gpu/CurveShaderLib';
import { NAN_WGSL } from '$lib/gpu/NanShaderLib';
import { PATH_WGSL, pathFacetWGSL } from '$lib/gpu/PathShaderLib';
import { DEFAULT_FILL_COLOR } from '$lib/scales/color-utils';
import type { ChartContext, WebGPUCanvasContext, CurveType } from '$lib/types';
import type { RebinSource } from '$lib/gpu/bin-remap';
import { RUNS } from '$lib/components/marks/lifecycle/row-layout';
import { foldsBetweenUpdates, landingTracker } from './path-fold';

// Areas uses projectToPixels() directly (like Lines, not like Rects).
// We define x/y so scaleX/scaleY functions are generated.
const areaRendererDefinition = {
	x: { concept: 'position', channels: ['x'] },
	y: { concept: 'position', channels: ['y'] }
	// No placeholders - Areas calls projectToPixels() via makePoint() internally
};

/**
 * The bindings an area's columns are at. Exported for a renderer that draws
 * from an area's buffers (its outline), which binds them by these numbers.
 */
export const AREA_BINDINGS = {
	DIM: 0, // Primary dimension (x for vertical, y for horizontal)
	TOP: 1, // Top/right boundary (y2 for vertical, x2 for horizontal)
	BOTTOM: 2, // Bottom/left boundary (y1 for vertical, x1 for horizontal)
	SERIES: 3,
	COLOR: 4,
	CONSTANTS: 5,
	FACET: 6
};

// Uniform struct offsets (matching WGSL MarkConstants; size in uniform-sizes.ts)
const UNIFORM_OFFSETS = {
	POINT_COUNT: 0, // u32
	COLOR_MODE: 4, // u32
	COLOR_SCALE_INDEX: 8, // u32
	ORIENTATION: 12, // u32 (0=vertical, 1=horizontal)
	CONSTANT_COLOR: 16, // vec4<f32>
	FILL_OPACITY: 32, // f32
	DOT_RADIUS: 36, // f32
	SHOW_BOTTOM_DOTS: 40, // u32 (0 or 1)
	FULL_DOMAIN_SPAN: 44, // f32
	GROUP_INDEX: 48, // u32
	ACTIVITY_SERIES_MODE: 52, // u32
	ACTIVITY_SERIES_SCALE_INDEX: 56, // u32
	ENTRANCE_AXIS: 60, // u32 (0 fades, 1 grows along x, 2 along y)
	GRID_BINS: 64, // u32 (0: the rows are runs)
	GRID_SERIES: 68, // u32
	SAMPLED: 72, // u32 (1: the rows are a transition's samples)
	LAYER_ALPHA: 76 // f32 (animated presence/handoff alpha; distinct from authored fillOpacity)
};

/**
 * What an areas driver draws from: what the component took as props. Each is
 * read through its property, so an object of getters over a mark's state
 * keeps the driver's effects tracking it.
 */
export interface AreasInputs {
	/**
	 * What the GPU counts the positions on each axis from, where they were
	 * made less it (MarkLifecycleV2.gpuOrigins): put in the commit as it is
	 * (RendererCommit.originX, originY). Absent: 0 on both.
	 */
	origins?: { readonly x: number; readonly y: number };
	/** The position along the area: a result's rows as an array, or a column already on the GPU bound where it is. */
	dimData: Float32Array | GpuColumn;
	topData: Float32Array;
	bottomData: Float32Array;
	seriesData?: Float32Array | null;
	colorValueData?: Float32Array | null;
	facetData?: Float32Array | null;
	dataVersion?: number;
	zIndex?: number;
	curve?: CurveType;
	fillOpacity?: number;
	dotRadius?: number;
	fullDomainSpan?: number;
	showBottomDots?: boolean;
	orientation?: 'vertical' | 'horizontal';
	colorMode?: number;
	colorScaleIndex?: number;
	/** The page-wide index of this mark's filter group: which run of a field's activity block it reads. */
	groupIndex?: number;
	/**
	 * The series scale selection activity is also read through, from
	 * `seriesData`: mode 1 and its index when the mark groups by a `by` of
	 * its own, mode 0 (no read) otherwise. MarkSeries decides.
	 */
	activitySeriesMode?: number;
	activitySeriesScaleIndex?: number;
	constantColor?: [number, number, number, number];
	markId?: string;
	/**
	 * Whether the area grows from 0 along its measure axis when its chart
	 * enters. False fades it in, for a band with bounds of its own.
	 */
	grow?: boolean;
	/**
	 * The mark's rebin source (MarkLifecycleV2.rebinSource), read here for
	 * how the rows are laid out: a grid's rows are ordered bin first, and a
	 * point's neighbour is then a series count away, not the next row.
	 * Absent, the rows are runs.
	 */
	rebinSource?: RebinSource | null;
	/**
	 * Whether the bottom edge is data (a stack's lower edge, an area between
	 * two columns) as opposed to the constant baseline. Data travels between
	 * results on a grid, as the top edge does; a baseline never changes, and
	 * is left a static buffer.
	 */
	bottomMoves?: boolean;
	/**
	 * How many series the mark's series scale has, when it groups by one:
	 * what an area of runs may have rows of. From the scale's domain, never
	 * from the rows. Absent with `seriesData`, an area of runs does not travel
	 * between results.
	 */
	seriesCount?: number;
	/**
	 * The series are a STACK, in series order: each band's bottom is the top
	 * of the one below it. A band that comes or goes between two results (a
	 * topN's series changing) then opens from, or closes onto, the edge it
	 * would sit on with no thickness, and does not appear over its neighbours.
	 */
	stacked?: boolean;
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
}

/** What a driver is handed in place of a component's context. */
export interface AreasContext {
	chartContext: ChartContext;
	webGPUContext: WebGPUCanvasContext;
	gpuCoordinator: GPUCoordinator;
}

export interface AreasDriver {
	/** Its renderer, once it is up: what an outline draws from. Reactive. */
	readonly renderer: BaseGPURenderer | null;
	/** Its store, once made: an outline draws the samples it draws. Not reactive: asked at each draw. */
	readonly columns: MarkColumns | null;
	/** Its renderer's failure message, if bringing it up threw. */
	readonly error: string | null;
	/** As the component's destroy: the renderer is retained by mark id, or destroyed. */
	destroy(): void;
}

/**
 * Make an areas driver. Inside an effect (its own effects are that effect's
 * children) and untracked: what it reads at construction (the curve, whether
 * the chart is faceted) is compiled into its shader, and another curve is
 * another driver.
 */
export function areasDriver(context: AreasContext, inputs: AreasInputs): AreasDriver {
	const { chartContext, webGPUContext, gpuCoordinator } = context;
	// The inputs by the names the props had, each tracking its getter.
	const originX = $derived(inputs.origins?.x ?? 0);
	const originY = $derived(inputs.origins?.y ?? 0);
	const dimData = $derived(inputs.dimData);
	const topData = $derived(inputs.topData);
	const bottomData = $derived(inputs.bottomData);
	const seriesData = $derived(inputs.seriesData ?? null);
	const colorValueData = $derived(inputs.colorValueData ?? null);
	const facetData = $derived(inputs.facetData ?? null);
	const dataVersion = $derived(inputs.dataVersion ?? 0);
	const zIndex = $derived(inputs.zIndex ?? 0);
	const curve = $derived(inputs.curve ?? 'linear');
	const fillOpacity = $derived(inputs.fillOpacity ?? 0.5);
	const dotRadius = $derived(inputs.dotRadius ?? 0);
	const fullDomainSpan = $derived(inputs.fullDomainSpan ?? 0);
	const showBottomDots = $derived(inputs.showBottomDots ?? false);
	const orientation = $derived(inputs.orientation ?? 'vertical');
	const colorMode = $derived(inputs.colorMode ?? 0);
	const colorScaleIndex = $derived(inputs.colorScaleIndex ?? 0);
	const groupIndex = $derived(inputs.groupIndex ?? 0);
	const activitySeriesMode = $derived(inputs.activitySeriesMode ?? 0);
	const activitySeriesScaleIndex = $derived(inputs.activitySeriesScaleIndex ?? 0);
	const constantColor = $derived(inputs.constantColor ?? DEFAULT_FILL_COLOR);
	const markId = $derived(inputs.markId ?? '');
	const grow = $derived(inputs.grow ?? false);
	const rebinSource = $derived(inputs.rebinSource ?? null);
	const bottomMoves = $derived(inputs.bottomMoves ?? true);
	const stacked = $derived(inputs.stacked ?? false);
	const seriesCount = $derived(inputs.seriesCount ?? 0);
	const seriesIdsOf = runSeriesIds();
	const landsFor = $derived(inputs.landsFor ?? 0);

	/** How the rows are laid out; a refused layout draws nothing (the lifecycle says why). */
	const rowLayout = $derived(rebinSource?.layout() ?? RUNS);

	const faceted = !!chartContext.fx;
	const baseMarkType = curve === 'linear' ? 'areas' : `areas-${curve}`;
	const effectiveMarkType = faceted ? `${baseMarkType}-faceted` : baseMarkType;

	/** The selection activity this shader reads; routing reads the same table. */
	const ACTIVITY_READS = activityReads('areas');

	// Faceted: the facet index buffer and its two discards (PathShaderLib).
	const FACET_WGSL = pathFacetWGSL(AREA_BINDINGS.FACET);

	const host = new RendererHost({
		markType: effectiveMarkType,
		webGPUContext,
		gpuCoordinator,
		chartContext,
		markId,
		zIndex,
		label: 'Areas',
		layerAlpha: { binding: AREA_BINDINGS.CONSTANTS, offset: UNIFORM_OFFSETS.LAYER_ALPHA },
		// Destroyed by this driver's destroy, not with a component.
		detached: true
	});
	const renderer = $derived(host.renderer);
	const initializationError = $derived(host.error);
	let areaGeometryBuffer: GPUBuffer;

	/**
	 * This area's columns as it draws them: its own rows, or a transition's
	 * samples while its shape travels (MarkColumns), both edges. Every commit
	 * goes through it, each binding asks it at the draw, and its outlines draw
	 * from it too. Made the first time it is needed (`ensureStore`).
	 */
	let store: MarkColumns | null = null;
	let destroyed = false;
	// Read once: the driver is made anew for another orientation's mark.
	const alongDimX = orientation !== 'horizontal';
	/** The uniform for `count` samples drawn as runs: this area's style, no grid. */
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
	/** One sub-segment's quad: what a sample is drawn with (its dots are hidden). */
	const SAMPLED_VERTICES = 6;
	/**
	 * By the commit below or by `ready`, whichever runs first: the renderer's
	 * resources are announced before `ready` is called.
	 */
	function ensureStore(r: BaseGPURenderer): MarkColumns | null {
		if (store || destroyed) return store;
		const bindings = {
			dim: AREA_BINDINGS.DIM,
			value: AREA_BINDINGS.TOP,
			bottom: AREA_BINDINGS.BOTTOM,
			series: AREA_BINDINGS.SERIES,
			colour: AREA_BINDINGS.COLOR,
			facet: AREA_BINDINGS.FACET,
			constants: AREA_BINDINGS.CONSTANTS
		};
		const columns = new MarkColumns({
			device: webGPUContext.getDevice()!,
			host: gpuCoordinator,
			label: `areas-${markId || crypto.randomUUID()}`,
			renderer: () => host.renderer ?? null,
			charts: () => r.flushCharts() as string[],
			curve,
			swap: !alongDimX,
			faceted,
			area: true,
			// Asked at each start: untracked there, it follows the mark.
			seam: () => stacked,
			bindings,
			...pathStoreScales(chartContext, alongDimX),
			constantsFor: sampleConstants
		});
		store = columns;
		// Every binding asks the store at the draw: the samples' buffer while
		// a transition's are drawn, this renderer's own otherwise.
		const from = (name: ColumnName, binding: number) => () =>
			columns.buffer(name) ?? r.getBuffer(binding);
		(Object.keys(bindings) as ColumnName[]).forEach((name) => {
			if (name === 'facet' && !faceted) return;
			r.setExternalBinding(bindings[name], from(name, bindings[name]));
		});
		return store;
	}

	// Resolution and vertex count derived from curve type
	const resolution = getCurveResolution(curve);
	const areaVertexCount = 6 * resolution + 12; // 6N area + 6 top dot + 6 bottom dot
	// Pipeline variant key includes curve type for separate shader compilation
	// Area shader: filled quads between top and bottom boundaries along a dimension.
	// evaluateCurve() and CURVE_RESOLUTION are prepended from CurveShaderLib.
	// Orientation handled via uniform flag — all vertices take the same branch (zero divergence).
	function buildShaderCode() {
		return `
	  ${getCurveWGSL(curve)}

	  struct MarkConstants {
	    pointCount: u32,
	    colorMode: u32,
	    colorScaleIndex: u32,
	    orientation: u32,
	    constantColor: vec4<f32>,
	    fillOpacity: f32,
	    dotRadius: f32,
	    showBottomDots: u32,
	    fullDomainSpan: f32,
	    groupIndex: u32, // Page-wide filter group index, for activity reads
	    // The series scale selection activity is also read through, for a by of
	    // its own; mode 0 reads nothing.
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
	    // from authored fillOpacity.
	    layerAlpha: f32
	  };
	  @group(1) @binding(5) var<uniform> markConstants: MarkConstants;

	  struct VertexOutput {
	    @builtin(position) position: vec4<f32>,
	    @location(0) colorValue: f32,
	    @location(1) alpha: f32,
	    @location(2) circleUV: vec2<f32>,
	    @location(3) circleRadius: f32
	  };

	  @group(1) @binding(0) var<storage, read> dimValues: array<f32>;
	  @group(1) @binding(1) var<storage, read> topValues: array<f32>;
	  @group(1) @binding(2) var<storage, read> bottomValues: array<f32>;
	  @group(1) @binding(3) var<storage, read> seriesValues: array<f32>;
	  @group(1) @binding(4) var<storage, read> colorValues: array<f32>;
	  {{FACET_BINDING}}

	  ${NAN_WGSL}
	  ${PATH_WGSL}

	  // Map (dimension, boundary) to (x, y) based on orientation
	  fn makePoint(dimVal: f32, boundaryVal: f32) -> vec2<f32> {
	    if (markConstants.orientation == 0u) {
	      // Vertical: dim is X, boundary is Y
	      return vec2<f32>(dimVal, boundaryVal);
	    } else {
	      // Horizontal: dim is Y, boundary is X
	      return vec2<f32>(boundaryVal, dimVal);
	    }
	  }

	  // A point projected to pixels as it is during the chart's entrance: pulled
	  // toward 0 on the measure axis while the area grows.
	  fn enterPx(p: vec2<f32>) -> vec2<f32> {
	    return entrancePosition(projectToPixels(p), markConstants.entranceAxis);
	  }

	  const DISCARD_POS = vec4<f32>(2.0, 2.0, 2.0, 1.0);

	  @vertex
	  fn vertexMain(
	    @location(0) quadCorner: vec2<f32>,
	    @builtin(instance_index) instanceIdx: u32,
	    @builtin(vertex_index) vertexIdx: u32
	  ) -> VertexOutput {
	    let pointCount = markConstants.pointCount;

	    // The row this instance draws from: itself in runs, by bin and series in a grid.
	    let path = pathRow(instanceIdx);
	    let rowIdx = path.row;
	    {{FACET_DISCARD}}
	    let circleStart = CURVE_RESOLUTION * 6u;
	    let isTopCircle = vertexIdx >= circleStart && vertexIdx < circleStart + 6u;
	    let isBottomCircle = vertexIdx >= circleStart + 6u;
	    let isCircle = isTopCircle || isBottomCircle;

	    // === DOT CIRCLES (vertices 6N..6N+5 top, 6N+6..6N+11 bottom) ===
	    let sampled = markConstants.sampled != 0u;
	    if (isCircle) {
	      // Samples have no dots. (They are drawn with the first six vertices
	      // alone, so this is not reached for them: said here all the same.)
	      if (sampled || markConstants.dotRadius == 0.0 || instanceIdx >= pointCount) {
	        var output: VertexOutput;
	        output.position = DISCARD_POS;
	        return output;
	      }
	      if (isBottomCircle && markConstants.showBottomDots == 0u) {
	        var output: VertexOutput;
	        output.position = DISCARD_POS;
	        return output;
	      }
	      let dim = dimValues[rowIdx];
	      let boundary = select(topValues[rowIdx], bottomValues[rowIdx], isBottomCircle);
	      if (isNaN(dim) || isNaN(boundary)) {
	        var output: VertexOutput;
	        output.position = DISCARD_POS;
	        return output;
	      }
	      let center = enterPx(makePoint(dim, boundary));

	      var circleR: f32;
	      if (markConstants.dotRadius < 0.0) {
	        // Auto-dots: heuristic density fade (no M4 for Areas)
	        let baseR = abs(markConstants.dotRadius) * frameUniforms.devicePixelRatio;
	        // Select primary axis based on orientation
	        var viewSpan: f32;
	        var pixelSpan: f32;
	        if (markConstants.orientation == 0u) {
	          let scale = chartScaleX();
	          viewSpan = scale.p2 - scale.p1;
	          pixelSpan = (frameUniforms.rangeMax.x - frameUniforms.rangeMin.x)
	            * frameUniforms.devicePixelRatio;
	        } else {
	          let scale = chartScaleY();
	          viewSpan = scale.p2 - scale.p1;
	          pixelSpan = (frameUniforms.rangeMax.y - frameUniforms.rangeMin.y)
	            * frameUniforms.devicePixelRatio;
	        }
	        let frac = select(1.0, viewSpan / markConstants.fullDomainSpan,
	          markConstants.fullDomainSpan > 0.0);
	        // Points along the axis: a grid's bins, not its rows (every series has them all).
	        let pointsAlong = select(markConstants.pointCount, markConstants.gridBins, pathIsGrid());
	        let pointsInView = f32(pointsAlong) * frac;
	        let avgSpacing = pixelSpan / max(pointsInView, 1.0);
	        let t = smoothstep(8.0, 30.0, avgSpacing);
	        circleR = baseR * t;
	      } else {
	        circleR = markConstants.dotRadius * frameUniforms.devicePixelRatio;
	      }
	      let pos = center + quadCorner * circleR * 1.2;

	      var output: VertexOutput;
	      output.position = pixelsToClip(pos);
	      output.colorValue = colorValues[rowIdx];
	      output.alpha = markConstants.layerAlpha * entranceAlpha(markConstants.entranceAxis) * selectionDim(
	        ${connectedActivityWGSL(ACTIVITY_READS, {
						color: 'markConstants.colorMode, markConstants.colorScaleIndex, colorValues[rowIdx]',
						series:
							'markConstants.activitySeriesMode, markConstants.activitySeriesScaleIndex, seriesValues[rowIdx]',
						group: 'markConstants.groupIndex'
					})}
	      );
	      output.circleUV = quadCorner;
	      output.circleRadius = circleR;
	      return output;
	    }

	    // === AREA FILL SUB-QUADS (vertices 0 .. 6N-1) ===
	    let currIdx = rowIdx;
	    let nextIdx = rowIdx + path.step;

	    // The last point along its path has no next segment
	    if (pathEnds(path)) {
	      var output: VertexOutput;
	      output.position = DISCARD_POS;
	      return output;
	    }
	    {{FACET_BOUNDARY}}

	    // Series boundary check
	    let seriesCurr = seriesValues[currIdx];
	    let seriesNext = seriesValues[nextIdx];
	    if (seriesCurr != seriesNext) {
	      var output: VertexOutput;
	      output.position = DISCARD_POS;
	      return output;
	    }

	    // Read current and next data
	    let dimCurr = dimValues[currIdx];
	    let dimNext = dimValues[nextIdx];
	    let topCurr = topValues[currIdx];
	    let topNext = topValues[nextIdx];
	    let botCurr = bottomValues[currIdx];
	    let botNext = bottomValues[nextIdx];

	    // NaN check
	    if (isNaN(dimCurr) || isNaN(dimNext) ||
	        isNaN(topCurr) || isNaN(topNext) ||
	        isNaN(botCurr) || isNaN(botNext)) {
	      var output: VertexOutput;
	      output.position = DISCARD_POS;
	      return output;
	    }

	    // Project segment endpoints for adaptive resolution
	    let topPxCurr = enterPx(makePoint(dimCurr, topCurr));
	    let topPxNext = enterPx(makePoint(dimNext, topNext));
	    let botPxCurr = enterPx(makePoint(dimCurr, botCurr));
	    let botPxNext = enterPx(makePoint(dimNext, botNext));

	    // Adaptive sub-segment resolution: more segments for longer pixel spans.
	    // Use the longer of top/bottom chord for resolution calculation.
	    let subSegIdx = vertexIdx / 6u;
	    var effectiveRes: u32;
	    if (sampled) {
	      effectiveRes = 1u;
	    } else if (CURVE_RESOLUTION > 3u) {
	      let chordPixelLen = max(length(topPxNext - topPxCurr), length(botPxNext - botPxCurr));
	      effectiveRes = clamp(u32(ceil(chordPixelLen / 4.0)), 1u, CURVE_RESOLUTION);
	    } else {
	      effectiveRes = CURVE_RESOLUTION;
	    }

	    if (subSegIdx >= effectiveRes) {
	      var output: VertexOutput;
	      output.position = DISCARD_POS;
	      return output;
	    }

	    // Compute t for this vertex from effective resolution (not geometry buffer)
	    let subSegSize = 1.0 / f32(effectiveRes);
	    let tLeft = f32(subSegIdx) * subSegSize;
	    let tRight = tLeft + subSegSize;
	    let localVert = vertexIdx % 6u;
	    let isRight = localVert == 1u || localVert == 3u || localVert == 4u;
	    let t = select(tLeft, tRight, isRight);

	    // Both boundaries at t. Samples: the two points, straight. No
	    // neighbour is read: none is needed, and a curve that reads its
	    // neighbours would drop a sample's segment beside a gap.
	    var topPos = select(topPxCurr, topPxNext, isRight);
	    var botPos = select(botPxCurr, botPxNext, isRight);
	    if (!sampled) {
	      // Neighbour indices for the curve, clamped at the ends of the series
	      let prevIdx = pathPrev(path, seriesCurr);
	      let afterIdx = pathAfter(path, seriesNext);

	      // Read neighbor dimension values and project control points
	      let dimPrev = dimValues[prevIdx];
	      let dimAfter = dimValues[afterIdx];

	      let topPxPrev = enterPx(makePoint(dimPrev, topValues[prevIdx]));
	      let topPxAfter = enterPx(makePoint(dimAfter, topValues[afterIdx]));
	      let botPxPrev = enterPx(makePoint(dimPrev, bottomValues[prevIdx]));
	      let botPxAfter = enterPx(makePoint(dimAfter, bottomValues[afterIdx]));

	      // Evaluate both boundary curves at t
	      topPos = evaluateCurve(topPxPrev, topPxCurr, topPxNext, topPxAfter, t);
	      botPos = evaluateCurve(botPxPrev, botPxCurr, botPxNext, botPxAfter, t);
	    }

	    // Interpolate between bottom and top: quadCorner.y = 0 (bottom) or 1 (top)
	    let finalPos = mix(botPos, topPos, quadCorner.y);

	    var output: VertexOutput;
	    output.position = pixelsToClip(finalPos);
	    output.colorValue = colorValues[currIdx];
	    output.alpha = markConstants.fillOpacity * markConstants.layerAlpha * entranceAlpha(markConstants.entranceAxis) * selectionDim(
	      ${connectedActivityWGSL(ACTIVITY_READS, {
					color: 'markConstants.colorMode, markConstants.colorScaleIndex, colorValues[currIdx]',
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

	    // Circle SDF: circleUV is (-2,-2) for area fragments, (-1..1) for dots
	    if (input.circleUV.x > -1.5) {
	      let dist = length(input.circleUV);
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

	const areasShaderCode = buildShaderCode()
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
		{ binding: AREA_BINDINGS.DIM, type: 'read-only-storage', visibility: GPUShaderStage.VERTEX },
		{ binding: AREA_BINDINGS.TOP, type: 'read-only-storage', visibility: GPUShaderStage.VERTEX },
		{ binding: AREA_BINDINGS.BOTTOM, type: 'read-only-storage', visibility: GPUShaderStage.VERTEX },
		{ binding: AREA_BINDINGS.SERIES, type: 'read-only-storage', visibility: GPUShaderStage.VERTEX },
		{ binding: AREA_BINDINGS.COLOR, type: 'read-only-storage', visibility: GPUShaderStage.VERTEX },
		{
			binding: AREA_BINDINGS.CONSTANTS,
			type: 'uniform',
			visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT
		}
	];

	const dataBindingConfig = faceted
		? [
				...baseDataBindingConfig,
				{
					binding: AREA_BINDINGS.FACET,
					type: 'read-only-storage',
					visibility: GPUShaderStage.VERTEX
				}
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
	// The edges: on a grid they TRAVEL from what is drawn to the new result, as
	// ONE write per data update, so one update starts one transition and both
	// edges of a stacked band move on one clock. The dim's values go with it:
	// they are how a result of another layout is noticed and snapped. Measured
	// on the value axis, so they resolve in pixel space and glide while that
	// axis refits. A bottom that is the baseline stays static. Runs are
	// replaced.
	const SCALED_EDGES = [AREA_BINDINGS.TOP, AREA_BINDINGS.BOTTOM];
	const SCALED_TOP = [AREA_BINDINGS.TOP];
	const lands = landingTracker();
	/** Zeros for a series or colour not yet arrived: one array while the row count stays. */
	let zeros: Float32Array | null = null;
	$effect(() => {
		if (!renderer?.resourcesCreated) return;
		// Whole or not made: until the columns this mark uses are all there,
		// what was committed last stays drawn. Series, colour and facet are
		// left out by a mark that has none (zeros stand in for the first two).
		if (!dimData || !topData || !bottomData) return;
		// A column on the GPU is there once it has a buffer: reading its
		// `version` runs this again when it does.
		if (!(dimData instanceof Float32Array) && !columnReady(dimData)) return;
		if (colorMode === 1 && !colorValueData) return;

		const columns: [number, ColumnData][] = [[AREA_BINDINGS.DIM, dimData]];
		// Once per data version, whichever branch below reads it.
		const landing = lands(inputs.rowsVersion ?? dataVersion, landsFor);
		let morphed: RendererCommit['morphed'] = null;
		// Folded rows are matched by their positions as an array: a column on
		// the GPU (no mark gives one on a grid) is drawn as it is.
		if (foldsBetweenUpdates(rowLayout) && dimData instanceof Float32Array) {
			morphed = {
				bandAxis: orientation === 'horizontal' ? 'y' : 'x',
				bandIds: dimData,
				channels: bottomMoves
					? [
							[AREA_BINDINGS.TOP, topData],
							[AREA_BINDINGS.BOTTOM, bottomData]
						]
					: [[AREA_BINDINGS.TOP, topData]],
				land: landing ? 'all' : undefined,
				scaled: bottomMoves ? SCALED_EDGES : SCALED_TOP
			};
			if (!bottomMoves) columns.push([AREA_BINDINGS.BOTTOM, bottomData]);
		} else {
			columns.push([AREA_BINDINGS.TOP, topData], [AREA_BINDINGS.BOTTOM, bottomData]);
		}
		// Series and colour are zeros until their data arrives: one array, kept
		// while the row count stays (so it is not uploaded again), at least one
		// element (a buffer of no bytes cannot be bound).
		const rows = Math.max(1, dimData.length);
		if ((!seriesData || !colorValueData) && zeros?.length !== rows) zeros = new Float32Array(rows);
		columns.push([AREA_BINDINGS.SERIES, seriesData ?? zeros!]);
		columns.push([AREA_BINDINGS.COLOR, colorValueData ?? zeros!]);
		if (facetData) columns.push([AREA_BINDINGS.FACET, facetData]);

		const buffer = new ArrayBuffer(UNIFORM_BYTES.areasMarkConstants);
		const view = new DataView(buffer);
		const LE = true;

		view.setUint32(UNIFORM_OFFSETS.POINT_COUNT, dimData.length, LE);
		view.setUint32(UNIFORM_OFFSETS.COLOR_MODE, colorMode, LE);
		view.setUint32(UNIFORM_OFFSETS.COLOR_SCALE_INDEX, colorScaleIndex, LE);
		view.setUint32(UNIFORM_OFFSETS.GROUP_INDEX, groupIndex, LE);
		view.setUint32(UNIFORM_OFFSETS.ACTIVITY_SERIES_MODE, activitySeriesMode, LE);
		view.setUint32(UNIFORM_OFFSETS.ACTIVITY_SERIES_SCALE_INDEX, activitySeriesScaleIndex, LE);
		view.setUint32(UNIFORM_OFFSETS.ORIENTATION, orientation === 'horizontal' ? 1 : 0, LE);
		// Grows along the boundary axis: y for a vertical area, x for a horizontal one.
		view.setUint32(
			UNIFORM_OFFSETS.ENTRANCE_AXIS,
			grow ? (orientation === 'horizontal' ? 1 : 2) : 0,
			LE
		);
		view.setFloat32(UNIFORM_OFFSETS.CONSTANT_COLOR + 0, constantColor[0], LE);
		view.setFloat32(UNIFORM_OFFSETS.CONSTANT_COLOR + 4, constantColor[1], LE);
		view.setFloat32(UNIFORM_OFFSETS.CONSTANT_COLOR + 8, constantColor[2], LE);
		view.setFloat32(UNIFORM_OFFSETS.CONSTANT_COLOR + 12, constantColor[3], LE);
		view.setFloat32(UNIFORM_OFFSETS.FILL_OPACITY, fillOpacity, LE);
		view.setFloat32(UNIFORM_OFFSETS.DOT_RADIUS, dotRadius, LE);
		view.setUint32(UNIFORM_OFFSETS.SHOW_BOTTOM_DOTS, showBottomDots ? 1 : 0, LE);
		view.setFloat32(UNIFORM_OFFSETS.FULL_DOMAIN_SPAN, fullDomainSpan, LE);
		const grid = rowLayout.kind === 'grid' ? rowLayout : null;
		view.setUint32(UNIFORM_OFFSETS.GRID_BINS, grid?.bins ?? 0, LE);
		view.setUint32(UNIFORM_OFFSETS.GRID_SERIES, grid?.series ?? 0, LE);
		view.setFloat32(UNIFORM_OFFSETS.LAYER_ALPHA, 1, LE);

		// The count is the number of data points (the last instance of a series
		// discards). None for a layout the lifecycle refused: its rows cannot
		// be joined.
		const drawable = rowLayout.kind !== 'refused' && dimData.length > 1;

		const commit: RendererCommit = {
			binning: {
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
			uniforms: [[AREA_BINDINGS.CONSTANTS, new Uint8Array(buffer)]],
			count: drawable ? dimData.length : 0
		};
		const columnsStore = ensureStore(renderer);
		if (!columnsStore) {
			renderer.commit(commit);
			return;
		}
		// What the store needs to know of these rows, to resample them.
		let said: CommitRows | null = null;
		if (rowLayout.kind === 'grid') {
			said = {
				count: dimData.length,
				layout: rowLayout,
				// A grid's rows are bin first: its series are its first rows.
				seriesIds: seriesData ? Array.from(seriesData.subarray(0, rowLayout.series)) : [0],
				// A stack's bands: which of them there are and over which
				// bins, since one a topN left out keeps its rows and its id,
				// and a share of an empty total is a gap at a band's end.
				extents: stacked ? gridExtents(topData, rowLayout) : undefined,
				// The rebin source's word, asked without holding and untracked
				// (it reads the lifecycle's state): any decision at all says the
				// rows are not the ones on screen.
				rowsMoved: rebinSource ? untrack(() => rebinSource.takeRebin(false)) !== null : false,
				lands: landing
			};
		} else if (rowLayout.kind === 'runs' && drawable) {
			// Runs: an unbinned aggregate (a sum a date), or bins finer than
			// padding holds. Their series are the scale's, with the NULL series:
			// no row is read for them. Faceted, their facets are the facet
			// scale's ids, the same for every result; none said until the facet
			// column and scale are there. Only AGGREGATES are a shape that
			// moved; the data's own rows stay where they are under a filter, and
			// nothing travels (LinesDriver says the same).
			// Untracked: read for this result, not followed (the facet scale is not
			// this effect's to re-run on).
			const facets = faceted ? untrack(() => chartContext.facetBandScale?.idSpan ?? 0) : 1;
			const facetsReady = !faceted || (!!facetData && facets > 0);
			if ((!seriesData || seriesCount > 0) && facetsReady) {
				const moved = rebinSource ? untrack(() => rebinSource.aggregated?.() ?? false) : false;
				said = {
					count: dimData.length,
					layout: rowLayout,
					seriesIds: seriesData ? seriesIdsOf(seriesCount) : ONE_SERIES,
					facets,
					rowsMoved: moved,
					lands: landing,
					// The longest series in one facet, read from aggregated rows
					// only and only when one travels.
					points: runPoints(seriesData, dimData.length, moved, faceted ? facetData : null)
				};
			}
		}
		columnsStore.commit(commit, said);
	});

	// Facet layer registration (reactive — fires when FacetCells resolve)
	$effect(() => {
		if (!renderer?.resourcesCreated || !faceted) return;
		const ids = chartContext.facetChartIds;
		if (!ids?.length) return;
		renderer.registerFacetLayers(ids, drawAreas);
	});

	// Geometry: N sub-segment quads (6N vertices) + 2 dot circle quads (12 vertices).
	// Sub-segment quads: quadCorner.x = t value [0..1], .y = boundary {0=bottom, 1=top}
	// Circle quads: quadCorner = [-1..1] for SDF (top at 6N, bottom at 6N+6)
	function createAreaGeometry(res: number) {
		const verts = [];
		for (let i = 0; i < res; i++) {
			const tLeft = i / res;
			const tRight = (i + 1) / res;
			// prettier-ignore
			verts.push(
				tLeft, 0,   tRight, 0,   tLeft, 1,
				tRight, 0,  tRight, 1,   tLeft, 1
			);
		}
		// Top circle quad (vertices 6N to 6N+5)
		// prettier-ignore
		verts.push(
			-1, -1,   1, -1,  -1,  1,
			 1, -1,   1,  1,  -1,  1
		);
		// Bottom circle quad (vertices 6N+6 to 6N+11)
		// prettier-ignore
		verts.push(
			-1, -1,   1, -1,  -1,  1,
			 1, -1,   1,  1,  -1,  1
		);
		return new Float32Array(verts);
	}

	function initializeGeometry() {
		const device = webGPUContext.getDevice();
		const areaVertices = createAreaGeometry(resolution);
		areaGeometryBuffer = device.createBuffer({
			size: areaVertices.byteLength,
			usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
			label: `areas-geometry-${curve}`
		});
		device.queue.writeBuffer(areaGeometryBuffer, 0, areaVertices);
	}

	function drawAreas(passEncoder: GPURenderPassEncoder) {
		// The samples while a transition's are drawn, the rows otherwise.
		const samples = store?.drawing ? store : null;
		const count = samples ? samples.count : renderer.instanceCount;
		if (!areaGeometryBuffer || count === 0) return;
		if (store || renderer.bindsElsewhere) {
			// Nothing to draw until every buffer is there. Set again after the
			// sync: a rebuild this frame replaced the bind group the coordinator
			// set before calling this.
			if (!renderer.syncExternal()) return;
			passEncoder.setBindGroup(1, renderer.perDataBindGroup!);
		}
		passEncoder.setVertexBuffer(0, areaGeometryBuffer);
		passEncoder.draw(samples ? SAMPLED_VERTICES : areaVertexCount, count);
	}

	// As the component mounted: the renderer, its geometry, its layer.
	void host.mount({
		init: {
			markShaderCode: areasShaderCode,
			vertexBufferLayout,
			dataBindingConfig,
			rendererDefinition: areaRendererDefinition
		},
		async ready(r) {
			initializeGeometry();

			// Non-faceted: register with the single chart canvas.
			// Faceted: registration handled by the reactive $effect above.
			if (!faceted) r.registerLayer(drawAreas);

			// Series and colour are in the commit (zeros until their data).

			ensureStore(r);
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
		host.destroy();
		// From the host and the inputs, not through this function's deriveds:
		// it runs as the effect that made the driver is torn down, after them.
		const r = host.renderer;
		const id = inputs.markId ?? '';
		const agb = areaGeometryBuffer;
		const retained =
			r &&
			id &&
			gpuCoordinator?.retainRenderer(id, {
				destroy() {
					agb?.destroy();
					r.destroy();
				}
			});
		if (retained) return;
		if (agb) agb.destroy();
		if (r) r.destroy();
	};

	return {
		get renderer() {
			return renderer ?? null;
		},
		get columns() {
			return store;
		},
		get error() {
			return initializationError;
		},
		destroy
	};
}
