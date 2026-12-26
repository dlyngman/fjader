import { isNegativeOrNanExpr } from '$lib/gpu/NanShaderLib';
import { UNIFORM_BYTES } from './uniform-sizes';
import type { LabelRendererHolder } from '../labels/LabelRendererHolder.svelte';
import { RendererHost } from './RendererHost.svelte';
import type { GPUCoordinator } from '$lib/gpu';
import type { RendererCommit } from './BaseGPURenderer.svelte';
import { landingTracker } from './path-fold';
import { DEFAULT_FILL_COLOR } from '$lib/scales/color-utils';
import type { ChartContext, WebGPUCanvasContext } from '$lib/types';
import type { SplitProp } from '../marks/lifecycle/other-rows.svelte';
import type { RebinSource } from '$lib/gpu/bin-remap';
import {
	GROUPED_BAND_WGSL,
	type SubBands,
	bandSpreadWGSL,
	SPREAD_GROUPED,
	spreadConstants,
	type SpreadPlace
} from '$lib/gpu/sub-band';
import { LANE_WGSL } from '$lib/gpu/lane-code';
import type { ChannelScale } from '$lib/gpu/MorphedChannels';
import { rectColumns } from './rect-columns';
import {
	activityReads,
	groupActivityWGSL,
	markActivityWGSL,
	otherRowActivityWGSL
} from './activity-reads';
import {
	BOX_RECORD_STRIDE,
	BOX_RECORD_WGSL,
	PLACEMENT_WORKGROUP,
	type PlacementConfig
} from '$lib/gpu/placement';
import type { PickSource } from '$lib/gpu/Picks';

/** What a rects driver draws from: the mark's state, each read through its getter. */
export interface RectsInputs {
	/**
	 * The band axis's rows by identity, where that is not their lower edge as
	 * uploaded: a time-binned axis's exact lower edges (seconds from the
	 * scale's origin, a Float64Array), which name a bin whatever f32 it is
	 * drawn at. Absent or null: the lower edge's own array.
	 */
	bandIds?: ArrayLike<number> | null;
	/**
	 * What the GPU counts the positions on each axis from, where they were
	 * made less it (MarkLifecycleV2.gpuOrigins): put in the commit as it is
	 * (RendererCommit.originX, originY). Absent: 0 on both.
	 */
	origins?: { readonly x: number; readonly y: number };
	x0Data: Float32Array;
	x1Data: Float32Array;
	y0Data: Float32Array;
	y1Data: Float32Array;
	colorValueData: Float32Array | null;
	alphaData: Float32Array | null;
	/**
	 * The mark's opacity, multiplying each row's alpha: a renderer uniform,
	 * eased when it changes (rects dimmed under a layer), no commit. Default 1.
	 */
	opacity?: number;
	/**
	 * A bar's selected share per row (see BINDINGS.SHARE), or null for none: a
	 * bar mark with a topN Other bucket passes its lifecycle's `otherRows.split`.
	 * The fragment draws the bar above the share dimmed.
	 */
	share?: SplitProp | null;
	facetData?: Float32Array | null;
	dataVersion: number;
	/**
	 * The data version whose first write lands without morphing, or 0: a
	 * catch-up result (MarkLifecycleV2.landsFor). Later writes of that version
	 * animate as usual.
	 */
	landsFor?: number;
	/**
	 * A binned mark's rebins (MarkLifecycleV2.rebinSource): the renderer
	 * asks it once per data version written, so a rebin's bars start where
	 * the old bars they cover were drawn. Bars span their bins: `interval`.
	 */
	rebinSource?: RebinSource | null;
	zIndex?: number;
	colorMode?: number;
	colorScaleIndex?: number;
	/** The page-wide index of this mark's filter group: which run of a field's activity block it reads. */
	groupIndex?: number;
	constantColor?: [number, number, number, number];
	inset?: number;
	dx?: number;
	dy?: number;
	markId?: string;
	/**
	 * The band axis, when this mark's rows are one per category in category
	 * order and may therefore morph; or a histogram's binned axis, one row per
	 * bin in bin order. null to morph nothing.
	 *
	 * The OTHER axis's channels morph. The band's never do: they carry a
	 * category id that the shader resolves through the slot table, and
	 * interpolating an identity produces a fraction that resolves to some
	 * other category. Position already animates, through the slot table. A
	 * bin's edges do not change under a filter; a rebin changes the rows,
	 * which follow it through the renderer's binning (`rebinSource`).
	 */
	bandAxis?: 'x' | 'y' | null;
	/**
	 * The axis this mark bins, when it does (a histogram), as known when it
	 * mounts: read once, it picks the pipeline. A binned mark's pipeline
	 * reads per-rect seams, so the pieces of a bar a merge cuts draw flush
	 * at the cut (BinCut.seams). Every other mark's pipeline is unchanged.
	 */
	binnedAxis?: 'x' | 'y' | null;
	/**
	 * The axis this mark grows along when its chart enters: its measure axis,
	 * for bars and histograms anchored at 0. null fades it in instead, for
	 * rects with bounds of their own (a Gantt bar has no 0 to grow from).
	 */
	grow?: 'x' | 'y' | null;
	/**
	 * The sub-band of its band each row is drawn in (a grouped bar). Read from
	 * the band axis's second channel, which holds the band's id again and is
	 * not read on a band axis: the grouping category's id, in no buffer of its own.
	 */
	subBands?: SubBands | null;
	/**
	 * The band axis a violin's bars are spread across, or null for any other rect.
	 * Read once: it is compiled into the shaders. On that axis the first channel
	 * is each row's lane and the second its spread, on the size slot of
	 * `spreadPlace`; the other axis's two are its bin's edges.
	 */
	spreadBand?: 'x' | 'y' | null;
	/** Where they stand in their band. */
	spreadPlace?: SpreadPlace | null;
	/** That slot's scale: what the spread travels on between results. */
	spreadScale?: ChannelScale | null;
	/** What the rows are of, for a pick to hand back (RendererCommit.rows). Absent or null: not picked from. */
	rows?: unknown;
	/** The mark's label host, which this renderer fills in while ready. Read once. */
	labelHost?: LabelRendererHolder | null;
	/** Called once the latest commit is on the GPU and at rest (for crossfade handoffs). */
	onRest?: (() => void) | null;
}

/** What a driver is handed in place of a component's context. */
export interface RectsContext {
	chartContext: ChartContext;
	webGPUContext: WebGPUCanvasContext;
	gpuCoordinator: GPUCoordinator;
}

export interface RectsDriver {
	/** Its renderer's failure message, if bringing it up threw. */
	readonly error: string | null;
	/** The boxes on screen, to pick a row from; null while nothing is drawn. */
	pickSource(): PickSource | null;
	/** As the component's destroy: the renderer is retained by mark id, or destroyed. */
	destroy(): void;
}

/**
 * Make a rects driver. Inside an effect (its own effects are that effect's
 * children) and untracked: whether the chart is faceted, and the axis it
 * bins, are compiled into its shader.
 *
 * One commit a data version: the columns, the channels that travel on a band
 * axis, the Other share, the labels' columns (its label host's), the facet
 * index, the uniform, the count and the binning reach the GPU together, in
 * the frame (BaseGPURenderer.commit). A hold, a cut and a swap carry the
 * labels with the bars by construction.
 */
export function rectsDriver(context: RectsContext, inputs: RectsInputs): RectsDriver {
	const rectRendererDefinition = {
		x: { concept: 'extent', channels: ['x0', 'x1'] },
		y: { concept: 'extent', channels: ['y0', 'y1'] },
		placeholders: { x: '{{X_AXIS_LOGIC}}', y: '{{Y_AXIS_LOGIC}}' }
	};

	// Named Bindings for safety
	const BINDINGS = {
		X0: 0,
		X1: 1,
		Y0: 2,
		Y1: 3,
		COLOR: 4,
		ALPHA: 5,
		CONSTANTS: 6,
		/**
		 * An Other bar's selected share, per row: 0 on rows that are not an Other
		 * (so the zero-filled stand-in buffer means "no split anywhere"), `1 +
		 * share` on one. Morphed with the bar's length.
		 */
		SHARE: 7,
		/**
		 * Each drawn row's placed geometry and appearance (RECORD_WGSL), written
		 * by the placement kernels and read by the draw. The draw binds only this
		 * and the constants: its vertex stage holds 2 storage buffers (this and
		 * the shared slot table), where it held all 8 when it placed rows itself.
		 */
		RECORD: 8,
		/** The kernels' seams (from their vertex slot) and facet indices. */
		SEAMS: 9,
		FACET: 10,
		/** A violin's bars': where they stand in their band. The geometry kernel's uniform. */
		SPREAD: 11
	};

	const RECORD_STRIDE = BOX_RECORD_STRIDE;

	// Facet indices: vertex slot 1. The draw reads them as an instance attribute
	// (its facet discard); the faceted kernels bind the same buffer as storage,
	// which is why vertex-slot buffers are created with STORAGE usage too.
	const FACET_VERTEX_SLOT = 1;

	// Uniform struct offsets (matching WGSL MarkConstants layout)
	const UNIFORM_OFFSETS = {
		COLOR_MODE: 0,
		COLOR_SCALE_INDEX: 4,
		INSET: 8,
		GROUP_INDEX: 12,
		CONSTANT_COLOR: 16,
		DX: 32,
		DY: 36,
		OTHER_COLOR_ON_BAND: 40,
		SPLIT_ALONG_X: 44,
		ENTRANCE_AXIS: 48,
		SEAM_FADE: 52,
		LAYER_ALPHA: 56,
		OPACITY: 60,
		SUB_BAND_AXIS: 64,
		SUB_BAND_COUNT: 68,
		GROUP_SCALE_INDEX: 72
	};

	const { chartContext, webGPUContext, gpuCoordinator } = context;
	// The inputs by the names the props had, each tracking its getter.
	const bandIds = $derived(inputs.bandIds ?? null);
	const subBands = $derived(inputs.subBands ?? null);
	const originX = $derived(inputs.origins?.x ?? 0);
	const originY = $derived(inputs.origins?.y ?? 0);
	const x0Data = $derived(inputs.x0Data);
	const x1Data = $derived(inputs.x1Data);
	const y0Data = $derived(inputs.y0Data);
	const y1Data = $derived(inputs.y1Data);
	const colorValueData = $derived(inputs.colorValueData ?? null);
	const alphaData = $derived(inputs.alphaData ?? null);
	const opacity = $derived(inputs.opacity ?? 1);
	const share = $derived(inputs.share ?? null);
	const facetData = $derived(inputs.facetData ?? null);
	const dataVersion = $derived(inputs.dataVersion);
	const landsFor = $derived(inputs.landsFor ?? 0);
	const rebinSource = $derived(inputs.rebinSource ?? null);
	const colorMode = $derived(inputs.colorMode ?? 0);
	const colorScaleIndex = $derived(inputs.colorScaleIndex ?? 0);
	const groupIndex = $derived(inputs.groupIndex ?? 0);
	const constantColor = $derived(inputs.constantColor ?? DEFAULT_FILL_COLOR);
	const inset = $derived(inputs.inset ?? 0);
	const dx = $derived(inputs.dx ?? 0);
	const dy = $derived(inputs.dy ?? 0);
	const bandAxis = $derived(inputs.bandAxis ?? null);
	const grow = $derived(inputs.grow ?? null);
	// Read once: the renderer, its pipeline and its label host are made with them.
	const markId = inputs.markId ?? '';
	const zIndex = inputs.zIndex ?? 0;
	const binnedAxis = inputs.binnedAxis ?? null;
	const labelHost = inputs.labelHost ?? null;
	const spreadBand = inputs.spreadBand ?? null;
	const spreadPlace = $derived(inputs.spreadPlace ?? null);

	const splitData = $derived(share?.data ?? null);
	const splitSlides = $derived(share?.slides ?? true);
	// Bars grouped on y run along x, so their split does too.
	const splitAlongX = $derived(share?.axis === 'y');
	const otherColorOnBand = $derived(share?.colorOnBand ?? false);

	const faceted = !!chartContext.fx;
	// The binned axis picks the pipeline, so it is read once, as the facet is.
	const seamAxis = binnedAxis;
	const SEAM_VERTEX_SLOT = faceted ? 2 : 1;
	const effectiveMarkType = `rects${faceted ? '-faceted' : ''}${seamAxis ? `-seams-${seamAxis}` : ''}${spreadBand ? `-spread-${spreadBand}` : ''}`;

	// --- Facet compile-time specialization ---
	// Facet index arrives as a vertex attribute (stepMode: instance), not a storage buffer.
	const FACET_DISCARD_WGSL = `
      // Facet filtering: discard vertices not belonging to this cell
      // A negative or NaN facet (a NULL facet: -1 when padded, NaN when kept) is no cell; u32() would put it in cell 0.
      if ((${isNegativeOrNanExpr('facetIdx')} || u32(facetIdx) != frameUniforms.activeFacetIdx)) {
        var degen: VertexOutput;
        degen.position = vec4<f32>(0.0, 0.0, 0.0, 0.0);
        return degen;
      }`;

	const host = new RendererHost({
		markType: effectiveMarkType,
		webGPUContext,
		gpuCoordinator,
		chartContext,
		markId,
		zIndex,
		label: 'Rects',
		layerAlpha: { binding: BINDINGS.CONSTANTS, offset: UNIFORM_OFFSETS.LAYER_ALPHA },
		opacity: { binding: BINDINGS.CONSTANTS, offset: UNIFORM_OFFSETS.OPACITY, value: () => opacity },
		// A rebin crossfade's outgoing rows keep the colour they were drawn with.
		colorScaleIndex: { binding: BINDINGS.CONSTANTS, offset: UNIFORM_OFFSETS.COLOR_SCALE_INDEX },
		// A violin's spread is measured on its own scale, not on the axis of its bands.
		valueScale: spreadBand ? () => inputs.spreadScale ?? null : undefined,
		getCommitRest: () => inputs.onRest,
		// The renderer this one replaces and is kept as (RendererHost.end).
		retainId: markId || undefined,
		geometry: { vertices: () => createRectGeometry(), label: 'rects-geometry' },
		draw: (pass) => drawRects(pass),
		faceted: faceted,
		// Destroyed by this driver's destroy, not with a component.
		detached: true
	});
	const renderer = $derived(host.renderer);
	const initializationError = $derived(host.error);

	const rectVertexCount = 6;

	/** The selection activities this shader reads; routing reads the same table. */
	const ACTIVITY_READS = activityReads('rects');

	/** A row as placed: the shared box record (gpu/placement.ts), which labels read too. */
	const RECORD_WGSL = BOX_RECORD_WGSL;

	const rectsShaderCode = `
    // MarkConstants uniform for per-mark configuration
    struct MarkConstants {
      colorMode: u32,           // 0 = constant, 1 = scale
      colorScaleIndex: u32,     // Index into colorConfigs
      inset: f32,               // Pixel inset on all sides
      groupIndex: u32,          // Page-wide filter group index, for activity reads
      constantColor: vec4<f32>, // Used when colorMode = 0
      dx: f32,                  // Horizontal pixel offset
      dy: f32,                  // Vertical pixel offset
      otherColorOnBand: u32,    // 1: an Other row skips its colour activity too
      splitAlongX: u32,         // 1: an Other bar splits along x (horizontal bars)
      entranceAxis: u32,        // 0: fades in, 1: grows along x, 2: along y
      seamFade: f32,            // Share of the inset on sibling seams (rebins)
      layerAlpha: f32,          // Animated presence/handoff alpha (BaseGPURenderer.fadeLayerTo)
      opacity: f32,             // The mark's opacity, eased (BaseGPURenderer.easeOpacityTo)
      subBandAxis: u32,         // 0: whole bands, 1: split along x, 2: along y
      subBandCount: f32,        // How many sub-bands a band is split into
      groupScaleIndex: u32,     // The grouping field's colour scale: its sub-band slots
    };
    @group(1) @binding(6) var<uniform> markConstants: MarkConstants;

    struct VertexOutput {
      @builtin(position) position: vec4<f32>,
      @location(0) colorValue: f32,   // Raw value for scale lookup
      @location(1) alpha: f32,
      // The Other bar's selected share, or -1 on every other row; and where this
      // fragment sits along the bar, 0 at its base, 1 at its end.
      @location(2) @interpolate(flat) share: f32,
      @location(3) along: f32,
      // An Other bar's unselected part: dimmed by the other fields' activity and
      // by the field's free slot, so it fades as the rest of the chart does.
      @location(4) alphaRest: f32,
    };

    ${RECORD_WGSL}
    @group(1) @binding(8) var<storage, read> records: array<Record>;

    // The row as the placement kernels left it this frame: corners only here.
    @vertex
    fn vertexMain(
      @location(0) rectCorner: vec2<f32>,
      @builtin(instance_index) instanceIdx: u32,
      {{FACET_PARAM}}
    ) -> VertexOutput {
      {{FACET_DISCARD}}
      let r = records[instanceIdx];
      let worldPos = vec2<f32>(mix(r.box.x, r.box.z, rectCorner.x), mix(r.box.y, r.box.w, rectCorner.y));

      var output: VertexOutput;
      output.position = pixelsToClip(worldPos);
      output.colorValue = r.colorValue;
      // Multiply the animated layerAlpha and opacity in vertexMain (every frame,
      // without re-dispatching the placement compute kernel).
      let fade = markConstants.layerAlpha * markConstants.opacity;
      output.alpha = r.alpha * fade;
      output.alphaRest = r.alphaRest * fade;
      // An Other row (share > 0) is drawn in two parts, mixed in the fragment
      // at its share; every other row is -1, one part.
      output.share = select(-1.0, r.share - 1.0, r.share > 0.5);
      output.along = select(rectCorner.y, rectCorner.x, markConstants.splitAlongX == 1u);
      return output;
    }

    @fragment
    fn fragmentMain(input: VertexOutput) -> @location(0) vec4<f32> {
      // Before any branch: a derivative must be taken in uniform control flow.
      let aa = max(fwidth(input.along), 1e-4);

      // Get color based on mode
      var baseColor: vec4<f32>;
      if (markConstants.colorMode == 0u) {
        // Constant color
        baseColor = markConstants.constantColor;
      } else {
        // Scale-based color lookup
        baseColor = getColorFromScale(
          markConstants.colorScaleIndex,
          input.colorValue,
          frameUniforms.nullColor,
          frameUniforms.otherColor
        );
      }
  
      var finalAlpha = baseColor.a * input.alpha;
      // An Other bar's split: its own part up to the selected share, from its
      // base, its unselected part above, with an anti-aliased edge. At share 1
      // the whole bar is its own part, with no half-dimmed top row.
      if (input.share >= 0.0 && input.share < 1.0) {
        let below = 1.0 - smoothstep(input.share - aa, input.share + aa, input.along);
        finalAlpha = baseColor.a * mix(input.alphaRest, input.alpha, below);
      }
      return vec4<f32>(baseColor.rgb * finalAlpha, finalAlpha);
    }
  `
		.replace('{{FACET_PARAM}}', faceted ? '@location(1) facetIdx: f32,' : '')
		.replace('{{FACET_DISCARD}}', faceted ? FACET_DISCARD_WGSL : '');

	// --- Placement kernels (gpu/placement.ts) ---
	//
	// Two, because one would bind 9-10 storage buffers and the default is 8. In
	// this order: the second reads what the first left in the record.
	// Each covers the drawn rows; a faceted mark's dispatch per cell places
	// only that cell's rows, with that cell's frame uniforms.

	const MARK_CONSTANTS_WGSL = rectsShaderCode.slice(
		rectsShaderCode.indexOf('struct MarkConstants'),
		rectsShaderCode.indexOf('struct VertexOutput')
	);

	/**
	 * A faceted kernel's facet indices, and the skip for another cell's rows (and
	 * for a NULL facet, -1 or NaN, which u32() would put in cell 0).
	 */
	const FACET_KERNEL_BINDING = faceted
		? `@group(1) @binding(${BINDINGS.FACET}) var<storage, read> facets: array<f32>;`
		: '';
	const FACET_KERNEL_SKIP = faceted
		? `if (i >= arrayLength(&facets) || (${isNegativeOrNanExpr('facets[i]')} || u32(facets[i]) != frameUniforms.activeFacetIdx)) { return; }`
		: '';
	const KERNEL_HEAD = `
    @compute @workgroup_size(${PLACEMENT_WORKGROUP})
    fn placeMain(@builtin(global_invocation_id) gid: vec3<u32>) {
      if (gid.x >= chartScales.rows.x) { return; }
      let i = gid.x + chartScales.rows.y;
      ${FACET_KERNEL_SKIP}`;

	/** The box of a bar or a cell: `p0` and `p1`, its corners, and the id of its group. */
	const BAR_BOX_WGSL = `{{X_AXIS_LOGIC}}
      {{Y_AXIS_LOGIC}}

      // The chart's entrance: both edges pulled toward 0 on the measure axis,
      // so a stack grows as one block rather than its segments floating up.
      var p0 = entrancePosition(vec2<f32>(scaledX0, scaledY0), markConstants.entranceAxis);
      var p1 = entrancePosition(vec2<f32>(scaledX1, scaledY1), markConstants.entranceAxis);

      // A grouped bar's own part of its band. Its second band channel is its category's id.
      var groupId = -1.0;
      if (markConstants.subBandAxis == 1u) {
        groupId = x1;
        let edges = groupedBand(p0.x, p1.x, markConstants.groupScaleIndex, x1, markConstants.subBandCount);
        p0.x = edges.x;
        p1.x = edges.y;
      } else if (markConstants.subBandAxis == 2u) {
        groupId = y1;
        let edges = groupedBand(p0.y, p1.y, markConstants.groupScaleIndex, y1, markConstants.subBandCount);
        p0.y = edges.x;
        p1.y = edges.y;
      }`;

	/**
	 * A violin's bar: along the other axis its bin, across its band what
	 * `spreadPx` gives a curve's two edges, so bars and curves meet to the pixel.
	 */
	const [LANE, SPREAD, BIN_LO, BIN_HI] =
		spreadBand === 'y' ? ['y0', 'y1', 'x0', 'x1'] : ['x0', 'x1', 'y0', 'y1'];
	const SPREAD_BOX_WGSL = `
      let p0 = spreadPx(${BIN_LO}, ${SPREAD}, ${LANE}, false);
      let p1 = spreadPx(${BIN_HI}, ${SPREAD}, ${LANE}, true);
      let groupId = laneGroup(${LANE});`;

	/** Where each bar is: the box, as the vertex stage used to compute it per corner. */
	const geometryKernelCode = `
    ${MARK_CONSTANTS_WGSL}
    ${RECORD_WGSL}
    ${GROUPED_BAND_WGSL}
    ${spreadBand ? bandSpreadWGSL(spreadBand, BINDINGS.SPREAD, '') : ''}
    @group(1) @binding(${BINDINGS.X0}) var<storage, read> x0Values: array<f32>;
    @group(1) @binding(${BINDINGS.X1}) var<storage, read> x1Values: array<f32>;
    @group(1) @binding(${BINDINGS.Y0}) var<storage, read> y0Values: array<f32>;
    @group(1) @binding(${BINDINGS.Y1}) var<storage, read> y1Values: array<f32>;
    @group(1) @binding(${BINDINGS.RECORD}) var<storage, read_write> records: array<Record>;
    ${seamAxis ? `@group(1) @binding(${BINDINGS.SEAMS}) var<storage, read> seams: array<u32>;` : ''}
    ${FACET_KERNEL_BINDING}
    ${KERNEL_HEAD}
      let x0 = x0Values[i];
      let x1 = x1Values[i];
      let y0 = y0Values[i];
      let y1 = y1Values[i];

      ${spreadBand ? SPREAD_BOX_WGSL : BAR_BOX_WGSL}
      // Inset, shrinking the rect inward on all sides; a rebin's seams adjust it.
      // Not across a violin's band: two halves meet on its middle, and a thin
      // tail has no width to give.
      let ix = ${spreadBand === 'x' ? '0.0' : 'markConstants.inset * sign(p1.x - p0.x)'};
      let iy = ${spreadBand === 'y' ? '0.0' : 'markConstants.inset * sign(p1.y - p0.y)'};
      ${seamAxis ? 'let seam = select(0u, seams[i], i < arrayLength(&seams));' : ''}
      ${seamInsetsWGSL(seamAxis)}

      let d = vec2<f32>(markConstants.dx, markConstants.dy);
      records[i].box = vec4<f32>(
        p0.x + ix0 + d.x, p0.y + iy0 + d.y,
        p1.x - ix1 + d.x, p1.y - iy1 + d.y
      );
      // How selected its group is, for the appearance kernel, which has no
      // storage buffer left to bind the id by: it reads this, then writes the
      // row's opacity over it.
      records[i].alpha = ${groupActivityWGSL(ACTIVITY_READS, {
				split: spreadBand ? SPREAD_GROUPED : 'markConstants.subBandAxis != 0u',
				scaleIndex: spreadBand ? 'bandSpread.groupScale' : 'markConstants.groupScaleIndex',
				id: 'groupId',
				group: 'markConstants.groupIndex'
			})};
    }`;

	/**
	 * How opaque each bar is, and what colours it: selection dimming, the
	 * entrance fade, and an Other bar's two parts. Below its share, as any bar,
	 * by its full activity, its own field's included, so it dims and lights
	 * with the bucket's lit state (#23). Above, by the other fields' activity
	 * and the field's free slot, so it is lit only while nothing is selected.
	 */
	const appearanceKernelCode = `
    ${spreadBand ? LANE_WGSL : ''}
    ${MARK_CONSTANTS_WGSL}
    ${RECORD_WGSL}
    @group(1) @binding(${BINDINGS.X0}) var<storage, read> x0Values: array<f32>;
    @group(1) @binding(${BINDINGS.Y0}) var<storage, read> y0Values: array<f32>;
    @group(1) @binding(${BINDINGS.COLOR}) var<storage, read> colorValues: array<f32>;
    @group(1) @binding(${BINDINGS.ALPHA}) var<storage, read> alphaValues: array<f32>;
    @group(1) @binding(${BINDINGS.SHARE}) var<storage, read> splitValues: array<f32>;
    @group(1) @binding(${BINDINGS.RECORD}) var<storage, read_write> records: array<Record>;
    ${FACET_KERNEL_BINDING}
    ${KERNEL_HEAD}
      let x0 = x0Values[i];
      let y0 = y0Values[i];
      let alpha = alphaValues[i];
      let colorValue = colorValues[i];
      let split = splitValues[i];
      let enterAlpha = entranceAlpha(markConstants.entranceAxis);
      // From the geometry kernel, dispatched just before: never one without the other.
      let groupActivity = records[i].alpha;
      let activity = min(groupActivity, ${markActivityWGSL(ACTIVITY_READS, {
				color: 'markConstants.colorMode, markConstants.colorScaleIndex, colorValue',
				x: spreadBand === 'x' ? 'laneBand(x0)' : 'x0',
				y: spreadBand === 'y' ? 'laneBand(y0)' : 'y0',
				group: 'markConstants.groupIndex'
			})});
      let a = alpha * selectionDim(activity) * enterAlpha;
      // The unselected part is computed only on an Other row: every other bar
      // skips its activity reads.
      var rest = a;
      if (split > 0.5) {
        let otherActivity = ${otherRowActivityWGSL(ACTIVITY_READS, {
					color: 'markConstants.colorMode, markConstants.colorScaleIndex, colorValue',
					group: 'markConstants.groupIndex',
					skipColor: 'markConstants.otherColorOnBand == 1u'
				})};
        let free = select(
          bandFreeActivityX(markConstants.groupIndex),
          bandFreeActivityY(markConstants.groupIndex),
          markConstants.splitAlongX == 1u
        );
        rest = alpha * selectionDim(min(groupActivity, min(otherActivity, free))) * enterAlpha;
      }
      records[i].alpha = a;
      records[i].alphaRest = rest;
      records[i].colorValue = colorValue;
      records[i].share = split;
    }`;

	const facetKernelBinding = faceted
		? [{ binding: BINDINGS.FACET, source: 'vertex' as const, slot: FACET_VERTEX_SLOT }]
		: [];
	// --- What attaches to the bars (labels/LabelRendererHolder.svelte.ts) ---
	// The mark owns the holder; this renderer fills it in while it is ready.
	$effect(() => {
		const holder = labelHost;
		if (!holder || !renderer?.resourcesCreated) return;
		return holder.attach({
			renderer: () => renderer ?? null,
			recordBinding: BINDINGS.RECORD,
			color: () => ({ mode: colorMode, scaleIndex: colorScaleIndex, constant: constantColor }),
			// Created with STORAGE usage (vertex-slot buffers are), so a label layer
			// can read it as its kernels do.
			facets: () => (faceted ? renderer?.getVertexBuffer(FACET_VERTEX_SLOT) : undefined)
		});
	});

	const placement: PlacementConfig = {
		recordBinding: BINDINGS.RECORD,
		recordStride: RECORD_STRIDE,
		kernels: [
			{
				name: 'geometry',
				code: geometryKernelCode,
				bindings: [
					{ binding: BINDINGS.X0, source: 'channel', channel: BINDINGS.X0 },
					{ binding: BINDINGS.X1, source: 'channel', channel: BINDINGS.X1 },
					{ binding: BINDINGS.Y0, source: 'channel', channel: BINDINGS.Y0 },
					{ binding: BINDINGS.Y1, source: 'channel', channel: BINDINGS.Y1 },
					{ binding: BINDINGS.CONSTANTS, source: 'uniform', channel: BINDINGS.CONSTANTS },
					{ binding: BINDINGS.RECORD, source: 'record' },
					...(spreadBand
						? [{ binding: BINDINGS.SPREAD, source: 'uniform' as const, channel: BINDINGS.SPREAD }]
						: []),
					...(seamAxis
						? [
								{
									binding: BINDINGS.SEAMS,
									source: 'vertex' as const,
									slot: SEAM_VERTEX_SLOT,
									// Seams cover every drawn row or none apply (u32 each).
									rowBytes: 4
								}
							]
						: []),
					...facetKernelBinding
				]
			},
			{
				name: 'appearance',
				code: appearanceKernelCode,
				bindings: [
					{ binding: BINDINGS.X0, source: 'channel', channel: BINDINGS.X0 },
					{ binding: BINDINGS.Y0, source: 'channel', channel: BINDINGS.Y0 },
					{ binding: BINDINGS.COLOR, source: 'channel', channel: BINDINGS.COLOR },
					{ binding: BINDINGS.ALPHA, source: 'channel', channel: BINDINGS.ALPHA },
					{ binding: BINDINGS.SHARE, source: 'channel', channel: BINDINGS.SHARE },
					{ binding: BINDINGS.CONSTANTS, source: 'uniform', channel: BINDINGS.CONSTANTS },
					{ binding: BINDINGS.RECORD, source: 'record' },
					...facetKernelBinding
				]
			}
		]
	};

	/**
	 * Each side's inset. On the binned axis of a binned mark (p0 is the lower
	 * edge): a side a cut made (seam bit 1 lower, 2 upper) takes none; a side
	 * shared with a sibling (4 lower, 8 upper) takes it scaled by the seam
	 * fade (bin-remap's SEAM_* and SIBLING_*).
	 */
	function seamInsetsWGSL(axis: 'x' | 'y' | null): string {
		const side = (cut: number, sibling: number, inset: string) =>
			`select(select(${inset}, ${inset} * markConstants.seamFade, (seam & ${sibling}u) != 0u), 0.0, (seam & ${cut}u) != 0u)`;
		return `
      let ix0 = ${axis === 'x' ? side(1, 4, 'ix') : 'ix'};
      let ix1 = ${axis === 'x' ? side(2, 8, 'ix') : 'ix'};
      let iy0 = ${axis === 'y' ? side(1, 4, 'iy') : 'iy'};
      let iy1 = ${axis === 'y' ? side(2, 8, 'iy') : 'iy'};`;
	}

	const vertexBufferLayout: GPUVertexBufferLayout[] = [
		{
			arrayStride: 2 * 4,
			attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x2' as GPUVertexFormat }]
		},
		// Facet index: per-instance f32 via vertex attribute (not a storage buffer)
		...(faceted
			? [
					{
						arrayStride: 4,
						stepMode: 'instance' as GPUVertexStepMode,
						attributes: [{ shaderLocation: 1, offset: 0, format: 'float32' as GPUVertexFormat }]
					}
				]
			: [])
		// A binned mark's seams are written to a vertex slot (SEAM_VERTEX_SLOT)
		// that the geometry kernel reads as storage: the draw does not bind them.
	];

	// The draw binds the record and the constants; the channels go to the kernels.
	const dataBindingConfig = [
		{ binding: BINDINGS.RECORD, type: 'read-only-storage', visibility: GPUShaderStage.VERTEX },
		{
			binding: BINDINGS.CONSTANTS,
			type: 'uniform',
			visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT
		}
	];

	// --- THE COMMIT ---

	// One effect hands the renderer one data version whole: the bars' columns,
	// the channels that travel, the Other share, the labels' columns, the facet
	// index, the constants, the count and the binning. They reach the GPU
	// together, in the frame. The renderer skips what it already holds
	// (BaseGPURenderer.commit), so this runs again whole when one input changes
	// and uploads only that. A label painted a frame after its data commits the
	// same version again: during a hold that is not gathered again (a commit of
	// the morph a hold already has), and its columns wait for the swap.
	//
	// On a band axis the measure axis's two edges travel, as ONE write a data
	// update, so one update starts one transition. The band's ids go with them:
	// they are how a row set that is not the one being animated gets noticed and
	// snapped. The band axis's own channels never travel: a horizontal bar puts
	// literally the same array (the category id) in y0 and y1, and blending two
	// ids gives a fraction the slot table resolves to a DIFFERENT category. The
	// Other share travels with the bar's length, on the same clock, so the split
	// and the bar land together; a share that changes alone (a click) starts a
	// transition of its own on that clock.
	//
	// The edges travelling are measured on the value axis: a folding snap of that
	// scale holds them on their pixels (MorphedChannels). Not the Other share.
	// Which channels travel is rect-columns.ts's to say.
	const CHANNEL = { x0: BINDINGS.X0, x1: BINDINGS.X1, y0: BINDINGS.Y0, y1: BINDINGS.Y1 };
	/** The bindings that travel, by the axis they do not: one array each, compared by identity. */
	const TRAVELLING = {
		x: rectColumns('x', spreadBand !== null).travels.map((ch) => CHANNEL[ch]),
		y: rectColumns('y', spreadBand !== null).travels.map((ch) => CHANNEL[ch])
	};
	const lands = landingTracker();
	/**
	 * Zeros for the Other share, once there were shares and are none now: one
	 * column of them also drops a travelling share channel (left alone, the
	 * shader would keep reading the last shares). Kept while the row count
	 * stays, so a commit after it is skipped as the array the GPU holds.
	 */
	let shareZeros: Float32Array | null = null;
	let shareWritten = false;
	$effect(() => {
		if (!renderer?.resourcesCreated) return;
		// Whole or not made: the mark makes the driver once it has rows, but they
		// can go while it is torn down. A colour by value whose column has not
		// arrived would draw from a buffer never written.
		if (!x0Data || !x1Data || !y0Data || !y1Data) return;
		if (colorMode === 1 && !colorValueData) return;

		// On the band axis the second channel is the row's grouping category, when it has one.
		const x1OrGroup = subBands?.axis === 'x' ? subBands.ids : x1Data;
		const y1OrGroup = subBands?.axis === 'y' ? subBands.ids : y1Data;
		const data = { x0: x0Data, x1: x1OrGroup, y0: y0Data, y1: y1OrGroup };
		const { travels, fixed, edges: edgePair } = rectColumns(bandAxis, spreadBand !== null);
		const columns: RendererCommit['columns'][number][] = fixed.map((ch) => [CHANNEL[ch], data[ch]]);
		let morphed: RendererCommit['morphed'] = null;
		if (bandAxis) {
			const split = splitData ? ([[BINDINGS.SHARE, splitData]] as const) : [];
			const land = lands(dataVersion, landsFor)
				? 'all'
				: splitData && !splitSlides
					? [BINDINGS.SHARE]
					: undefined;
			morphed = {
				bandAxis,
				bandIds: bandIds ?? (bandAxis === 'x' ? x0Data : y0Data),
				channels: [...travels.map((ch) => [CHANNEL[ch], data[ch]] as const), ...split],
				land,
				scaled: TRAVELLING[bandAxis]
			};
		}
		// Without a band axis the share is a column as it is. A mark that had
		// shares and has none now writes zeros; one that never had any writes
		// nothing and reads the zero-filled stand-in.
		if (splitData) {
			if (!bandAxis) columns.push([BINDINGS.SHARE, splitData]);
			shareWritten = true;
		} else if (shareWritten) {
			const rows = Math.max(1, x0Data.length);
			if (shareZeros?.length !== rows) shareZeros = new Float32Array(rows);
			columns.push([BINDINGS.SHARE, shareZeros]);
		}
		if (colorValueData) columns.push([BINDINGS.COLOR, colorValueData]);
		if (alphaData) columns.push([BINDINGS.ALPHA, alphaData]);
		// The labels' columns (slots, whole flags), set by each label on the
		// mark's label host: committed with the bars, held and cut with them.
		const labelColumns = labelHost?.columns;
		if (labelColumns) for (const column of labelColumns) columns.push(column);

		const buffer = new ArrayBuffer(UNIFORM_BYTES.rectsMarkConstants);
		const view = new DataView(buffer);
		const LE = true;
		view.setUint32(UNIFORM_OFFSETS.COLOR_MODE, colorMode, LE);
		view.setUint32(UNIFORM_OFFSETS.COLOR_SCALE_INDEX, colorScaleIndex, LE);
		view.setUint32(UNIFORM_OFFSETS.GROUP_INDEX, groupIndex, LE);
		view.setFloat32(UNIFORM_OFFSETS.INSET, inset, LE);
		view.setFloat32(UNIFORM_OFFSETS.CONSTANT_COLOR + 0, constantColor[0], LE);
		view.setFloat32(UNIFORM_OFFSETS.CONSTANT_COLOR + 4, constantColor[1], LE);
		view.setFloat32(UNIFORM_OFFSETS.CONSTANT_COLOR + 8, constantColor[2], LE);
		view.setFloat32(UNIFORM_OFFSETS.CONSTANT_COLOR + 12, constantColor[3], LE);
		view.setFloat32(UNIFORM_OFFSETS.DX, dx, LE);
		view.setFloat32(UNIFORM_OFFSETS.DY, dy, LE);
		view.setUint32(UNIFORM_OFFSETS.OTHER_COLOR_ON_BAND, otherColorOnBand ? 1 : 0, LE);
		view.setUint32(UNIFORM_OFFSETS.SPLIT_ALONG_X, splitAlongX ? 1 : 0, LE);
		view.setUint32(UNIFORM_OFFSETS.ENTRANCE_AXIS, grow === 'x' ? 1 : grow === 'y' ? 2 : 0, LE);
		// Full gaps on sibling seams; a running fade writes its own value on top.
		view.setFloat32(UNIFORM_OFFSETS.SEAM_FADE, 1, LE);
		view.setFloat32(UNIFORM_OFFSETS.LAYER_ALPHA, 1, LE);
		// The renderer's to keep (easeOpacityTo): written back over this.
		view.setFloat32(UNIFORM_OFFSETS.OPACITY, 1, LE);
		const subAxis = subBands?.axis;
		view.setUint32(
			UNIFORM_OFFSETS.SUB_BAND_AXIS,
			subAxis === 'x' ? 1 : subAxis === 'y' ? 2 : 0,
			LE
		);
		view.setFloat32(UNIFORM_OFFSETS.SUB_BAND_COUNT, subBands?.count ?? 0, LE);
		view.setUint32(UNIFORM_OFFSETS.GROUP_SCALE_INDEX, subBands?.scaleIndex ?? 0, LE);

		// The bin edges are the band axis's static pair: a cut writes the pieces'
		// own. Seams only where the pipeline reads them, on the axis it was built for.
		const edges = edgePair && ([CHANNEL[edgePair[0]], CHANNEL[edgePair[1]]] as const);
		const seams = seamAxis && seamAxis === bandAxis ? SEAM_VERTEX_SLOT : null;
		renderer.commit({
			binning: {
				source: rebinSource,
				options: {
					geometry: 'interval',
					edges,
					seams,
					seamFade:
						seams === null
							? null
							: { binding: BINDINGS.CONSTANTS, offset: UNIFORM_OFFSETS.SEAM_FADE }
				}
			},
			morphed,
			columns,
			// What each axis's positions were made less (MarkLifecycleV2.gpuOrigins):
			// a commit after either moved is the same rows again, and lands.
			originX,
			originY,
			vertex: facetData ? [[FACET_VERTEX_SLOT, facetData]] : undefined,
			uniforms: [
				[BINDINGS.CONSTANTS, new Uint8Array(buffer)],
				...(spreadPlace ? [[BINDINGS.SPREAD, spreadConstants(spreadPlace)] as const] : [])
			],
			count: x0Data?.length ?? 0,
			rows: inputs.rows ?? undefined
		});
	});

	function createRectGeometry() {
		return new Float32Array([0, 0, 1, 0, 0, 1, 1, 0, 1, 1, 0, 1]);
	}

	function drawRects(passEncoder: GPURenderPassEncoder) {
		if (!host.geometry || renderer.instanceCount === 0) return;
		passEncoder.setVertexBuffer(0, host.geometry);
		if (faceted) {
			// The faceted pipeline declares vertex slot 1, so drawing without it is
			// a validation error that invalidates the entire command buffer — every
			// other mark on the canvas disappears too, with an error naming only
			// the pipeline. Skip this mark's draw until the facet data lands. (#193)
			const facetBuffer = renderer.getVertexBuffer(FACET_VERTEX_SLOT);
			if (!facetBuffer) return;
			passEncoder.setVertexBuffer(FACET_VERTEX_SLOT, facetBuffer);
		}
		passEncoder.draw(rectVertexCount, renderer.instanceCount);
	}

	void host.mount({
		init: {
			markShaderCode: rectsShaderCode,
			vertexBufferLayout,
			dataBindingConfig,
			rendererDefinition: rectRendererDefinition,
			placement
		}
	});

	// The renderer and its geometry: retained for a successor, or destroyed (RendererHost.end).
	const destroy = (): void => host.end();

	return {
		get error() {
			return initializationError;
		},
		pickSource: () => {
			// As the last frame that drew the mark placed them.
			const boxes = renderer?.bufferFor(BINDINGS.RECORD);
			return boxes ? renderer.pickSource({ boxes }) : null;
		},
		destroy
	};
}
