import { untrack } from 'svelte';
import { landingTracker } from './path-fold';
import { isNegativeOrNanExpr } from '$lib/gpu/NanShaderLib';
import { UNIFORM_BYTES } from './uniform-sizes';
import { RendererHost } from './RendererHost.svelte';
import type { GPUCoordinator } from '$lib/gpu';
import type { RendererCommit } from './BaseGPURenderer.svelte';
import type { ChannelScale } from '$lib/gpu/MorphedChannels';
import { ColumnSwitches } from './column-switches';
import {
	EntityMorph,
	EntityUploads,
	gatheredFrom,
	takeEntities,
	type EntityInput,
	type EntityResult
} from './entity-morph';
import type { EntityColumn, RowBits } from '$lib/gpu/EntityColumns';
import type { TableColumn } from '$lib/gpu/TableColumns.svelte';
import { columnReady, type GpuColumn } from '$lib/gpu/gpu-column';
import type { ColumnData } from './BaseGPURenderer.svelte';
import type { TableMask } from '$lib/gpu/TableMasks.svelte';
import { DEFAULT_STROKE_COLOR } from '$lib/scales/color-utils';
import type { ChartContext, WebGPUCanvasContext } from '$lib/types';
import { activityReads, groupActivityWGSL, markActivityWGSL } from './activity-reads';
import type { SubBands } from '$lib/gpu/sub-band';
import {
	DOTS_CULL_KERNELS,
	DOTS_MARK_CONSTANTS_WGSL,
	DotsCull,
	noDotExpr,
	DOT_PLACE_WGSL,
	ROW_MODE,
	STACK_SHIFT,
	type CullInputs
} from './dots-cull';
import { DOTS_PICK_KERNEL, DotsPick, PICK_MASKED } from './dots-pick';
import type { PickSource } from '$lib/gpu/Picks';
import { IMAGE_SLICE_ROWS } from '$lib/gpu/pan-image';
import { entityClockKey } from '$lib/animation/EntityClock';

const dotRendererDefinition = {
	x: { concept: 'position', channels: ['x'] },
	y: { concept: 'position', channels: ['y'] },
	placeholders: { x: '{{X_AXIS_LOGIC}}', y: '{{Y_AXIS_LOGIC}}' }
};

const BINDINGS = {
	X: 0,
	Y: 1,
	RADIUS: 2,
	ALPHA: 3,
	COLOR: 4,
	CONSTANTS: 5,
	// The rows drawn: the mask (rowMode 1) or the kept list (2). See dots-cull.ts.
	ROWS: 6,
	/** Each row's grouping category id: the colour's column again, or one of its own. */
	GROUP: 7
};

/** The bindings a table's column may be bound to, held by the column switches. */
const COLUMN_BINDINGS = [
	BINDINGS.X,
	BINDINGS.Y,
	BINDINGS.RADIUS,
	BINDINGS.ALPHA,
	BINDINGS.COLOR,
	BINDINGS.GROUP
];

/** The entities' channels a commit waits to see gathered from the mark's own columns (gatheredFrom). */
const WAITED = ['fill', 'r'];

/** A channel as it is drawn: an array, a table's column or its entities'. */
type ChannelData = Float32Array | TableColumn | EntityColumn;

// Facet uses vertex buffer slot 1 (not a storage binding)
const FACET_VERTEX_SLOT = 1;

// Uniform struct offsets (matching WGSL MarkConstants layout)
const UNIFORM_OFFSETS = {
	COLOR_MODE: 0,
	COLOR_SCALE_INDEX: 4,
	SIZE_MODE: 8,
	SIZE_SCALE_INDEX: 12,
	CONSTANT_COLOR: 16,
	GROUP_INDEX: 32,
	RADIUS_STRIDE: 36,
	ALPHA_STRIDE: 40,
	COLOR_STRIDE: 44,
	ROW_MODE: 48,
	LAYER_ALPHA: 52,
	OPACITY: 56,
	JITTER: 60,
	SUB_BAND_AXIS: 64,
	SUB_BAND_COUNT: 68,
	GROUP_SCALE_INDEX: 72
};

/** What a dots driver draws from: the mark's state, each read through its getter. */
export interface DotsInputs {
	/**
	 * Whether the scales this mark draws with (its colour and size slots, the
	 * table's GPU state) are ready: nothing is committed until they are, and
	 * what was committed last stays drawn. Absent: always.
	 */
	ready?: boolean;
	/**
	 * Each channel is a query result's rows (an array, written to this
	 * renderer's own buffer) or a table's resident column (bound where it is,
	 * shared with every mark that draws it: TableColumns).
	 */
	xData: Float32Array | TableColumn | null;
	yData: Float32Array | TableColumn | null;
	colorValueData: Float32Array | TableColumn | null;
	/**
	 * Radius and alpha: a value a row, or ONE element for a constant, which the
	 * shader reads by stride 0. The same one-element array from result to
	 * result is not uploaded again.
	 */
	radiusData: Float32Array | TableColumn | null;
	alphaData: Float32Array | TableColumn | null;
	/**
	 * The mark's opacity, multiplying each row's alpha (before stacking): a
	 * renderer uniform, eased when it changes (a scrubbed opacity), with no
	 * commit. Default 1.
	 */
	opacity?: number;
	/** The part of its band, or sub-band, a dot is spread over, by its row (DOT_PLACE_WGSL). Default 0. */
	jitter?: number;
	/** The sub-band of its band each row is drawn in, where the mark is grouped (MarkGroup). */
	subBands?: SubBands | null;
	/** That grouping's scale, for the culling: its sub-bands may move with no commit. */
	groupScale?: { readonly groupVersion: number } | null;
	facetData?: Float32Array | TableColumn | null;
	/**
	 * The selection over the table's rows, a bit a row (TableMasks), for a
	 * mark drawn from resident columns: a row whose bit is clear is not
	 * drawn. null: every row is.
	 */
	mask?: TableMask | null;
	/**
	 * Whether the mark's result arrived with no rows, or it cannot be drawn as
	 * it is grouped: then nothing is drawn.
	 * Its channels are null then, as they are while a result is still to come,
	 * when what was committed last stays drawn: this tells the two apart.
	 * Entities have their own way out (they fade): read only without them.
	 */
	empty?: boolean;
	/**
	 * The mark drawn as one dot an entity (`by`): its table's columns and which
	 * rows are in. Each entity's row is then found on the GPU (EntityMorph),
	 * and travels when another is. null: every row is a dot, by the channels
	 * above. `entitiesPending`: whether is not known yet, so entities drawn stay.
	 * A query's result grouped by the entity is arrays, uploaded for it here.
	 */
	entities?: EntityInput | EntityResult | null;
	entitiesPending?: boolean;
	/**
	 * Draw only the rows each cell of the plot keeps (dots-cull.ts): for a
	 * scatter of many resident rows, not faceted (MarkLifecycleV2.culled).
	 * `cullK` rows a cell, cells of `cullCell` CSS pixels (cullK, cullCell).
	 */
	culled?: boolean;
	cullK?: number;
	cullCell?: number;
	/** Rows a culled cell counts at most (cullSaturation): what its bottom kept row may stand for. */
	cullSaturate?: number;
	dataVersion?: number;
	/**
	 * The data version whose first write lands without morphing, or 0: a
	 * catch-up result (MarkLifecycleV2.landsFor). Later writes of that version
	 * animate as usual.
	 */
	landsFor?: number;
	zIndex?: number;
	colorMode?: number;
	colorScaleIndex?: number;
	/** The page-wide index of this mark's filter group: which run of a field's activity block it reads. */
	groupIndex?: number;
	constantColor?: [number, number, number, number];
	sizeMode?: number;
	sizeScaleIndex?: number;
	markId?: string;
	/** What the rows are of, for a pick to hand back (RendererCommit.rows). Absent or null: not picked from. */
	rows?: unknown;
	/** Called once the latest commit is on the GPU and at rest (for crossfade handoffs). */
	onRest?: (() => void) | null;
	/**
	 * The band axis, when this mark's rows are one per category in category
	 * order and may therefore morph. null to morph nothing.
	 *
	 * The OTHER axis's channel morphs. The band's never does: it carries a
	 * category id that the shader resolves through the slot table, and
	 * interpolating an identity produces a fraction that resolves to some
	 * other category. That position already animates, which is exactly what
	 * made the gap visible here — a dot slid to its new rank while its value
	 * landed whole.
	 */
	bandAxis?: 'x' | 'y' | null;
	/**
	 * The band axis's rows by identity, where that is not their position as
	 * uploaded: a time-binned axis's exact edges (seconds from the scale's
	 * origin, a Float64Array), which name a bin whatever f32 it is drawn at.
	 * Absent or null: the band channel's own array.
	 */
	bandIds?: ArrayLike<number> | null;
	/**
	 * What the GPU counts the positions on each axis from, where they were
	 * made less it (MarkLifecycleV2.gpuOrigins): put in the commit as it is
	 * (RendererCommit.originX, originY). Absent: 0 on both.
	 */
	origins?: { readonly x: number; readonly y: number };
}

/** What a driver is handed in place of a component's context. */
export interface DotsContext {
	chartContext: ChartContext;
	webGPUContext: WebGPUCanvasContext;
	gpuCoordinator: GPUCoordinator;
}

export interface DotsDriver {
	/** Its renderer's failure message, if bringing it up threw. */
	readonly error: string | null;
	/** The dots on screen, to pick a row from; null while none are, or one is drawn an entity. */
	pickSource(): PickSource | null;
	/** As the component's destroy: the renderer is retained by mark id, or destroyed. */
	destroy(): void;
}

/** Scale types a pan translates, whose culling cells are fixed in the scale's units (dots-cull.ts cellGrid). */
const PANS = new Set(['linear', 'time', 'log', 'symlog']);

/** Names each driver's culling work, for the coordinator's placement registry. */
let nextCullId = 0;

/**
 * Make a dots driver. Inside an effect (its own effects are that effect's
 * children) and untracked: whether the chart is faceted is compiled into
 * its shader.
 *
 * One commit a data version: the columns, the channel that travels on a
 * band axis, the facet index, the uniform and the count reach the GPU
 * together, in the frame (BaseGPURenderer.commit).
 */
export function dotsDriver(context: DotsContext, inputs: DotsInputs): DotsDriver {
	const cullId = nextCullId++;
	const { chartContext, webGPUContext, gpuCoordinator } = context;
	// The inputs by the names the props had, each tracking its getter.
	const xData = $derived(inputs.xData);
	const yData = $derived(inputs.yData);
	const colorValueData = $derived(inputs.colorValueData ?? null);
	const radiusData = $derived(inputs.radiusData ?? null);
	const alphaData = $derived(inputs.alphaData ?? null);
	const opacity = $derived(inputs.opacity ?? 1);
	const facetData = $derived(inputs.facetData ?? null);
	const mask = $derived(inputs.mask ?? null);
	const empty = $derived(inputs.empty ?? false);
	const entityInput = $derived(inputs.entities ?? null);
	const entitiesPending = $derived(inputs.entitiesPending ?? false);
	const culledInput = $derived(inputs.culled ?? false);
	const cullK = $derived(inputs.cullK ?? 1);
	const cullCell = $derived(inputs.cullCell ?? 1);
	const cullSaturate = $derived(inputs.cullSaturate ?? 0);
	const dataVersion = $derived(inputs.dataVersion ?? 0);
	const landsFor = $derived(inputs.landsFor ?? 0);
	const colorMode = $derived(inputs.colorMode ?? 0);
	const colorScaleIndex = $derived(inputs.colorScaleIndex ?? 0);
	const groupIndex = $derived(inputs.groupIndex ?? 0);
	const constantColor = $derived(inputs.constantColor ?? DEFAULT_STROKE_COLOR);
	const sizeMode = $derived(inputs.sizeMode ?? 0);
	const sizeScaleIndex = $derived(inputs.sizeScaleIndex ?? 0);
	const jitter = $derived(inputs.jitter ?? 0);
	const subBands = $derived(inputs.subBands ?? null);
	const groupScale = $derived(inputs.groupScale ?? null);
	const bandAxis = $derived(inputs.bandAxis ?? null);
	const bandIds = $derived(inputs.bandIds ?? null);
	const originX = $derived(inputs.origins?.x ?? 0);
	const originY = $derived(inputs.origins?.y ?? 0);
	const ready = $derived(inputs.ready ?? true);
	// Read once: the renderer is made with them.
	const markId = inputs.markId ?? '';
	const zIndex = inputs.zIndex ?? 0;

	const faceted = !!chartContext.fx;
	const effectiveMarkType = faceted ? 'dots-faceted' : 'dots';
	const host = new RendererHost({
		markType: effectiveMarkType,
		webGPUContext,
		gpuCoordinator,
		chartContext,
		markId,
		zIndex,
		label: 'Dots',
		layerAlpha: { binding: BINDINGS.CONSTANTS, offset: UNIFORM_OFFSETS.LAYER_ALPHA },
		opacity: { binding: BINDINGS.CONSTANTS, offset: UNIFORM_OFFSETS.OPACITY, value: () => opacity },
		getCommitRest: () => inputs.onRest,
		// The renderer this one replaces and is kept as (RendererHost.end).
		retainId: markId || undefined,
		geometry: { vertices: () => createQuadGeometry(), label: 'dots-geometry' },
		draw: (pass) => drawDots(pass),
		faceted: faceted,
		// Destroyed by this driver's destroy, not with a component.
		detached: true
	});
	const renderer = $derived(host.renderer);
	const initializationError = $derived(host.error);

	const quadVertexCount = 6;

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

	/** The selection activities this shader reads; routing reads the same table. */
	const ACTIVITY_READS = activityReads('dots');

	const dotsShaderCode = `
    // MarkConstants uniform for per-mark configuration
    ${DOTS_MARK_CONSTANTS_WGSL}
    @group(1) @binding(5) var<uniform> markConstants: MarkConstants;

    struct VertexOutput {
      @builtin(position) position: vec4<f32>,
      @location(0) colorValue: f32,   // Raw value for scale lookup
      @location(1) uv: vec2<f32>,
      @location(2) radius: f32,
      @location(3) alpha: f32,
      // How many rows this dot stands for: 1, or a culled cell's bottom kept
      // row with the rows under it (dots-cull.ts). Its opacity is stacked so.
      @location(4) @interpolate(flat) stack: f32,
    };

    // Data storage buffers in @group(1)
    @group(1) @binding(0) var<storage, read> xValues: array<f32>;
    @group(1) @binding(1) var<storage, read> yValues: array<f32>;
    @group(1) @binding(2) var<storage, read> radiusValues: array<f32>;
    @group(1) @binding(3) var<storage, read> alphaValues: array<f32>;
    @group(1) @binding(4) var<storage, read> colorValues: array<f32>;
    @group(1) @binding(7) var<storage, read> groupValues: array<f32>;
    ${DOT_PLACE_WGSL}
    // Which rows are drawn (rowMode): the selection over the table's rows, a
    // bit a row (1); the rows a culled scatter keeps, ascending (2); a
    // stand-in, unread (0).
    @group(1) @binding(6) var<storage, read> rows: array<u32>;

    @vertex
    fn vertexMain(
      @location(0) quadPosition: vec2<f32>,
      @builtin(instance_index) instanceIdx: u32,
      {{FACET_PARAM}}
    ) -> VertexOutput {
      {{FACET_DISCARD}}
      // A culled scatter draws its kept rows: instance i is row rows[i].
      var row = instanceIdx;
      var stack = 1u;
      if (markConstants.rowMode == 2u) {
        // An entry's top 7 bits: the rows under it it stands for.
        let entry = rows[instanceIdx];
        row = entry & ${(1 << STACK_SHIFT) - 1}u;
        stack = (entry >> ${STACK_SHIFT}u) + 1u;
      } else if (markConstants.rowMode == 1u &&
          ((rows[instanceIdx >> 5u] >> (instanceIdx & 31u)) & 1u) == 0u) {
        // A row the selection leaves out is not drawn. By its bit: no float is compared.
        var unselected: VertexOutput;
        unselected.position = vec4<f32>(0.0, 0.0, 0.0, 0.0);
        return unselected;
      }
      let x = xValues[row];
      let y = yValues[row];
      let rawRadius = radiusValues[row * markConstants.radiusStride];
      let alpha = alphaValues[row * markConstants.alphaStride];
      let colorValue = colorValues[row * markConstants.colorStride];

      // Size scale: when sizeMode == 1, map raw value through sqrt scale
      var radius: f32;
      if (markConstants.sizeMode == 1u) {
        radius = getSizeFromScale(markConstants.sizeScaleIndex, rawRadius);
      } else {
        radius = rawRadius;
      }

      // X axis scaling
      {{X_AXIS_LOGIC}}

      // Y axis scaling
      {{Y_AXIS_LOGIC}}

      let displayRadius = radius * frameUniforms.devicePixelRatio;
      // The quad is the dot and room for its edge's fade, in device pixels:
      // a fixed margin, since the fade is as wide for a small dot as for a
      // large one (a share of the radius left a 1 px dot none). The circle's
      // edge is at the RADIUS, inside the quad, so the fade ends before the
      // quad does on every side.
      // A dot of no radius (a size scale's 0, or a NaN, tested by its bits)
      // is no quad at all: with the margin alone it would be a faint speck at
      // its centre.
      let radiusWithPadding = select(
        0.0,
        displayRadius + max(1.5, frameUniforms.devicePixelRatio),
        !${noDotExpr('displayRadius')}
      );
      let worldPos = dotPlace(vec2<f32>(scaledX, scaledY), row) + quadPosition * radiusWithPadding;
      let normalizedPos = (worldPos / frameUniforms.resolution) * 2.0 - 1.0;

      var output: VertexOutput;
      output.position = vec4<f32>(normalizedPos.x, -normalizedPos.y, 0.0, 1.0);
      output.colorValue = colorValue;
      // From the dot's centre, in device pixels.
      output.uv = quadPosition * radiusWithPadding;
      output.radius = displayRadius;
      output.stack = f32(stack);
      // Per-dot alpha, the mark's opacity included (it is a dot's, and stacks),
      // excluding layerAlpha, which is multiplied AFTER stacking in fragmentMain
      // so a culled cell standing for n rows fades linearly with the layer.
      let split = markConstants.subBandAxis != 0u;
      var groupId = -1.0;
      if (split) { groupId = groupValues[row]; }
      let groupActivity = ${groupActivityWGSL(ACTIVITY_READS, {
				split: 'split',
				scaleIndex: 'markConstants.groupScaleIndex',
				id: 'groupId',
				group: 'markConstants.groupIndex'
			})};
      output.alpha = alpha * markConstants.opacity * entranceAlpha(0u) * selectionDim(
        min(groupActivity, ${markActivityWGSL(ACTIVITY_READS, {
					color: 'markConstants.colorMode, markConstants.colorScaleIndex, colorValue',
					x: 'x',
					y: 'y',
					group: 'markConstants.groupIndex'
				})})
      );
      return output;
    }

    @fragment
    fn fragmentMain(input: VertexOutput) -> @location(0) vec4<f32> {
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

      // SDF circle with anti-aliasing
      // The edge is at the radius the mark was given, faded over 0.6 CSS
      // pixels either side: the dot antialiases itself, with or without
      // multisampling.
      let sdf = length(input.uv) - input.radius;
      let fade = 0.6 * frameUniforms.devicePixelRatio;
      let alpha = 1.0 - smoothstep(-fade, fade, sdf);
      let one = baseColor.a * alpha * input.alpha;
      // A dot standing for n rows at one place covers as n of them would,
      // 1 - (1 - a)^n, per fragment, so its antialiased rim stacks too.
      // Multiply layerAlpha AFTER stacking so dense culled cells fade with the
      // sparse fringe instead of staying opaque until layerAlpha nears 0.
      let stacked = select(
        one,
        1.0 - pow(max(1.0 - one, 0.0), input.stack),
        input.stack > 1.0
      );
      let finalAlpha = stacked * markConstants.layerAlpha;

      return vec4<f32>(baseColor.rgb * finalAlpha, finalAlpha);
    }
  `
		.replace('{{FACET_PARAM}}', faceted ? '@location(1) facetIdx: f32,' : '')
		.replace('{{FACET_DISCARD}}', faceted ? FACET_DISCARD_WGSL : '');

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
	];

	const dataBindingConfig = [
		{ binding: BINDINGS.X, type: 'read-only-storage', visibility: GPUShaderStage.VERTEX },
		{ binding: BINDINGS.Y, type: 'read-only-storage', visibility: GPUShaderStage.VERTEX },
		{ binding: BINDINGS.RADIUS, type: 'read-only-storage', visibility: GPUShaderStage.VERTEX },
		{ binding: BINDINGS.ALPHA, type: 'read-only-storage', visibility: GPUShaderStage.VERTEX },
		{ binding: BINDINGS.COLOR, type: 'read-only-storage', visibility: GPUShaderStage.VERTEX },
		// The seventh storage buffer of this draw's vertex stage, of 8 (with
		// the slot table in group 2): the mask or the kept rows, one binding.
		// The facet is a vertex attribute.
		{ binding: BINDINGS.ROWS, type: 'read-only-storage', visibility: GPUShaderStage.VERTEX },
		// The eighth and last: a stand-in, unread, where the mark is not grouped.
		{ binding: BINDINGS.GROUP, type: 'read-only-storage', visibility: GPUShaderStage.VERTEX },
		{
			binding: BINDINGS.CONSTANTS,
			type: 'uniform',
			visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT
		}
	];

	// --- THE COMMIT ---

	// One effect hands the renderer one data version whole: its columns, the
	// channel that travels, the facet index, its uniform, its count. They reach
	// the GPU together, in the frame. The renderer skips what it already holds
	// (BaseGPURenderer.commit), so this runs again whole when one input changes
	// and uploads only that.
	//
	// On a band axis the OTHER axis's channel travels, as ONE write a data
	// update, so one update starts one transition; the band's ids go with it:
	// they are how a row set that is not the one being animated gets noticed
	// and snapped. Measured on the value axis: a folding snap of that scale
	// holds it on its pixels (MorphedChannels).
	//
	// Radius is deliberately left static. It is a quantity, so it could morph,
	// but whether a dot should resize on the same clock as it travels is a
	// design question rather than a consequence of this one.
	//
	// Whether a write lands: the first of the catch-up's data version
	// (landingTracker). Assumes a catch-up result is ONE morph write.
	const SCALED_Y = [BINDINGS.Y];
	const SCALED_X = [BINDINGS.X];
	const lands = landingTracker();
	/**
	 * Whether a channel can be drawn: an array, or a table's column whose rows
	 * are on the GPU. Reading a column's `version` is what runs the commit
	 * again when they land.
	 */
	const has = <T extends ChannelData>(data: T | null): data is T =>
		!!data && (data instanceof Float32Array || columnReady(data));
	/** 0 for a constant (one element), 1 for a value a row. */
	const strideOf = (data: ChannelData): number =>
		data instanceof Float32Array && data.length === 1 ? 0 : 1;
	/**
	 * Whether a channel is a table's own column: what is culled, and what a
	 * column switch travels between.
	 */
	const isResident = <T extends GpuColumn>(data: Float32Array | T | null | undefined): data is T =>
		!!data && !(data instanceof Float32Array) && data.resident;
	/** To the column switches a result's column is what an array is: not a table's. */
	const NOT_RESIDENT = new Float32Array(0);
	/**
	 * The facet's column when it is a table's, for the draw: the column, not
	 * its buffer, so one given up since is never set as a vertex buffer.
	 */
	let facetColumn: TableColumn | null = null;
	/** What binding 6 is bound to (the mask, or the culling's list), so one that goes is let go of. */
	let boundRows: RowBits | DotsCull | null = null;
	/**
	 * The table's mask the last commit drew under, held past the lifecycle that
	 * acquired it, as the columns are (ColumnSwitches): replaced for another
	 * scale type or another x, it lets go of the mask, and its successor asks for
	 * the same one. Held by nobody, the filter's column would be read again
	 * from the database, and the dots wait for it.
	 */
	let heldMask: TableMask | null = null;
	const holdMask = (next: TableMask | null) => {
		if (next === heldMask) return;
		const before = heldMask;
		heldMask = next?.hold() ? next : null;
		before?.release();
	};
	/** The culling's inputs: ONE object, updated by each commit, read in the frame. */
	const cullInputs: CullInputs = {
		renderer: null,
		rows: 0,
		x: null,
		y: null,
		radius: null,
		mask: null,
		k: 1,
		cell: 1,
		saturate: 0,
		commits: 0,
		panX: false,
		panY: false
	};
	const cull = new DotsCull(gpuCoordinator, cullInputs);
	const pick = new DotsPick(
		() => gpuCoordinator.device,
		() => renderer ?? null
	);
	/** The mask the last commit drew under, whose version says which rows are in. */
	let drawnMask: RowBits | null = null;
	// What the culling keeps follows the opacity (cullK): read by the cull in
	// the frame, which runs again when they change. Not in the commit, so a
	// scrubbed opacity commits nothing.
	$effect(() => {
		cullInputs.k = cullK;
		cullInputs.saturate = cullSaturate;
		untrack(() => renderer?.invalidateLayer());
	});
	/** Whether the last commit drew nothing (blank): one is enough. */
	let blanked = false;
	/** Draw nothing until the next commit. */
	const blank = () => {
		const r = renderer;
		if (!r) return;
		blanked = true;
		// A count of 0 draws nothing, and the culled list is not drawn either.
		r.commit({ binning: null, morphed: null, columns: [], uniforms: [], count: 0 });
		drawsList = false;
		culling = false;
		cullInputs.renderer = null;
		cullInputs.rows = 0;
		cullInputs.x = null;
		cullInputs.y = null;
		cullInputs.group = null;
		cullInputs.groupScale = null;
		cullInputs.commits++;
	};
	// One dot an entity: the set drawn, and its travel (entity-morph.ts). It
	// asks for another commit by this number, which the commit below reads.
	let entityCommits = $state(0);
	const entityCharts = [chartContext.chartId];
	const entities = new EntityMorph(
		{
			gpu: gpuCoordinator,
			label: `dots-entities:${cullId}`,
			charts: () => entityCharts,
			renderer: () => renderer ?? null,
			scale: (axis) =>
				(axis === 'x' ? chartContext.xScaleState : chartContext.yScaleState) as ChannelScale | null,
			changed: () => entityCommits++,
			held: () => {
				// Only while the mark is culled: otherwise the culling reads nothing.
				if (cullInputs.x && entities.moving(BINDINGS.X)) {
					cullInputs.x = renderer.resolvedColumn(BINDINGS.X);
				}
				if (cullInputs.y && entities.moving(BINDINGS.Y)) {
					cullInputs.y = renderer.resolvedColumn(BINDINGS.Y);
				}
				cullInputs.commits++;
			},
			invalidate: () => gpuCoordinator.invalidateChart(chartContext.chartId),
			defer: (fn) => queueMicrotask(fn),
			// The chart's clock for these entities: labels of them travel on it too.
			clockFor: (key) =>
				chartContext.config?.entityClocks.hold(
					entityClockKey(key),
					gpuCoordinator,
					() => entityCharts
				) ?? null
		},
		[
			{ channel: 'x', binding: BINDINGS.X, axis: 'x' },
			{ channel: 'y', binding: BINDINGS.Y, axis: 'y' },
			{ channel: 'r', binding: BINDINGS.RADIUS }
		],
		{ channel: 'alpha', binding: BINDINGS.ALPHA }
	);
	/** The columns a result's rows are uploaded to for it. */
	const uploads = new EntityUploads(gpuCoordinator, `dots-result:${cullId}`);
	/** Whether the last commit drew entities. */
	let drewEntities = false;
	// A resident x or y switching to another column of its table travels
	// (column-switches.ts): the bookkeeping, called from the commit below.
	const switches = new ColumnSwitches(
		{
			bindShared: (binding, column) => renderer?.bindColumn(binding, column),
			unbindShared: (binding) => renderer?.bindColumn(binding, null),
			cullReads: (binding, column) => {
				// Only while the mark is culled: otherwise the culling reads nothing.
				if (binding === BINDINGS.X && cullInputs.x) cullInputs.x = column;
				if (binding === BINDINGS.Y && cullInputs.y) cullInputs.y = column;
				cullInputs.commits++;
			},
			scale: (axis) =>
				(axis === 'x' ? chartContext.xScaleState : chartContext.yScaleState) as ChannelScale | null,
			// Read in the commit, which puts the same origins in RendererCommit.
			origin: (axis) => (axis === 'x' ? originX : originY),
			morphable: () => !faceted && !bandAxis,
			defer: (fn) => queueMicrotask(fn),
			blank
		},
		[
			[BINDINGS.X, 'x'],
			[BINDINGS.Y, 'y']
		]
	);
	/** The driver's x or y input by binding, as a switch reads it. */
	const positionInput = (binding: number): Float32Array | TableColumn | null => {
		const data = binding === BINDINGS.X ? xData : yData;
		if (!data) return null;
		if (data instanceof Float32Array) return data;
		return isResident(data) ? data : NOT_RESIDENT;
	};

	/** Whether `binding` draws a morph's resolved buffer: a column switch's, or the entities'. */
	const moving = (binding: number) => switches.moving(binding) || entities.moving(binding);

	/** Whether the draw is the culled list, by `drawIndirect` (plain: read in the frame). */
	let drawsList = false;
	/** The same, reactive: whether the culling's placement work is registered. */
	let culling = $state(false);
	$effect(() => {
		if (!renderer?.resourcesCreated) return;
		// A bound column whose input is another now: a column switch begins,
		// before its new column is there (that is what it holds the dots for).
		// The chart's x and y scales are read so a scale swapped after the input
		// changed runs this again: that is what says the positions changed.
		void chartContext.xScaleState;
		void chartContext.yScaleState;
		void entityCommits;
		const pending = entitiesPending || !xData || !yData;
		const { input, set } = takeEntities(entities, uploads, entityInput, pending);
		// Entities are held and travel by themselves: no table column is bound.
		if (set) for (const binding of COLUMN_BINDINGS) switches.letGo(binding, renderer);
		else {
			if (drewEntities) {
				// Until the rows are committed below, or if they cannot be.
				drewEntities = false;
				blank();
			}
			switches.detect(renderer, positionInput);
			// A result with no rows: its channels are null, and the early
			// returns below would keep the last commit drawn.
			if (empty) {
				if (!blanked) blank();
				return;
			}
		}
		// Scales not ready (a colour or size slot): what was committed stays drawn.
		if (!ready) return;
		// Entities with nothing to draw from yet, or whose colour or size is not
		// gathered yet: the scale those are read by may be the new one already.
		if (set && !gatheredFrom(set, input, WAITED)) return;
		// Whole or not made: until the columns this mark uses are all there,
		// what was committed last stays drawn. A colour by value with no colour
		// column yet would draw from a buffer never written. A table's column
		// is there when its rows are on the GPU: reading `version` runs this
		// again when they land.
		// An entity's own columns where there are entities: always there.
		const x = set ? set.columns.x : xData;
		const y = set ? set.columns.y : yData;
		const r = set?.columns.r ?? radiusData;
		const alpha = set ? set.alpha : alphaData;
		const color = set ? (set.columns.fill ?? null) : colorValueData;
		if (!has(x) || !has(y) || !has(r) || !has(alpha)) return;
		if (colorMode === 1 && !has(color)) return;
		if (faceted && !has(facetData)) return;
		// Entities are not drawn on a band axis, so none are grouped.
		const grouped = set ? null : subBands;
		const groupIds = grouped?.ids ?? null;
		if (grouped && !has(groupIds)) return;

		const columns: [number, ColumnData][] = [];
		// An array is written to this renderer's own buffer; a column on the
		// GPU (a table's) is bound where it is and held
		// by the renderer while it is: both go in the commit.
		const column = (binding: number, data: ChannelData) => {
			if (set) {
				// Travelling, the morph's resolved buffer is drawn until it lands.
				if (!entities.moving(binding)) columns.push([binding, data]);
			} else if (!isResident(data)) {
				// No table column here: no switch, nothing held for one.
				switches.letGo(binding, renderer);
				columns.push([binding, data]);
			} else if (switches.moving(binding)) {
				// Morphing: the morph's resolved buffer is drawn until it lands,
				// and the switch binds the column it lands on.
			} else {
				// What a switch starts from, held for its copy (the renderer's
				// hold goes when the lifecycle's new column is committed).
				switches.keep(binding, data as TableColumn);
				columns.push([binding, data]);
			}
		};
		let morphed: RendererCommit['morphed'] = null;
		// Only a result's rows travel, one a category: a table's are each a dot.
		if (set) {
			column(BINDINGS.X, x);
			column(BINDINGS.Y, y);
			entities.noteDrawn();
			drewEntities = true;
		} else if (bandAxis && x instanceof Float32Array && y instanceof Float32Array) {
			const land = lands(dataVersion, landsFor) ? 'all' : undefined;
			morphed =
				bandAxis === 'x'
					? {
							bandAxis: 'x',
							bandIds: bandIds ?? x,
							channels: [[BINDINGS.Y, y]],
							land,
							scaled: SCALED_Y
						}
					: {
							bandAxis: 'y',
							bandIds: bandIds ?? y,
							channels: [[BINDINGS.X, x]],
							land,
							scaled: SCALED_X
						};
			// The band's own channel: a category id, never interpolated.
			if (bandAxis === 'x') column(BINDINGS.X, x);
			else column(BINDINGS.Y, y);
		} else {
			switches.release(renderer, positionInput);
			column(BINDINGS.X, x);
			column(BINDINGS.Y, y);
			// What a switch starts from: the scales these rows are drawn under.
			switches.noteDrawn(x.length);
		}
		column(BINDINGS.RADIUS, r);
		column(BINDINGS.ALPHA, alpha);
		if (color) column(BINDINGS.COLOR, color);
		else {
			switches.letGo(BINDINGS.COLOR, renderer);
			columns.push([BINDINGS.COLOR, null]);
		}
		if (groupIds) column(BINDINGS.GROUP, groupIds);
		else {
			switches.letGo(BINDINGS.GROUP, renderer);
			columns.push([BINDINGS.GROUP, null]);
		}

		const buffer = new ArrayBuffer(UNIFORM_BYTES.dotsMarkConstants);
		const view = new DataView(buffer);
		const LE = true;
		view.setUint32(UNIFORM_OFFSETS.COLOR_MODE, colorMode, LE);
		view.setUint32(UNIFORM_OFFSETS.COLOR_SCALE_INDEX, colorScaleIndex, LE);
		view.setUint32(UNIFORM_OFFSETS.GROUP_INDEX, groupIndex, LE);
		view.setUint32(UNIFORM_OFFSETS.SIZE_MODE, sizeMode, LE);
		view.setUint32(UNIFORM_OFFSETS.SIZE_SCALE_INDEX, sizeScaleIndex, LE);
		view.setFloat32(UNIFORM_OFFSETS.CONSTANT_COLOR + 0, constantColor[0], LE);
		view.setFloat32(UNIFORM_OFFSETS.CONSTANT_COLOR + 4, constantColor[1], LE);
		view.setFloat32(UNIFORM_OFFSETS.CONSTANT_COLOR + 8, constantColor[2], LE);
		view.setFloat32(UNIFORM_OFFSETS.CONSTANT_COLOR + 12, constantColor[3], LE);
		// A one-element array is a constant. (One row of a per-row array reads
		// element 0 either way.) With no colour column the binding is a stand-in
		// shorter than the rows: stride 0 keeps the read, unused, inside it.
		view.setUint32(UNIFORM_OFFSETS.RADIUS_STRIDE, strideOf(r), LE);
		view.setUint32(UNIFORM_OFFSETS.ALPHA_STRIDE, strideOf(alpha), LE);
		view.setUint32(UNIFORM_OFFSETS.COLOR_STRIDE, color ? 1 : 0, LE);
		// The mask, once its bits are computed (`ready` is the one thing read
		// reactively: computing it again on a brush frame runs nothing here).
		// Of entities, which have a row; travelling, every one: one that has none
		// on either side is nowhere (NaN), and one that leaves is still fading.
		const masked: RowBits | null = set
			? entities.travelling
				? null
				: set.present
			: mask?.ready
				? mask
				: null;
		holdMask(!set && mask?.ready ? mask : null);
		// Culled: a table's rows, drawn as the list each cell keeps. The mask
		// is then read by the culling, and the draw binds the list.
		const culled =
			// A table's rows only: a result's column on the GPU is never culled.
			culledInput &&
			!faceted &&
			isResident(x) &&
			isResident(y) &&
			(!groupIds || isResident(groupIds));
		const rowMode = culled ? ROW_MODE.LIST : masked ? ROW_MODE.MASK : ROW_MODE.ALL;
		// Bound where it is, as a column; its bits (or rows) change under the binding.
		const rowsBound = culled ? cull : masked;
		if (rowsBound !== boundRows) {
			boundRows = rowsBound;
			if (culled) {
				// Derived: the list is of the rows drawn, made again for each area
				// drawn (and larger for a pan image's): a new buffer is not new content.
				renderer.setExternalBinding(BINDINGS.ROWS, () => cull.kept ?? undefined, true);
			} else if (masked) {
				renderer.setExternalBinding(BINDINGS.ROWS, () => masked.buffer ?? undefined);
			} else {
				renderer.clearExternalBinding(BINDINGS.ROWS);
			}
		}
		view.setUint32(UNIFORM_OFFSETS.ROW_MODE, rowMode, LE);
		view.setFloat32(UNIFORM_OFFSETS.LAYER_ALPHA, 1, LE);
		// The renderer's to keep (easeOpacityTo): written back over this.
		view.setFloat32(UNIFORM_OFFSETS.OPACITY, 1, LE);
		view.setFloat32(UNIFORM_OFFSETS.JITTER, jitter, LE);
		view.setUint32(UNIFORM_OFFSETS.SUB_BAND_AXIS, grouped ? (grouped.axis === 'x' ? 1 : 2) : 0, LE);
		view.setFloat32(UNIFORM_OFFSETS.SUB_BAND_COUNT, grouped?.count ?? 0, LE);
		view.setUint32(UNIFORM_OFFSETS.GROUP_SCALE_INDEX, grouped?.scaleIndex ?? 0, LE);
		drawsList = culled;
		drawnMask = masked;
		pick.mask = masked;
		// A culled scatter is heavy and placed only by its scales: shown as an
		// image of itself while its chart pans (pan-image.ts), drawn in slices
		// across frames (about IMAGE_SLICE_ROWS rows a slice).
		renderer.imageable = culled;
		const slices = culled ? Math.max(1, Math.ceil(x.length / IMAGE_SLICE_ROWS)) : 0;
		renderer.imageSlices = slices;
		renderer.drawImageSlice = drawSlice;
		cullInputs.slices = slices;
		cullInputs.renderer = culled ? renderer : null;
		cullInputs.rows = culled ? x.length : 0;
		// While a switch moves a binding, the culling reads where it is drawn.
		cullInputs.x = !culled
			? null
			: moving(BINDINGS.X)
				? renderer.resolvedColumn(BINDINGS.X)
				: (x as GpuColumn);
		cullInputs.y = !culled
			? null
			: moving(BINDINGS.Y)
				? renderer.resolvedColumn(BINDINGS.Y)
				: (y as GpuColumn);
		cullInputs.radius = !culled
			? null
			: moving(BINDINGS.RADIUS)
				? renderer.resolvedColumn(BINDINGS.RADIUS)
				: r instanceof Float32Array
					? null
					: r;
		cullInputs.group = culled && isResident(groupIds) ? groupIds : null;
		cullInputs.groupScale = culled && grouped ? groupScale : null;
		cullInputs.mask = culled ? masked : null;
		cullInputs.cell = cullCell;
		cullInputs.panX = PANS.has(chartContext.scaleTypes?.x ?? '');
		cullInputs.panY = PANS.has(chartContext.scaleTypes?.y ?? '');
		cullInputs.commits++;
		culling = culled;

		const facetRows = faceted && facetData instanceof Float32Array ? facetData : null;
		facetColumn = faceted && facetData && !facetRows ? (facetData as TableColumn) : null;
		blanked = false;
		renderer.commit({
			binning: null,
			morphed,
			columns,
			// What each axis's positions were made less (MarkLifecycleV2.gpuOrigins):
			// a commit after either moved is the same rows again, and lands.
			originX: set ? set.origins.x : originX,
			originY: set ? set.origins.y : originY,
			vertex: facetRows ? [[FACET_VERTEX_SLOT, facetRows]] : undefined,
			uniforms: [[BINDINGS.CONSTANTS, new Uint8Array(buffer)]],
			count: x.length,
			// An entity's dot is no row of its own number.
			rows: set ? undefined : (inputs.rows ?? undefined)
		});
	});

	// The culling runs in the frame's placement pass, for the mark's chart, when
	// what its list depends on moved (DotsCull.place). Its list is given up when
	// the mark is no longer culled.
	$effect(() => {
		if (!culling || !renderer?.resourcesCreated) return;
		const key = `dots-cull:${cullId}`;
		const chartId = chartContext.chartId;
		gpuCoordinator.registerPlacement(key, chartId, cull.place, renderer);
		gpuCoordinator.invalidateChart(chartId);
		return () => {
			gpuCoordinator.removePlacement(key);
			cull.release();
		};
	});

	function createQuadGeometry() {
		return new Float32Array([-1, -1, 1, -1, -1, 1, 1, -1, 1, 1, -1, 1]);
	}

	/**
	 * One slice of the kept list (DotsCull.sliceArgs), for an image drawn
	 * across frames: as drawDots, its draw from the slice's record. Whether it
	 * drew (the list and its slices made).
	 */
	function drawSlice(passEncoder: GPURenderPassEncoder, slice: number): boolean {
		const slices = drawsList ? cull.sliceArgs : null;
		if (!slices || !host.geometry || faceted) return false;
		if (renderer.bindsElsewhere) {
			if (!renderer.syncExternal()) return false;
			passEncoder.setBindGroup(1, renderer.perDataBindGroup!);
		}
		passEncoder.setVertexBuffer(0, host.geometry);
		passEncoder.drawIndirect(slices, slice * 16);
		return true;
	}

	function drawDots(passEncoder: GPURenderPassEncoder) {
		if (!host.geometry || renderer.instanceCount === 0) return;
		if (renderer.bindsElsewhere) {
			// A table's column may have been given up or replaced since the bind
			// group was built: nothing is drawn until every one has its buffer,
			// and the group is set again after a rebuild (syncExternal).
			if (!renderer.syncExternal()) return;
			passEncoder.setBindGroup(1, renderer.perDataBindGroup!);
		}
		passEncoder.setVertexBuffer(0, host.geometry);
		if (faceted) {
			// The faceted pipeline declares vertex slot 1, so drawing without it is
			// a validation error that invalidates the entire command buffer — every
			// other mark on the canvas disappears too, with an error naming only
			// the pipeline. Skip this mark's draw until the facet data lands. (#193)
			const facetBuffer = facetColumn
				? facetColumn.buffer
				: renderer.getVertexBuffer(FACET_VERTEX_SLOT);
			if (!facetBuffer) return;
			passEncoder.setVertexBuffer(FACET_VERTEX_SLOT, facetBuffer);
		}
		if (drawsList) {
			// The kept rows, as many as the culling listed: none until it has run.
			const args = cull.ready ? cull.args : null;
			if (args) passEncoder.drawIndirect(args, 0);
			return;
		}
		passEncoder.draw(quadVertexCount, renderer.instanceCount);
	}

	void host.mount({
		init: {
			markShaderCode: dotsShaderCode,
			vertexBufferLayout,
			dataBindingConfig,
			rendererDefinition: dotRendererDefinition,
			// A faceted scatter is not culled: its facet is a per-instance attribute.
			// Nor is its tooltip picked: a cell of a facet grid has none.
			kernels: faceted ? undefined : [...DOTS_CULL_KERNELS, DOTS_PICK_KERNEL]
		}
	});

	// The renderer and its geometry: retained for a successor, or destroyed (RendererHost.end).
	const destroy = (): void =>
		host.end({
			before: () => {
				// Every column held, and every switch's new column: none stays held.
				switches.destroy();
				entities.destroy();
				uploads.clear();
				holdMask(null);
			}
		});

	return {
		get error() {
			return initializationError;
		},
		pickSource: () =>
			renderer?.pickSource(pick.search, drawnMask?.version ?? 0, drawnMask ? PICK_MASKED : 0) ??
			null,
		destroy
	};
}
