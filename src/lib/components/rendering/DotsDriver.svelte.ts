import { untrack } from 'svelte';
import { landingTracker } from './path-fold';
import { isNegativeOrNanExpr } from '$lib/gpu/NanShaderLib';
import { UNIFORM_BYTES } from './uniform-sizes';
import { RendererHost } from './RendererHost.svelte';
import type { GPUCoordinator } from '$lib/gpu';
import type { RendererCommit } from './BaseGPURenderer.svelte';
import type { ChannelScale } from '$lib/gpu/MorphedChannels';
import { ColumnSwitches } from './column-switches';
import type { TableColumn } from '$lib/gpu/TableColumns.svelte';
import { DerivedTimeColumn } from '$lib/gpu/TimeColumns.svelte';
import type { TableMask } from '$lib/gpu/TableMasks.svelte';
import { DEFAULT_STROKE_COLOR } from '$lib/scales/color-utils';
import type { ChartContext, WebGPUCanvasContext } from '$lib/types';
import { activityReads, markActivityWGSL } from './activity-reads';
import {
	DOTS_CULL_KERNELS,
	DOTS_MARK_CONSTANTS_WGSL,
	DotsCull,
	ROW_MODE,
	STACK_SHIFT,
	type CullInputs
} from './dots-cull';
import { IMAGE_SLICE_ROWS } from '$lib/gpu/pan-image';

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
	ROWS: 6
};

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
	OPACITY: 56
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
	 * shared with every mark that draws it: TableColumns). A time x or y of a
	 * result may be a column derived on the GPU from its exact values
	 * (TimeColumns): bound where it is too, but a result's, not the table's.
	 */
	xData: Float32Array | TableColumn | DerivedTimeColumn | null;
	yData: Float32Array | TableColumn | DerivedTimeColumn | null;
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
	facetData?: Float32Array | TableColumn | null;
	/**
	 * The selection over the table's rows, a bit a row (TableMasks), for a
	 * mark drawn from resident columns: a row whose bit is clear is not
	 * drawn. null: every row is.
	 */
	mask?: TableMask | null;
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
	const bandAxis = $derived(inputs.bandAxis ?? null);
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
		opacity: { binding: BINDINGS.CONSTANTS, offset: UNIFORM_OFFSETS.OPACITY },
		getCommitRest: () => inputs.onRest,
		// Destroyed by this driver's destroy, not with a component.
		detached: true
	});
	const renderer = $derived(host.renderer);
	const initializationError = $derived(host.error);
	let quadGeometryBuffer: GPUBuffer | undefined;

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
      // A dot of no radius (a size scale's 0, or a NaN) is no quad at all:
      // with the margin alone it would be a faint speck at its centre.
      let radiusWithPadding = select(
        0.0,
        displayRadius + max(1.5, frameUniforms.devicePixelRatio),
        displayRadius > 0.0
      );
      let worldPos = vec2<f32>(scaledX, scaledY) + quadPosition * radiusWithPadding;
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
      output.alpha = alpha * markConstants.opacity * entranceAlpha(0u) * selectionDim(
        ${markActivityWGSL(ACTIVITY_READS, {
					color: 'markConstants.colorMode, markConstants.colorScaleIndex, colorValue',
					x: 'x',
					y: 'y',
					group: 'markConstants.groupIndex'
				})}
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
	const has = <T extends Float32Array | TableColumn | DerivedTimeColumn>(
		data: T | null
	): data is T => !!data && (data instanceof Float32Array || (data.version > 0 && !!data.buffer));
	/** 0 for a constant (one element), 1 for a value a row. */
	const strideOf = (data: Float32Array | TableColumn | DerivedTimeColumn): number =>
		data instanceof Float32Array && data.length === 1 ? 0 : 1;
	const boundColumns = new Map<number, TableColumn>();
	/**
	 * The derived time columns bound, by binding: each held in its own store
	 * for as long as it is bound (the mark's lifecycle lets go of a result's
	 * column when the next result arrives, which may be before this driver
	 * commits it). Never through the column switches: those hold a TABLE's
	 * columns, and a result's column does not travel.
	 */
	const boundDerived = new Map<number, DerivedTimeColumn>();
	const letGoDerived = (binding: number): boolean => {
		const held = boundDerived.get(binding);
		if (!held) return false;
		boundDerived.delete(binding);
		gpuCoordinator.timeColumns.release(held);
		return true;
	};
	/** To the column switches a derived column is what an array is: not a table's. */
	const NOT_RESIDENT = new Float32Array(0);
	/** The bindings a table's column is bound to, so one that is an array again is let go. */
	const bound = new Set<number>();
	/**
	 * The facet's column when it is a table's, for the draw: the column, not
	 * its buffer, so one given up since is never set as a vertex buffer.
	 */
	let facetColumn: TableColumn | null = null;
	/** What binding 6 is bound to (the mask, or the culling's list), so one that goes is let go of. */
	let boundRows: TableMask | DotsCull | null = null;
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
	// What the culling keeps follows the opacity (cullK): read by the cull in
	// the frame, which runs again when they change. Not in the commit, so a
	// scrubbed opacity commits nothing.
	$effect(() => {
		cullInputs.k = cullK;
		cullInputs.saturate = cullSaturate;
		untrack(() => renderer?.invalidateLayer());
	});
	// The opacity, eased on the renderer's uniform: a scrubbed opacity morphs
	// with no commit.
	$effect(() => {
		const value = opacity;
		const r = renderer;
		untrack(() => r?.easeOpacityTo(value));
	});
	// A resident x or y switching to another column of its table travels
	// (column-switches.ts): the bookkeeping, called from the commit below.
	const switches = new ColumnSwitches(
		{
			columns: gpuCoordinator.tableColumns,
			bindShared: (binding, column) => {
				bound.add(binding);
				boundColumns.set(binding, column);
				renderer?.setExternalBinding(binding, () => column.buffer ?? undefined);
			},
			unbindShared: (binding) => {
				if (bound.delete(binding)) renderer?.clearExternalBinding(binding);
				boundColumns.delete(binding);
			},
			cullReads: (binding, column) => {
				// Only while the mark is culled: otherwise the culling reads nothing.
				if (binding === BINDINGS.X && cullInputs.x) cullInputs.x = column;
				if (binding === BINDINGS.Y && cullInputs.y) cullInputs.y = column;
				cullInputs.commits++;
			},
			scale: (axis) =>
				(axis === 'x' ? chartContext.xScaleState : chartContext.yScaleState) as ChannelScale | null,
			morphable: () => !faceted && !bandAxis,
			defer: (fn) => queueMicrotask(fn),
			blank: () => {
				const r = renderer;
				if (!r) return;
				// A count of 0 draws nothing, and the culled list is not drawn either.
				r.commit({ binning: null, morphed: null, columns: [], uniforms: [], count: 0 });
				drawsList = false;
				culling = false;
				cullInputs.renderer = null;
				cullInputs.rows = 0;
				cullInputs.x = null;
				cullInputs.y = null;
				cullInputs.commits++;
			}
		},
		[
			[BINDINGS.X, 'x'],
			[BINDINGS.Y, 'y']
		]
	);
	/** The driver's x or y input by binding, as a switch reads it. */
	const positionInput = (binding: number) => {
		const data = binding === BINDINGS.X ? xData : yData;
		return data instanceof DerivedTimeColumn ? NOT_RESIDENT : data;
	};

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
		switches.detect(renderer, positionInput);
		// Scales not ready (a colour or size slot): what was committed stays drawn.
		if (!ready) return;
		// Whole or not made: until the columns this mark uses are all there,
		// what was committed last stays drawn. A colour by value with no colour
		// column yet would draw from a buffer never written. A table's column
		// is there when its rows are on the GPU: reading `version` runs this
		// again when they land.
		if (!has(xData) || !has(yData) || !has(radiusData) || !has(alphaData)) return;
		if (colorMode === 1 && !has(colorValueData)) return;
		if (faceted && !has(facetData)) return;

		const columns: [number, Float32Array][] = [];
		// A table's column is bound where it is, not written: the renderer
		// looks its buffer up when it binds. An array is this renderer's own.
		const column = (binding: number, data: Float32Array | TableColumn | DerivedTimeColumn) => {
			if (data instanceof DerivedTimeColumn) {
				// No table column bound here: nothing held for one, no switch.
				switches.letGo(binding, renderer);
				boundColumns.delete(binding);
				if (boundDerived.get(binding) === data) return;
				// Let go of by its store already (cannot be, while its mark gives it): nothing to bind.
				if (!gpuCoordinator.timeColumns.retain(data)) return;
				letGoDerived(binding);
				boundDerived.set(binding, data);
				bound.add(binding);
				// Derived again under the binding (a step of its scale's origin):
				// the same buffer, other content.
				renderer.setExternalBinding(binding, () => data.buffer ?? undefined);
			} else if (data instanceof Float32Array) {
				// No table column bound here any more: nothing held for it.
				switches.letGo(binding, renderer);
				letGoDerived(binding);
				if (bound.delete(binding)) renderer.clearExternalBinding(binding);
				boundColumns.delete(binding);
				columns.push([binding, data]);
			} else if (switches.moving(binding)) {
				// Morphing: bound to the morph's resolved buffer until it lands.
			} else if (!bound.has(binding) || boundColumns.get(binding) !== data) {
				// Held, whichever channel: a lifecycle replaced for a switch lets go
				// of every column it read, and one that only this binding held
				// (a fill's) would be gone, the dots drawing nothing until read again.
				switches.keep(binding, data);
				letGoDerived(binding);
				bound.add(binding);
				boundColumns.set(binding, data);
				renderer.setExternalBinding(binding, () => data.buffer ?? undefined);
			}
		};
		let morphed: RendererCommit['morphed'] = null;
		// Only a result's rows travel: a table's rows are not on a band axis.
		if (bandAxis && xData instanceof Float32Array && yData instanceof Float32Array) {
			const land = lands(dataVersion, landsFor) ? 'all' : undefined;
			morphed =
				bandAxis === 'x'
					? {
							bandAxis: 'x',
							bandIds: xData,
							channels: [[BINDINGS.Y, yData]],
							land,
							scaled: SCALED_Y
						}
					: {
							bandAxis: 'y',
							bandIds: yData,
							channels: [[BINDINGS.X, xData]],
							land,
							scaled: SCALED_X
						};
			// The band's own channel: a category id, never interpolated.
			if (bandAxis === 'x') column(BINDINGS.X, xData);
			else column(BINDINGS.Y, yData);
		} else {
			switches.release(renderer, positionInput);
			column(BINDINGS.X, xData);
			column(BINDINGS.Y, yData);
			// What a switch starts from: the scales these rows are drawn under.
			switches.noteDrawn(xData.length);
		}
		column(BINDINGS.RADIUS, radiusData);
		column(BINDINGS.ALPHA, alphaData);
		if (colorValueData) column(BINDINGS.COLOR, colorValueData);
		else {
			switches.letGo(BINDINGS.COLOR, renderer);
			if (bound.delete(BINDINGS.COLOR)) renderer.clearExternalBinding(BINDINGS.COLOR);
			boundColumns.delete(BINDINGS.COLOR);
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
		view.setUint32(UNIFORM_OFFSETS.RADIUS_STRIDE, strideOf(radiusData), LE);
		view.setUint32(UNIFORM_OFFSETS.ALPHA_STRIDE, strideOf(alphaData), LE);
		view.setUint32(UNIFORM_OFFSETS.COLOR_STRIDE, colorValueData ? 1 : 0, LE);
		// The mask, once its bits are computed (`ready` is the one thing read
		// reactively: computing it again on a brush frame runs nothing here).
		const masked = mask?.ready ? mask : null;
		// Culled: a table's rows, drawn as the list each cell keeps. The mask
		// is then read by the culling, and the draw binds the list.
		const culled =
			culledInput &&
			!faceted &&
			!(xData instanceof Float32Array) &&
			!(yData instanceof Float32Array) &&
			// A result's derived column is not a table's rows: never culled.
			!(xData instanceof DerivedTimeColumn) &&
			!(yData instanceof DerivedTimeColumn);
		const rowMode = culled ? ROW_MODE.LIST : masked ? ROW_MODE.MASK : ROW_MODE.ALL;
		// Bound where it is, as a column; its bits (or rows) change under the binding.
		const rowsBound = culled ? cull : masked;
		if (rowsBound !== boundRows) {
			boundRows = rowsBound;
			if (culled) {
				bound.add(BINDINGS.ROWS);
				// Derived: the list is of the rows drawn, made again for each area
				// drawn (and larger for a pan image's): a new buffer is not new content.
				renderer.setExternalBinding(BINDINGS.ROWS, () => cull.kept ?? undefined, true);
			} else if (masked) {
				bound.add(BINDINGS.ROWS);
				renderer.setExternalBinding(BINDINGS.ROWS, () => masked.buffer ?? undefined);
			} else if (bound.delete(BINDINGS.ROWS)) {
				renderer.clearExternalBinding(BINDINGS.ROWS);
			}
		}
		view.setUint32(UNIFORM_OFFSETS.ROW_MODE, rowMode, LE);
		view.setFloat32(UNIFORM_OFFSETS.LAYER_ALPHA, 1, LE);
		// The renderer's to keep (easeOpacityTo): written back over this.
		view.setFloat32(UNIFORM_OFFSETS.OPACITY, 1, LE);
		drawsList = culled;
		// A culled scatter is heavy and placed only by its scales: shown as an
		// image of itself while its chart pans (pan-image.ts), drawn in slices
		// across frames (about IMAGE_SLICE_ROWS rows a slice).
		renderer.imageable = culled;
		const slices = culled ? Math.max(1, Math.ceil(xData.length / IMAGE_SLICE_ROWS)) : 0;
		renderer.imageSlices = slices;
		renderer.drawImageSlice = drawSlice;
		cullInputs.slices = slices;
		cullInputs.renderer = culled ? renderer : null;
		cullInputs.rows = culled ? xData.length : 0;
		// While a switch moves a binding, the culling reads where it is drawn.
		cullInputs.x = !culled
			? null
			: switches.moving(BINDINGS.X)
				? renderer.resolvedColumn(BINDINGS.X)
				: (xData as TableColumn);
		cullInputs.y = !culled
			? null
			: switches.moving(BINDINGS.Y)
				? renderer.resolvedColumn(BINDINGS.Y)
				: (yData as TableColumn);
		cullInputs.radius = culled && !(radiusData instanceof Float32Array) ? radiusData : null;
		cullInputs.mask = culled ? masked : null;
		cullInputs.cell = cullCell;
		cullInputs.panX = PANS.has(chartContext.scaleTypes?.x ?? '');
		cullInputs.panY = PANS.has(chartContext.scaleTypes?.y ?? '');
		cullInputs.commits++;
		culling = culled;

		const facetRows = faceted && facetData instanceof Float32Array ? facetData : null;
		facetColumn = faceted && facetData && !facetRows ? (facetData as TableColumn) : null;
		renderer.commit({
			binning: null,
			morphed,
			columns,
			vertex: facetRows ? [[FACET_VERTEX_SLOT, facetRows]] : undefined,
			uniforms: [[BINDINGS.CONSTANTS, new Uint8Array(buffer)]],
			count: xData.length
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

	// Facet layer registration (reactive — fires when FacetCells resolve)
	$effect(() => {
		if (!renderer?.resourcesCreated || !faceted) return;
		const ids = chartContext.facetChartIds;
		if (!ids?.length) return;
		renderer.registerFacetLayers(ids, drawDots);
	});

	function createQuadGeometry() {
		return new Float32Array([-1, -1, 1, -1, -1, 1, 1, -1, 1, 1, -1, 1]);
	}

	function initializeDotsGeometry() {
		const device = webGPUContext.getDevice();
		const quadVertices = createQuadGeometry();
		quadGeometryBuffer = device.createBuffer({
			size: quadVertices.byteLength,
			usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
			label: 'dots-geometry'
		});
		device.queue.writeBuffer(quadGeometryBuffer, 0, quadVertices);
	}

	/**
	 * One slice of the kept list (DotsCull.sliceArgs), for an image drawn
	 * across frames: as drawDots, its draw from the slice's record. Whether it
	 * drew (the list and its slices made).
	 */
	function drawSlice(passEncoder: GPURenderPassEncoder, slice: number): boolean {
		const slices = drawsList ? cull.sliceArgs : null;
		if (!slices || !quadGeometryBuffer || faceted) return false;
		if (bound.size > 0) {
			if (!renderer.syncExternal()) return false;
			passEncoder.setBindGroup(1, renderer.perDataBindGroup!);
		}
		passEncoder.setVertexBuffer(0, quadGeometryBuffer);
		passEncoder.drawIndirect(slices, slice * 16);
		return true;
	}

	function drawDots(passEncoder: GPURenderPassEncoder) {
		if (!quadGeometryBuffer || renderer.instanceCount === 0) return;
		if (bound.size > 0) {
			// A table's column may have been given up or replaced since the bind
			// group was built: nothing is drawn until every one has its buffer,
			// and the group is set again after a rebuild (syncExternal).
			if (!renderer.syncExternal()) return;
			passEncoder.setBindGroup(1, renderer.perDataBindGroup!);
		}
		passEncoder.setVertexBuffer(0, quadGeometryBuffer);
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
			kernels: faceted ? undefined : DOTS_CULL_KERNELS
		},
		async ready(r) {
			initializeDotsGeometry();
			// Non-faceted: register with the single chart canvas.
			// Faceted: registration handled by the reactive $effect above.
			if (!faceted) r.registerLayer(drawDots);
		}
	});

	// Clean up retained renderer from a previous instance once this renderer has data
	$effect(() => {
		if (renderer?.resourcesCreated && markId) {
			gpuCoordinator?.releaseRetained(markId);
		}
	});

	const destroy = () => {
		// From the host, not through this function's deriveds: it runs as the
		// effect that made the driver is torn down, after them.
		const r = host.renderer;
		// Every column held, and every switch's new column: none stays held.
		switches.destroy();
		for (const binding of [...boundDerived.keys()]) letGoDerived(binding);
		const qgb = quadGeometryBuffer;
		host.destroy();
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
	};

	return {
		get error() {
			return initializationError;
		},
		destroy
	};
}
