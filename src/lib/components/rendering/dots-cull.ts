/**
 * A scatter's culling: of its resident rows, only those each cell of the
 * plot keeps are drawn.
 *
 * Each cell keeps its k highest rows (the last k drawn there, on top of the
 * rest), a bit a row marks them, and the compactor lists them in ascending
 * order (gpu/BitsetCompactor): the ordinary dot draw then draws that list by
 * `drawIndirect`. What is drawn is a list of real rows, in their own order:
 * two cullings of one state draw the same pixels. The rows under the k are
 * not lost: the cell's bottom kept row stands for them, its opacity stacked
 * as many times as the rows it hides (exact for a stack of one colour at
 * one place: a discrete column, a diagonal), so k carries colours and their
 * order on top, and coverage comes from the count.
 *
 * In the frame's placement pass: two kernels, the compactor's three, one more:
 * - `keepTop` places each row with the chart's OWN scale code (compiled with
 *   the renderer's scale types, `InitConfig.kernels`), so it bins exactly
 *   where the dot is drawn. Rows are taken in reverse, so a cell's highest
 *   arrive about first and the rest skip it. A row the mask leaves out, one
 *   with no position (NaN: a NULL, or <= 0 on a log scale) and a dot of no
 *   radius are kept nowhere, as the draw draws them nowhere. A dot that
 *   reaches into the plot from outside is kept in a border cell.
 * - `markKept` sets the kept rows' bits and clears the slots, leaving where
 *   a cell hid rows its bottom kept row and its count.
 * - `tagKept`, over the list, finds each such bottom row by its cell and
 *   writes how many rows it stands for in its entry's top 7 bits; the draw
 *   stacks its opacity by that. It clears what markKept left.
 *
 * The grid (k + 1 u32 a cell) and the bits are scratch shared by every mark on
 * the page (`GPUCoordinator.cullGrid`, `.bitsetCompactor`): each use leaves
 * them zero. What a mark keeps is its list and its draw's arguments, and the
 * key that says when to run again (`DotsCull.place`).
 */
import type { BaseGPURenderer } from './BaseGPURenderer.svelte';
import type { GPUCoordinator } from '$lib/gpu';
import type { CompactTarget } from '$lib/gpu/BitsetCompactor';
import type { PlotViewport } from '$lib/gpu/plot-viewport';
import type { TableColumn } from '$lib/gpu/TableColumns.svelte';
import type { TableMask } from '$lib/gpu/TableMasks.svelte';
import { isNanExpr } from '$lib/gpu/NanShaderLib';
import { UNIFORM_BYTES } from './uniform-sizes';

/**
 * The dots' per-mark constants, as the draw reads them and `keepTop` does
 * (radius by the same rule). 64 bytes.
 */
export const DOTS_MARK_CONSTANTS_WGSL = /* wgsl */ `
    struct MarkConstants {
      colorMode: u32,           // 0 = constant, 1 = scale
      colorScaleIndex: u32,     // Index into colorConfigs
      sizeMode: u32,            // 0 = raw value, 1 = scale
      sizeScaleIndex: u32,      // Index into sizeConfigs
      constantColor: vec4<f32>, // Used when colorMode = 0
      groupIndex: u32,          // Page-wide filter group index, for activity reads
      // 1: a value a row. 0: one value for every row, at element 0.
      radiusStride: u32,
      alphaStride: u32,
      colorStride: u32,
      // Which rows are drawn, through binding 6: 0 every row (instance i is
      // row i), 1 a row whose bit in the mask there is set, 2 the rows listed
      // there (a culled scatter's kept rows: instance i is row rows[i]).
      rowMode: u32,
      layerAlpha: f32,          // Animated presence/handoff alpha (BaseGPURenderer.fadeLayerTo)
      opacity: f32,             // The mark's opacity, eased (BaseGPURenderer.easeOpacityTo)
      _pad2: u32,
    };`;

export const ROW_MODE = { ALL: 0, MASK: 1, LIST: 2 } as const;

/** The bindings of the dots' group 1 the kernels share with the draw, and their own. */
const B = {
	X: 0,
	Y: 1,
	RADIUS: 2,
	CONSTANTS: 5,
	MASK: 6,
	PARAMS: 7,
	GRID: 8,
	BITS: 9,
	KEPT: 10,
	ARGS: 11
};

const CULL_PARAMS_WGSL = /* wgsl */ `
    struct CullParams {
      rows: u32,
      k: u32,
      gridW: u32,
      gridH: u32,
      // Cells across the plot on x: a row at normalized position t along
      // the axis is in column floor(phaseX + t * cellsX) (cellGrid).
      cellsX: f32,
      // 1: a row whose bit in the mask is clear is kept nowhere.
      maskOn: u32,
      // Where the plot's start falls within its cell, in [0, 1) of a cell.
      phaseX: f32,
      phaseY: f32,
      cellsY: f32,
      _pad0: u32,
      // Rows a cell counts at most (cullSaturation): 0 counts none, and no
      // kept row stands for others.
      saturate: u32,
      _pad1: u32,
    };
    @group(1) @binding(${B.PARAMS}) var<uniform> cull: CullParams;`;

const WORKGROUP = 64;
/** WebGPU's default limit on workgroups a dimension: the kernels stride past it. */
const MAX_GROUPS = 65535;

/** No cell: a row kept nowhere. */
const NO_CELL = '0xffffffffu';

/**
 * Where a row is kept: its cell, or NO_CELL. Shared by `keepTop`, which
 * keeps it there, and `tagKept`, which finds it there again, so the two
 * agree to the bit.
 */
const CELL_OF_WGSL = /* wgsl */ `
    fn cellOf(row: u32) -> u32 {
      let x = xValues[row];
      let y = yValues[row];
      let rawRadius = radiusValues[row * markConstants.radiusStride];
      // As the draw: a size scale maps the raw value.
      var radius: f32;
      if (markConstants.sizeMode == 1u) {
        radius = getSizeFromScale(markConstants.sizeScaleIndex, rawRadius);
      } else {
        radius = rawRadius;
      }

      {{X_AXIS_LOGIC}}
      {{Y_AXIS_LOGIC}}

      let displayRadius = radius * frameUniforms.devicePixelRatio;
      // Drawn nowhere, kept nowhere: no position (by its bits: a float test
      // of NaN is folded away on Apple GPUs), or no radius (the draw's own
      // test). A NaN would pass no bounds test below and clamp into a cell.
      if (${isNanExpr('scaledX')} || ${isNanExpr('scaledY')} || !(displayRadius > 0.0)) {
        return ${NO_CELL};
      }
      // The dot's quad, as the draw sizes it: kept when it reaches the plot.
      let pad = displayRadius + max(1.5, frameUniforms.devicePixelRatio);
      let size = frameUniforms.resolution;
      if (scaledX < -pad || scaledY < -pad || scaledX >= size.x + pad || scaledY >= size.y + pad) {
        return ${NO_CELL};
      }
      // The grid (cellGrid): on an axis that pans, cells fixed in the scale's
      // own units, so a pan or a zoom within a step keeps every row in its
      // cell; on a band or point axis, fixed on screen. Measured along each
      // axis from its start (y from the bottom, as its domain runs), so the
      // grid needs nothing of the screen's direction. The first row and
      // column take the part of a cell before the plot's first line; a dot
      // reaching in from outside is kept in a border cell.
      let range = frameUniforms.rangeMax - frameUniforms.rangeMin;
      let t = vec2<f32>(
        (scaledX - frameUniforms.rangeMin.x) / range.x,
        (frameUniforms.rangeMax.y - scaledY) / range.y
      );
      let last = vec2<f32>(f32(cull.gridW - 1u), f32(cull.gridH - 1u));
      let at = floor(vec2<f32>(cull.phaseX, cull.phaseY) + t * vec2<f32>(cull.cellsX, cull.cellsY));
      let g = vec2<u32>(clamp(at, vec2<f32>(0.0), last));
      return g.y * cull.gridW + g.x;
    }`;

/** The columns a row's cell is found from, as `cellOf` reads them. */
const ROW_COLUMNS_WGSL = /* wgsl */ `
    ${DOTS_MARK_CONSTANTS_WGSL}
    @group(1) @binding(${B.CONSTANTS}) var<uniform> markConstants: MarkConstants;
    ${CULL_PARAMS_WGSL}
    @group(1) @binding(${B.X}) var<storage, read> xValues: array<f32>;
    @group(1) @binding(${B.Y}) var<storage, read> yValues: array<f32>;
    @group(1) @binding(${B.RADIUS}) var<storage, read> radiusValues: array<f32>;
    // A cell: k slots, its highest rows (row + 1, highest first), then how
    // many rows landed there (up to cull.saturate).
    @group(1) @binding(${B.GRID}) var<storage, read_write> grid: array<atomic<u32>>;`;

const KEEP_TOP_WGSL = /* wgsl */ `
    ${ROW_COLUMNS_WGSL}
    @group(1) @binding(${B.MASK}) var<storage, read> maskBits: array<u32>;
    ${CELL_OF_WGSL}

    // A row into its cell's k highest: a cascade of atomic maxima, what a
    // slot gives up moving to the next, what the last gives up gone. And
    // counted, until the count is past what any stack shows (no atomic then:
    // a dense cell stops paying for its rows).
    fn keepRow(row: u32) {
      if (cull.maskOn != 0u && ((maskBits[row >> 5u] >> (row & 31u)) & 1u) == 0u) { return; }
      let cell = cellOf(row);
      if (cell == ${NO_CELL}) { return; }
      let base = cell * (cull.k + 1u);
      if (atomicLoad(&grid[base + cull.k]) < cull.saturate) {
        atomicAdd(&grid[base + cull.k], 1u);
      }
      var v = row + 1u;
      if (v > atomicLoad(&grid[base + cull.k - 1u])) {
        for (var j = 0u; j < cull.k; j++) {
          v = min(atomicMax(&grid[base + j], v), v);
          if (v == 0u) { break; }
        }
      }
    }

    @compute @workgroup_size(${WORKGROUP})
    fn keepTop(
      @builtin(global_invocation_id) id: vec3<u32>,
      @builtin(num_workgroups) groups: vec3<u32>
    ) {
      // Strided: more rows than one dispatch's workgroups cover. Taken in
      // reverse, so a cell's highest arrive about first and the rest skip it.
      let stride = groups.x * ${WORKGROUP}u;
      for (var j = id.x; j < cull.rows; j += stride) {
        keepRow(cull.rows - 1u - j);
      }
    }`;

const MARK_KEPT_WGSL = /* wgsl */ `
    ${CULL_PARAMS_WGSL}
    @group(1) @binding(${B.GRID}) var<storage, read_write> grid: array<atomic<u32>>;
    @group(1) @binding(${B.BITS}) var<storage, read_write> keep: array<atomic<u32>>;

    // A cell's kept rows into the bit a row, and its slots cleared. A cell's
    // slots hold its rows highest first, none after the first empty one.
    // Where more rows landed than it keeps, its bottom kept row and the count
    // wait in the cell for tagKept, which clears them; else the count goes.
    @compute @workgroup_size(${WORKGROUP})
    fn markKept(
      @builtin(global_invocation_id) id: vec3<u32>,
      @builtin(num_workgroups) groups: vec3<u32>
    ) {
      let stride = groups.x * ${WORKGROUP}u;
      let cells = cull.gridW * cull.gridH;
      for (var c = id.x; c < cells; c += stride) {
        let base = c * (cull.k + 1u);
        var kept = 0u;
        var bottom = 0u;
        for (var j = 0u; j < cull.k; j++) {
          let v = atomicLoad(&grid[base + j]);
          if (v == 0u) { break; }
          atomicStore(&grid[base + j], 0u);
          let row = v - 1u;
          atomicOr(&keep[row >> 5u], 1u << (row & 31u));
          bottom = v;
          kept++;
        }
        let count = atomicLoad(&grid[base + cull.k]);
        if (count > kept) {
          atomicStore(&grid[base], bottom);
        } else if (count != 0u) {
          atomicStore(&grid[base + cull.k], 0u);
        }
      }
    }`;

/** Bits of a kept-list entry that say how many rows its dot stands for, past its own. */
export const STACK_SHIFT = 25;
/** Rows a list entry can name: below 2^25 (33.5M); a larger table is listed without stacks. */
export const STACK_ROWS = 2 ** STACK_SHIFT;
const STACK_MAX = 127;

const TAG_KEPT_WGSL = /* wgsl */ `
    ${ROW_COLUMNS_WGSL}
    @group(1) @binding(${B.KEPT}) var<storage, read_write> kept: array<u32>;
    @group(1) @binding(${B.ARGS}) var<storage, read> args: array<u32>;
    ${CELL_OF_WGSL}

    // Each cell's bottom kept row stands for the rows under it that are not
    // drawn: how many rides in its entry's top bits (the draw stacks its
    // opacity that many times over). Found by its cell, as keepTop placed
    // it; the cell's bottom and count then cleared.
    @compute @workgroup_size(${WORKGROUP})
    fn tagKept(
      @builtin(global_invocation_id) id: vec3<u32>,
      @builtin(num_workgroups) groups: vec3<u32>
    ) {
      let stride = groups.x * ${WORKGROUP}u;
      let listed = args[1];
      for (var i = id.x; i < listed; i += stride) {
        let row = kept[i];
        let cell = cellOf(row);
        if (cell == ${NO_CELL}) { continue; }
        let base = cell * (cull.k + 1u);
        if (atomicLoad(&grid[base]) != row + 1u) { continue; }
        let count = min(atomicLoad(&grid[base + cull.k]), cull.saturate);
        let under = min(count - cull.k, ${STACK_MAX}u);
        kept[i] = row | (under << ${STACK_SHIFT}u);
        atomicStore(&grid[base], 0u);
        atomicStore(&grid[base + cull.k], 0u);
      }
    }`;

const COMPUTE = 4; // GPUShaderStage.COMPUTE, without the global (absent in Node).
const entry = (binding: number, type: string) => ({ binding, type, visibility: COMPUTE });

const ROW_COLUMN_BINDINGS = [
	entry(B.X, 'read-only-storage'),
	entry(B.Y, 'read-only-storage'),
	entry(B.RADIUS, 'read-only-storage'),
	entry(B.CONSTANTS, 'uniform'),
	entry(B.PARAMS, 'uniform'),
	entry(B.GRID, 'storage')
];

/** The dots renderer's culling kernels (`InitConfig.kernels`). */
export const DOTS_CULL_KERNELS = [
	{
		name: 'cull-keep-top',
		code: KEEP_TOP_WGSL,
		entryPoint: 'keepTop',
		bindings: [...ROW_COLUMN_BINDINGS, entry(B.MASK, 'read-only-storage')]
	},
	{
		name: 'cull-mark-kept',
		code: MARK_KEPT_WGSL,
		entryPoint: 'markKept',
		bindings: [entry(B.PARAMS, 'uniform'), entry(B.GRID, 'storage'), entry(B.BITS, 'storage')]
	},
	{
		name: 'cull-tag-kept',
		code: TAG_KEPT_WGSL,
		entryPoint: 'tagKept',
		bindings: [...ROW_COLUMN_BINDINGS, entry(B.KEPT, 'storage'), entry(B.ARGS, 'read-only-storage')]
	}
];

/**
 * Most rows a cell keeps. The rows under them are not lost: the bottom kept
 * row stands for them (its opacity stacked), so k keeps colours and order on
 * top, not coverage.
 */
export const CULL_MAX_K = 3;

/**
 * Rows a cell keeps for a dot's opacity `alpha`: those whose colours show,
 * (1 - alpha)^k about 1/8 under them, at most CULL_MAX_K. 1 opaque, 2 at
 * 0.75, 3 at 0.5 and below. null: an opacity a row, which takes the cap.
 */
export function cullK(alpha: number | null): number {
	if (alpha === null || !Number.isFinite(alpha)) return CULL_MAX_K;
	if (alpha >= 1 || alpha <= 0) return 1;
	// Less a hair: 3.0000000000000004 is 3.
	const k = Math.ceil(Math.log(1 / 8) / Math.log(1 - alpha) - 1e-9);
	return Math.min(CULL_MAX_K, Math.max(1, k));
}

/**
 * Rows a cell counts, at most, with `k` kept: as many as its bottom kept row
 * can stand for (k + 127), for every dot. Not where its centre stops showing
 * ((1 - alpha)^n < 1/256): a stack's antialiased rim is faint, alpha times
 * the edge, and a deep stack of rims draws the full draw's line wider
 * (measured on splom-200k's x = y charts: counting to 25 at alpha 0.2 left
 * 3 to 9 % of their pixels more than 16 levels short, to 130 3 to 5 %).
 * An opaque dot's rim is translucent too. A dense cell stops counting
 * there: no atomic past it.
 */
export function cullSaturation(k: number): number {
	return k + STACK_MAX;
}

/**
 * A cell's side in CSS pixels for a dot of radius `radius`, or 0 for one
 * device pixel: a larger dot covers the cells around it, so its cell may
 * be larger (measured at r = 4: a 2 px cell differs from every row in
 * 0.29 % of pixels). A small dot takes a device pixel: a cell's hidden rows
 * are drawn where its bottom kept row is, and in a 1 CSS px cell at r = 1
 * that is as far off as the dot is wide (splom-200k: half-pixel cells took
 * the worst chart from 4.1 % of pixels more than 16 levels off to 0.34 %).
 * null: a radius a row, which takes a device pixel.
 */
export function cullCell(radius: number | null): number {
	if (radius === null || !Number.isFinite(radius)) return 0;
	return Math.floor(radius / 1.5);
}

/** A column on the GPU as the culling reads it: its buffer (null: not there), and a version that moves with its contents. */
export interface GpuColumn {
	readonly buffer: GPUBuffer | null;
	readonly version: number;
}

/**
 * What one mark's culling reads: ONE object, which its driver updates as it
 * commits (nothing is made a frame). Buffers are looked up when it runs.
 */
export interface CullInputs {
	renderer: BaseGPURenderer | null;
	rows: number;
	/**
	 * The positions: a table's column, or while a column switch morphs, the
	 * morph's resolved buffer (BaseGPURenderer.resolvedColumn), whose version
	 * moves on each frame it moves. Compared by object and version.
	 */
	x: GpuColumn | null;
	y: GpuColumn | null;
	/** A table's column, or the renderer's own buffer (a constant). */
	radius: TableColumn | null;
	mask: TableMask | null;
	k: number;
	/** In CSS pixels. */
	cell: number;
	/** Moves with every commit of the mark: its constants (radius, size scale). */
	commits: number;
	/** Whether each axis pans by translation (linear, time, log, symlog): its cells are then fixed in its units (cellGrid). */
	panX: boolean;
	panY: boolean;
	/** Rows a cell counts at most (cullSaturation): what its bottom kept row may stand for. */
	saturate: number;
}

/**
 * A group-1 bind group: its bindings, the buffers it was made from, and the
 * buffers for the next run (filled in place: a pan runs every frame).
 */
interface Group {
	bindings: readonly number[];
	group: GPUBindGroup | null;
	layout: GPUBindGroupLayout | null;
	bound: (GPUBuffer | null)[];
	next: (GPUBuffer | null)[];
}

const groupOf = (bindings: readonly number[]): Group => ({
	bindings,
	group: null,
	layout: null,
	bound: bindings.map(() => null),
	next: bindings.map(() => null)
});

const KEEP_BINDINGS = [B.X, B.Y, B.RADIUS, B.CONSTANTS, B.MASK, B.PARAMS, B.GRID];
const MARK_BINDINGS = [B.PARAMS, B.GRID, B.BITS];
const TAG_BINDINGS = [B.X, B.Y, B.RADIUS, B.CONSTANTS, B.PARAMS, B.GRID, B.KEPT, B.ARGS];

/**
 * One mark's culling: its kept rows and the key that says when to run again.
 * `place` is its placement work (GPUCoordinator.registerPlacement); `ready`
 * says whether `target` holds rows culled for what is drawn now.
 */
export class DotsCull {
	#gpu: GPUCoordinator;
	#inputs: CullInputs;
	#target: CompactTarget | null = null;
	#params: GPUBuffer | null = null;
	#paramsData = new ArrayBuffer(UNIFORM_BYTES.dotsCullParams);
	#paramsU32 = new Uint32Array(this.#paramsData);
	#paramsF32 = new Float32Array(this.#paramsData);
	/** The parameters last uploaded: a re-cull whose parameters are the same uploads none (a brush). */
	#paramsSent = new Uint32Array(UNIFORM_BYTES.dotsCullParams / 4);
	#paramsFresh = false;
	/** gridFor's answer, reused: a pan re-culls every frame. */
	#grid = { cellPx: 0, gridW: 0, gridH: 0 };
	#keep = groupOf(KEEP_BINDINGS);
	#mark = groupOf(MARK_BINDINGS);
	#tag = groupOf(TAG_BINDINGS);
	#ready = false;

	// The key: what the last run read.
	#scales = new Float32Array(8);
	#width = -1;
	#height = -1;
	#dpr = -1;
	#x: GpuColumn | null = null;
	#xVersion = -1;
	#y: GpuColumn | null = null;
	#yVersion = -1;
	#radius: TableColumn | null = null;
	#radiusVersion = -1;
	#mask: TableMask | null = null;
	#maskVersion = -1;
	#k = -1;
	#cell = -1;
	#commits = -1;
	#saturate = -1;
	#keepPipeline: GPUComputePipeline | null = null;
	/** cellGrid's answers, reused: a pan re-culls every frame. */
	#gridX: AxisGrid = { cells: 0, phase: 0, cellPx: 0 };
	#gridY: AxisGrid = { cells: 0, phase: 0, cellPx: 0 };

	constructor(gpu: GPUCoordinator, inputs: CullInputs) {
		this.#gpu = gpu;
		this.#inputs = inputs;
	}

	/** Whether the list holds the rows to draw: drawn by `drawIndirect(args)`. */
	get ready(): boolean {
		return this.#ready && !!this.#target?.args;
	}
	get kept(): GPUBuffer | null {
		return this.#target?.kept ?? null;
	}
	get args(): GPUBuffer | null {
		return this.#target?.args ?? null;
	}

	/**
	 * The placement work: run the kernels and the compactor when anything the
	 * kept rows depend on moved since they last ran, else nothing. Allocates
	 * nothing unless the list must grow (a larger plot, a larger k).
	 */
	place = (
		pass: GPUComputePassEncoder,
		immediates: Float32Array<ArrayBuffer>,
		_rows: Uint32Array<ArrayBuffer>,
		viewport: PlotViewport
	): void => {
		const inputs = this.#inputs;
		const renderer = inputs.renderer;
		if (!renderer || inputs.rows === 0 || !inputs.x || !inputs.y) return;
		const keepKernel = renderer.kernel('cull-keep-top');
		const markKernel = renderer.kernel('cull-mark-kept');
		const tagKernel = renderer.kernel('cull-tag-kept');
		const constants = renderer.bufferFor(B.CONSTANTS);
		const x = inputs.x.buffer;
		const y = inputs.y.buffer;
		const radius = inputs.radius ? inputs.radius.buffer : renderer.bufferFor(B.RADIUS);
		if (!keepKernel || !markKernel || !tagKernel || !constants || !x || !y || !radius) return;
		const mask = inputs.mask;
		if (mask && !mask.buffer) return;

		const dpr = typeof window === 'undefined' ? 1 : window.devicePixelRatio || 1;
		const device = this.#gpu.device;
		if (!device) return;
		// Each axis's step makes a cell 1 to 2 times the smallest, so the
		// smallest is half the rule's: a cell is then never larger than the
		// rule, the size at which what a cell hides does not show (a row is
		// drawn where its cell's bottom kept row is). Not under a device
		// pixel, and no smaller than the grid's budget allows.
		const { cellPx: minCellPx } = gridFor(
			viewport.width,
			viewport.height,
			Math.max(1, (inputs.cell * dpr) / 2),
			inputs.k,
			Math.min(device.limits?.maxStorageBufferBindingSize ?? GRID_BUDGET, GRID_BUDGET),
			this.#grid
		);
		const gx = cellGrid(
			immediates[0],
			immediates[2],
			viewport.width,
			minCellPx,
			inputs.panX,
			this.#gridX
		);
		const gy = cellGrid(
			immediates[4],
			immediates[6],
			viewport.height,
			minCellPx,
			inputs.panY,
			this.#gridY
		);
		const gridW = Math.max(1, Math.ceil(gx.cells) + 1);
		const gridH = Math.max(1, Math.ceil(gy.cells) + 1);
		const k = inputs.k;
		const capacity = Math.min(inputs.rows, gridW * gridH * k);

		// The list: one for these rows, grown to the cells' worth, never shrunk.
		const compactor = this.#gpu.bitsetCompactor;
		let target = this.#target;
		if (!target?.kept || target.rows !== inputs.rows || target.capacity < capacity) {
			if (target) compactor.release(target);
			target = this.#target = compactor.target(inputs.rows, capacity);
			this.#ready = false;
		}

		if (
			this.#ready &&
			!this.#scalesMoved(immediates) &&
			this.#width === viewport.width &&
			this.#height === viewport.height &&
			this.#dpr === dpr &&
			this.#x === inputs.x &&
			this.#xVersion === inputs.x.version &&
			this.#y === inputs.y &&
			this.#yVersion === inputs.y.version &&
			this.#radius === inputs.radius &&
			this.#radiusVersion === (inputs.radius?.version ?? 0) &&
			this.#mask === mask &&
			this.#maskVersion === (mask?.version ?? 0) &&
			this.#k === k &&
			this.#cell === inputs.cell &&
			this.#commits === inputs.commits &&
			this.#saturate === inputs.saturate &&
			this.#keepPipeline === keepKernel.pipeline
		) {
			return;
		}

		const grid = this.#gpu.cullGrid.at(gridW * gridH * (k + 1) * 4);
		const bits = compactor.bits(inputs.rows);
		const params = (this.#params ??= device.createBuffer({
			label: 'dots cull params',
			size: UNIFORM_BYTES.dotsCullParams,
			usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
		}));
		const p = this.#paramsU32;
		p[0] = inputs.rows;
		p[1] = k;
		p[2] = gridW;
		p[3] = gridH;
		this.#paramsF32[4] = gx.cells;
		p[5] = mask ? 1 : 0;
		this.#paramsF32[6] = gx.phase;
		this.#paramsF32[7] = gy.phase;
		this.#paramsF32[8] = gy.cells;
		p[9] = 0;
		// A list entry names a row in 25 bits: past them, no stacks.
		p[10] = inputs.rows < STACK_ROWS ? inputs.saturate : 0;
		if (!this.#paramsFresh || !sameWords(p, this.#paramsSent)) {
			device.queue.writeBuffer(params, 0, this.#paramsData);
			this.#paramsSent.set(p);
			this.#paramsFresh = true;
		}

		// In KEEP_BINDINGS' order. The mask's binding: x when there is none (never read).
		const keepNext = this.#keep.next;
		keepNext[0] = x;
		keepNext[1] = y;
		keepNext[2] = radius;
		keepNext[3] = constants;
		keepNext[4] = mask?.buffer ?? x;
		keepNext[5] = params;
		keepNext[6] = grid;
		const keep = this.#group(device, this.#keep, keepKernel.layout);
		const markNext = this.#mark.next;
		markNext[0] = params;
		markNext[1] = grid;
		markNext[2] = bits;
		const mark = this.#group(device, this.#mark, markKernel.layout);
		const tagNext = this.#tag.next;
		tagNext[0] = x;
		tagNext[1] = y;
		tagNext[2] = radius;
		tagNext[3] = constants;
		tagNext[4] = params;
		tagNext[5] = grid;
		tagNext[6] = target.kept;
		tagNext[7] = target.args;
		const tag = this.#group(device, this.#tag, tagKernel.layout);

		// The chart's immediates after each pipeline, as the placement kernels set them.
		pass.setPipeline(keepKernel.pipeline);
		pass.setBindGroup(1, keep);
		pass.setImmediates(0, immediates);
		pass.dispatchWorkgroups(Math.min(MAX_GROUPS, Math.ceil(inputs.rows / WORKGROUP)));
		pass.setPipeline(markKernel.pipeline);
		pass.setBindGroup(1, mark);
		pass.setImmediates(0, immediates);
		pass.dispatchWorkgroups(Math.min(MAX_GROUPS, Math.ceil((gridW * gridH) / WORKGROUP)));
		compactor.encode(pass, target);
		// The bottom kept row of each cell that hid rows stands for them (its
		// entry's top bits). The compactor set its own group 0: the chart's again.
		this.#gpu.rebindPlacement(pass);
		pass.setPipeline(tagKernel.pipeline);
		pass.setBindGroup(1, tag);
		pass.setImmediates(0, immediates);
		pass.dispatchWorkgroups(Math.min(MAX_GROUPS, Math.ceil(target.capacity / WORKGROUP)));
		this.#ready = true;

		for (let i = 0; i < 8; i++) this.#scales[i] = immediates[i];
		this.#width = viewport.width;
		this.#height = viewport.height;
		this.#dpr = dpr;
		this.#x = inputs.x;
		this.#xVersion = inputs.x.version;
		this.#y = inputs.y;
		this.#yVersion = inputs.y.version;
		this.#radius = inputs.radius;
		this.#radiusVersion = inputs.radius?.version ?? 0;
		this.#mask = mask;
		this.#maskVersion = mask?.version ?? 0;
		this.#k = k;
		this.#cell = inputs.cell;
		this.#commits = inputs.commits;
		this.#saturate = inputs.saturate;
		this.#keepPipeline = keepKernel.pipeline;
	};

	/** Gives up the list, its arguments and the parameters: retired, a frame may read them. */
	release(): void {
		if (this.#target) this.#gpu.bitsetCompactor.release(this.#target);
		this.#target = null;
		if (this.#params) this.#gpu.retire(this.#params);
		this.#params = null;
		this.#paramsFresh = false;
		this.#keep.group = this.#mark.group = this.#tag.group = null;
		this.#ready = false;
	}

	/** The x and y scales' params: the immediates' first 32 bytes (not the entrance). */
	#scalesMoved(immediates: Float32Array): boolean {
		const held = this.#scales;
		for (let i = 0; i < 8; i++) {
			// Object.is: a NaN param equals itself, so an empty domain is not "moved" every frame.
			if (!Object.is(held[i], immediates[i])) return true;
		}
		return false;
	}

	/** `group` made again from its `next` buffers when its layout or any buffer changed. */
	#group(device: GPUDevice, group: Group, layout: GPUBindGroupLayout): GPUBindGroup {
		let changed = group.group === null || group.layout !== layout;
		for (let i = 0; i < group.next.length; i++) {
			if (group.bound[i] !== group.next[i]) {
				group.bound[i] = group.next[i];
				changed = true;
			}
		}
		if (changed) {
			group.layout = layout;
			group.group = device.createBindGroup({
				label: 'dots cull',
				layout,
				entries: group.bindings.map((binding, i) => ({
					binding,
					resource: { buffer: group.bound[i]! }
				}))
			});
		}
		return group.group!;
	}
}

/** One axis of the grid (`cellGrid`): cells across the plot, the plot's start within its cell, a cell in device px. */
export interface AxisGrid {
	cells: number;
	phase: number;
	cellPx: number;
}

/**
 * One axis of the culling's grid. On an axis that pans by translation
 * (linear, time, log, symlog), cells are fixed in the scale's own units (what
 * p1 and p3 are in: the logarithm on a log scale): a step of 2^n units, the
 * smallest whose cell is at least `minCellPx` on screen, so a cell is 1 to 2
 * times it (the culling asks for half the rule's cell: never larger than
 * the rule). Lines at whole multiples of the step from 0, so the grid is the
 * same for every chart on a scale and every run.
 *
 * A pan, or a zoom within a step, then keeps every row in its cell: the
 * rows kept are the same, only drawn elsewhere. A zoom across a step splits
 * each cell in four or merges four, and since a cell keeps its HIGHEST rows,
 * the top k of a merged cell are among its four parts' top ks: zooming in
 * only adds dots, zooming out only takes them away (dots-cull.test.ts).
 *
 * A row at normalized position t = (u - p1) * p3 is in cell
 * floor(phase + t * cells): with s = sign(p3), phase + t * cells is
 * s * u / step plus a whole number. The phase is taken in f64 from the f32
 * params the kernel reads, so a far-off domain (a time in ms) loses nothing.
 * A band or point axis, or a scale with no stretch, keeps a grid fixed on
 * screen: phase 0, cells of `minCellPx`. Written into `out`.
 */
export function cellGrid(
	p1: number,
	p3: number,
	sizePx: number,
	minCellPx: number,
	pans: boolean,
	out: AxisGrid = { cells: 0, phase: 0, cellPx: 0 }
): AxisGrid {
	const pxPerUnit = sizePx * Math.abs(p3);
	if (!pans || !(pxPerUnit > 0) || !Number.isFinite(pxPerUnit) || !Number.isFinite(p1)) {
		out.cellPx = minCellPx;
		out.cells = sizePx / minCellPx;
		out.phase = 0;
		return out;
	}
	let step = Math.pow(2, Math.ceil(Math.log2(minCellPx / pxPerUnit)));
	// log2 of a power of two may land a hair off: the smallest step that is enough.
	while (step * pxPerUnit < minCellPx) step *= 2;
	while ((step / 2) * pxPerUnit >= minCellPx) step /= 2;
	const q = (Math.sign(p3) * p1) / step;
	out.cellPx = step * pxPerUnit;
	out.cells = 1 / (Math.abs(p3) * step);
	out.phase = q - Math.floor(q);
	return out;
}

/** Bytes the shared grid may take at most (and at most the device's storage binding). */
export const GRID_BUDGET = 64 * 1024 * 1024;

/**
 * A plot's grid: cells of `cellPx` device pixels, one more row and column
 * for the pan's shift, and `k` + 1 u32 a cell. A cell grows (a coarser
 * grid) until the grid fits `budget` bytes: a maximized 4K plot at one
 * device pixel a cell would not. Written into `out` (a culling passes its
 * own: a pan sizes the grid every frame).
 */
export function gridFor(
	width: number,
	height: number,
	cellPx: number,
	k: number,
	budget: number,
	out = { cellPx: 0, gridW: 0, gridH: 0 }
): { cellPx: number; gridW: number; gridH: number } {
	let cell = cellPx;
	if (gridBytes(width, height, cell, k) > budget) {
		// The area that fits, then up a hair until the rounded grid does too.
		cell = Math.max(cell, Math.sqrt((width * height * (k + 1) * 4) / budget));
		while (gridBytes(width, height, cell, k) > budget) cell *= 1.01;
	}
	out.cellPx = cell;
	out.gridW = Math.max(1, Math.ceil(width / cell) + 1);
	out.gridH = Math.max(1, Math.ceil(height / cell) + 1);
	return out;
}

function gridBytes(width: number, height: number, cell: number, k: number): number {
	return (Math.ceil(width / cell) + 1) * (Math.ceil(height / cell) + 1) * (k + 1) * 4;
}

function sameWords(a: Uint32Array, b: Uint32Array): boolean {
	for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
	return true;
}
