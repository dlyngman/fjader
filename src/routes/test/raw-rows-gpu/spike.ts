/**
 * A spike: raw rows kept on the GPU. The columns are uploaded (here:
 * generated) once; a brush is a compute pass that writes one bit per row; a
 * pan or zoom moves a uniform. Nothing per row runs in JavaScript and nothing
 * is uploaded per frame. It answers one question with numbers: at 1M and 10M
 * rows, what does a frame cost in each of four ways of drawing them?
 *
 * - `full`: every row an instanced, blended quad, as `Dots` draws today. The
 *   vertex shader reads the row's mask bit and dims an unselected row.
 * - `density`: a compute pass counts rows per grid cell (all, and selected);
 *   one fullscreen triangle shades the grid.
 * - `rep`: a compute pass keeps one row per grid cell, the one with the
 *   highest index (an atomic max, so the same row wins on every frame: no
 *   reordering between frames, no compaction); one dot is drawn per cell.
 * - `cull`: every row's own dot, but only the rows that can show. A compute
 *   pass keeps each cell's `k` highest rows (the last `k` drawn there; the
 *   selected and the unselected apart), a second marks them in a bit a row,
 *   a prefix sum over those bits writes their indices in ascending order, and
 *   the draw is `full`'s, of those rows only (indirect). So what is drawn is
 *   exact rows in exact order; what is left out is rows under `k` others in
 *   their own cell. (A mode that drew a cell's rows as ONE pre-blended dot was
 *   tried first and dropped: where categories mix its colours were wrong, and
 *   two binnings of one state differed.)
 *
 * Its own device and its own frame loop, on purpose: it measures the
 * technique, not the library. Default WebGPU limits only.
 */

export type Mode = 'full' | 'density' | 'rep' | 'cull';

export interface SpikeOptions {
	rows: number;
	mode: Mode;
	/** Grid cell edge in device pixels (density and rep). */
	cell: number;
	/** Dot radius in device pixels. */
	radius: number;
	alpha: number;
	msaa: 1 | 4;
	/** A row's colour: one for all, by its category (12), or by a value (a ramp). */
	color: 'one' | 'cat' | 'value';
	/** Unselected rows dimmed (grey, a third of the opacity) or not drawn. */
	select: 'dim' | 'filter';
	/** Six clusters of different widths, or uniform over the square. */
	data: 'clustered' | 'uniform';
	/** cull: the rows kept a cell, highest first. */
	k: number;
}

/** What a frame of the session does. */
export interface FrameState {
	/** Data to [0, 1]: `(x - x0) * xs`, the same for y. */
	view: [number, number, number, number];
	/** 1D brush on the brush column, or null. */
	brush: [number, number] | null;
	/** 2D brush in data units (x0, x1, y0, y1), or null. */
	rect: [number, number, number, number] | null;
	/** Categories kept, as a bit set, or null for all. */
	categories: number | null;
}

const WORKGROUP = 256;
const CATEGORIES = 12;
const PASSES = ['mask', 'bin', 'render'] as const;
export type PassName = (typeof PASSES)[number];

const UNIFORMS = /* wgsl */ `
struct U {
	view: vec4f,
	rect: vec4f,
	brush: vec2f,
	res: vec2f,
	n: u32,
	catMask: u32,
	flags: u32,
	gridW: u32,
	gridH: u32,
	cell: u32,
	radius: f32,
	alpha: f32,
	colorMode: u32,
	filterOn: u32,
	uniformData: u32,
	_pad: u32,
}
@group(0) @binding(0) var<uniform> u: U;

fn toUnit(x: f32, y: f32) -> vec2f {
	return vec2f((x - u.view.x) * u.view.y, (y - u.view.z) * u.view.w);
}
`;

const GENERATE = /* wgsl */ `
${UNIFORMS}
@group(0) @binding(1) var<storage, read_write> xs: array<f32>;
@group(0) @binding(2) var<storage, read_write> ys: array<f32>;
@group(0) @binding(3) var<storage, read_write> cs: array<f32>;
@group(0) @binding(4) var<storage, read_write> cats: array<u32>;

fn pcg(v: u32) -> u32 {
	let s = v * 747796405u + 2891336453u;
	let w = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u;
	return (w >> 22u) ^ w;
}
fn unit(h: u32) -> f32 {
	return f32(h >> 8u) / 16777216.0;
}

// Six clusters of different widths, so a zoomed-out view overdraws heavily in
// places and is empty in others, as real scatters are.
@compute @workgroup_size(${WORKGROUP})
fn generate(@builtin(global_invocation_id) id: vec3u) {
	let i = id.x;
	if (i >= u.n) { return; }
	let h0 = pcg(i);
	let h1 = pcg(h0);
	let h2 = pcg(h1);
	let h3 = pcg(h2);
	let h4 = pcg(h3);
	let k = h0 % 6u;
	let centre = vec2f(0.18 + 0.13 * f32(k), 0.25 + 0.5 * fract(f32(k) * 0.37));
	let width = 0.02 + 0.035 * f32(k % 3u);
	// Box-Muller.
	let r = sqrt(-2.0 * log(max(unit(h1), 1e-7)));
	let a = 6.2831853 * unit(h2);
	let g = vec2f(r * cos(a), r * sin(a));
	xs[i] = clamp(centre.x + width * g.x, 0.0, 1.0);
	ys[i] = clamp(centre.y + width * (0.6 * g.x + 0.8 * g.y), 0.0, 1.0);
	cs[i] = unit(h3);
	cats[i] = h4 % ${CATEGORIES}u;
	if (u.uniformData != 0u) {
		xs[i] = unit(h1);
		ys[i] = unit(h2);
	}
}
`;

const MASK = /* wgsl */ `
${UNIFORMS}
@group(0) @binding(1) var<storage, read> xs: array<f32>;
@group(0) @binding(2) var<storage, read> ys: array<f32>;
@group(0) @binding(3) var<storage, read> cs: array<f32>;
@group(0) @binding(4) var<storage, read> cats: array<u32>;
@group(0) @binding(5) var<storage, read_write> mask: array<u32>;

// One invocation per 32 rows: it owns its word, so no atomics.
@compute @workgroup_size(${WORKGROUP})
fn writeMask(@builtin(global_invocation_id) id: vec3u) {
	let w = id.x;
	let first = w * 32u;
	if (first >= u.n) { return; }
	var bits = 0u;
	for (var b = 0u; b < 32u; b++) {
		let i = first + b;
		if (i >= u.n) { break; }
		var keep = true;
		if ((u.flags & 1u) != 0u) {
			let c = cs[i];
			keep = keep && c >= u.brush.x && c < u.brush.y;
		}
		if ((u.flags & 2u) != 0u) {
			let x = xs[i];
			let y = ys[i];
			keep = keep && x >= u.rect.x && x < u.rect.y && y >= u.rect.z && y < u.rect.w;
		}
		if ((u.flags & 4u) != 0u) {
			keep = keep && ((u.catMask >> cats[i]) & 1u) != 0u;
		}
		if (keep) { bits |= 1u << b; }
	}
	mask[w] = bits;
}
`;

const BIN = /* wgsl */ `
${UNIFORMS}
@group(0) @binding(1) var<storage, read> xs: array<f32>;
@group(0) @binding(2) var<storage, read> ys: array<f32>;
@group(0) @binding(5) var<storage, read> mask: array<u32>;
@group(0) @binding(6) var<storage, read_write> grid: array<atomic<u32>>;

fn cellOf(i: u32) -> i32 {
	let p = toUnit(xs[i], ys[i]);
	if (p.x < 0.0 || p.x >= 1.0 || p.y < 0.0 || p.y >= 1.0) { return -1; }
	let gx = min(u32(p.x * f32(u.gridW)), u.gridW - 1u);
	let gy = min(u32(p.y * f32(u.gridH)), u.gridH - 1u);
	return i32(gy * u.gridW + gx);
}

// Two counters per cell: every row, and the selected rows.
@compute @workgroup_size(${WORKGROUP})
fn count(@builtin(global_invocation_id) id: vec3u) {
	let i = id.x;
	if (i >= u.n) { return; }
	let at = cellOf(i);
	if (at < 0) { return; }
	atomicAdd(&grid[2u * u32(at)], 1u);
	if (((mask[i >> 5u] >> (i & 31u)) & 1u) != 0u) {
		atomicAdd(&grid[2u * u32(at) + 1u], 1u);
	}
}

// One row per cell: the highest index, the same on every frame.
@compute @workgroup_size(${WORKGROUP})
fn pick(@builtin(global_invocation_id) id: vec3u) {
	let i = id.x;
	if (i >= u.n) { return; }
	let at = cellOf(i);
	if (at < 0) { return; }
	atomicMax(&grid[u32(at)], i + 1u);
}
`;

/** A row's colour and whether it is selected. Needs cs, cats and mask bound. */
const COLOUR = /* wgsl */ `
const PALETTE = array<vec3f, 12>(
	vec3f(0.31, 0.47, 0.65), vec3f(0.95, 0.56, 0.17), vec3f(0.88, 0.34, 0.35),
	vec3f(0.46, 0.72, 0.70), vec3f(0.35, 0.63, 0.31), vec3f(0.93, 0.79, 0.28),
	vec3f(0.69, 0.48, 0.63), vec3f(1.00, 0.62, 0.66), vec3f(0.61, 0.46, 0.38),
	vec3f(0.73, 0.69, 0.67), vec3f(0.20, 0.20, 0.20), vec3f(0.60, 0.80, 0.20)
);

fn colourOf(i: u32) -> vec3f {
	if (u.colorMode == 1u) { return PALETTE[cats[i] % 12u]; }
	if (u.colorMode == 2u) {
		let t = clamp(cs[i], 0.0, 1.0);
		let low = mix(vec3f(0.27, 0.0, 0.33), vec3f(0.13, 0.57, 0.55), min(t * 2.0, 1.0));
		return mix(low, vec3f(0.99, 0.91, 0.14), max(t * 2.0 - 1.0, 0.0));
	}
	return vec3f(0.27, 0.51, 0.71);
}

fn selectedRow(i: u32) -> bool {
	return ((mask[i >> 5u] >> (i & 31u)) & 1u) != 0u;
}
`;

/** A dot's quad and its fragment, from a position in [0, 1], a colour and an opacity. */
const DOT_BASE = /* wgsl */ `
struct V {
	@builtin(position) position: vec4f,
	@location(0) corner: vec2f,
	@location(1) colour: vec3f,
	@location(2) @interpolate(flat) alpha: f32,
}

const CORNERS = array<vec2f, 6>(
	vec2f(-1, -1), vec2f(1, -1), vec2f(-1, 1), vec2f(-1, 1), vec2f(1, -1), vec2f(1, 1)
);

fn dotQuad(p: vec2f, vertex: u32, colour: vec3f, alpha: f32) -> V {
	var out: V;
	let corner = CORNERS[vertex];
	let clip = vec2f(p.x * 2.0 - 1.0, p.y * 2.0 - 1.0);
	out.position = vec4f(clip + corner * u.radius * 2.0 / u.res, 0.0, 1.0);
	out.corner = corner;
	out.colour = colour;
	out.alpha = alpha;
	return out;
}

fn hidden() -> V {
	var out: V;
	out.position = vec4f(2.0, 2.0, 0.0, 1.0);
	return out;
}

@fragment
fn fs(in: V) -> @location(0) vec4f {
	let d = length(in.corner);
	if (d > 1.0) { discard; }
	return vec4f(in.colour, in.alpha * (1.0 - smoothstep(0.8, 1.0, d)));
}
`;

/** A row's dot. Needs xs, ys, cs, cats and mask bound. */
const DOT_ROW = /* wgsl */ `
fn dotAt(row: u32, vertex: u32) -> V {
	let selected = selectedRow(row);
	if (!selected && u.filterOn != 0u) { return hidden(); }
	let p = toUnit(xs[row], ys[row]);
	if (selected) { return dotQuad(p, vertex, colourOf(row), u.alpha); }
	return dotQuad(p, vertex, vec3f(0.6), u.alpha * 0.35);
}
`;

const ROW_COLUMNS = /* wgsl */ `
@group(0) @binding(1) var<storage, read> xs: array<f32>;
@group(0) @binding(2) var<storage, read> ys: array<f32>;
@group(0) @binding(3) var<storage, read> cs: array<f32>;
@group(0) @binding(4) var<storage, read> cats: array<u32>;
@group(0) @binding(5) var<storage, read> mask: array<u32>;
`;

const DRAW_FULL = /* wgsl */ `
${UNIFORMS}
${ROW_COLUMNS}
${COLOUR}
${DOT_BASE}
${DOT_ROW}
@vertex
fn vs(@builtin(vertex_index) vertex: u32, @builtin(instance_index) instance: u32) -> V {
	return dotAt(instance, vertex);
}
`;

const DRAW_REP = /* wgsl */ `
${UNIFORMS}
${ROW_COLUMNS}
@group(0) @binding(6) var<storage, read> grid: array<u32>;
${COLOUR}
${DOT_BASE}
${DOT_ROW}
@vertex
fn vs(@builtin(vertex_index) vertex: u32, @builtin(instance_index) instance: u32) -> V {
	let picked = grid[instance];
	if (picked == 0u) { return hidden(); }
	return dotAt(picked - 1u, vertex);
}
`;

/**
 * cull, for `k` rows a cell. Five entry points, dispatched in this order in
 * one pass: keep each cell's k highest rows, mark them in a bit a row, count
 * a workgroup's bits, scan the workgroups' counts, write the rows.
 */
function cullShader(k: number): string {
	return /* wgsl */ `
${UNIFORMS}
${ROW_COLUMNS}
@group(0) @binding(6) var<storage, read_write> grid: array<atomic<u32>>;
@group(0) @binding(9) var<storage, read_write> keep: array<atomic<u32>>;
@group(0) @binding(10) var<storage, read_write> blockSums: array<u32>;
@group(0) @binding(11) var<storage, read_write> kept: array<u32>;
@group(0) @binding(12) var<storage, read_write> args: array<u32>;
${COLOUR}

const K = ${k}u;
const SCAN = 256u;

fn words() -> u32 { return (u.n + 31u) / 32u; }

// A row into its cell's k highest, a cascade of atomic maxima: what a slot
// gives up moves to the next, what the last gives up is gone. Slots only
// grow, so a row not above the last never enters: with the rows taken in
// REVERSE, a cell's highest arrive (about) first and the rest skip it.
// Rows whose dot reaches into the canvas from outside are kept in the
// border's cells.
@compute @workgroup_size(${WORKGROUP})
fn keepTop(@builtin(global_invocation_id) id: vec3u) {
	if (id.x >= u.n) { return; }
	let i = u.n - 1u - id.x;
	let selected = selectedRow(i);
	if (!selected && u.filterOn != 0u) { return; }
	let p = toUnit(xs[i], ys[i]);
	let margin = vec2f(u.radius) / u.res;
	if (p.x < -margin.x || p.y < -margin.y || p.x >= 1.0 + margin.x || p.y >= 1.0 + margin.y) {
		return;
	}
	let size = vec2f(f32(u.gridW), f32(u.gridH));
	let g = vec2u(clamp(p * size, vec2f(0.0), size - 1.0));
	let half = select(1u, 0u, selected);
	let base = (half * u.gridW * u.gridH + g.y * u.gridW + g.x) * K;
	var v = i + 1u;
	if (v > atomicLoad(&grid[base + K - 1u])) {
		for (var j = 0u; j < K; j++) {
			v = min(atomicMax(&grid[base + j], v), v);
			if (v == 0u) { break; }
		}
	}
}

// A cell's kept rows into the bit a row, and the cell cleared.
@compute @workgroup_size(${WORKGROUP})
fn markKept(@builtin(global_invocation_id) id: vec3u) {
	if (id.x >= 2u * u.gridW * u.gridH) { return; }
	let base = id.x * K;
	for (var j = 0u; j < K; j++) {
		let v = atomicLoad(&grid[base + j]);
		if (v == 0u) { break; }
		atomicStore(&grid[base + j], 0u);
		let row = v - 1u;
		atomicOr(&keep[row >> 5u], 1u << (row & 31u));
	}
}

var<workgroup> scratch: array<u32, SCAN>;

// The exclusive prefix sum of a workgroup's values. Called by every
// invocation of the workgroup: it holds barriers.
fn scanWorkgroup(lane: u32, value: u32) -> u32 {
	scratch[lane] = value;
	workgroupBarrier();
	for (var off = 1u; off < SCAN; off = off << 1u) {
		var before = 0u;
		if (lane >= off) { before = scratch[lane - off]; }
		workgroupBarrier();
		scratch[lane] = scratch[lane] + before;
		workgroupBarrier();
	}
	return scratch[lane] - value;
}

// How many rows each workgroup's words keep.
@compute @workgroup_size(SCAN)
fn countWords(
	@builtin(global_invocation_id) id: vec3u,
	@builtin(local_invocation_id) local: vec3u,
	@builtin(workgroup_id) group: vec3u
) {
	var bits = 0u;
	if (id.x < words()) { bits = countOneBits(atomicLoad(&keep[id.x])); }
	let before = scanWorkgroup(local.x, bits);
	if (local.x == SCAN - 1u) { blockSums[group.x] = before + bits; }
}

// The workgroups' counts into their offsets, by one workgroup; and the draw's
// instance count.
@compute @workgroup_size(SCAN)
fn scanBlocks(@builtin(local_invocation_id) local: vec3u) {
	let blocks = (words() + SCAN - 1u) / SCAN;
	let per = (blocks + SCAN - 1u) / SCAN;
	let first = local.x * per;
	let last = min(first + per, blocks);
	var sum = 0u;
	for (var b = first; b < last; b++) { sum += blockSums[b]; }
	let before = scanWorkgroup(local.x, sum);
	var run = before;
	for (var b = first; b < last; b++) {
		let here = blockSums[b];
		blockSums[b] = run;
		run += here;
	}
	if (local.x == SCAN - 1u) {
		args[0] = 6u;
		args[1] = before + sum;
		args[2] = 0u;
		args[3] = 0u;
	}
}

// Each kept row's index, in ascending order; the bits cleared for the next.
@compute @workgroup_size(SCAN)
fn writeRows(
	@builtin(global_invocation_id) id: vec3u,
	@builtin(local_invocation_id) local: vec3u,
	@builtin(workgroup_id) group: vec3u
) {
	var bits = 0u;
	if (id.x < words()) { bits = atomicLoad(&keep[id.x]); }
	let before = scanWorkgroup(local.x, countOneBits(bits));
	if (bits == 0u) { return; }
	var at = blockSums[group.x] + before;
	var rest = bits;
	loop {
		if (rest == 0u) { break; }
		if (at < arrayLength(&kept)) { kept[at] = id.x * 32u + firstTrailingBit(rest); }
		at++;
		rest = rest & (rest - 1u);
	}
	atomicStore(&keep[id.x], 0u);
}
`;
}

/** cull's draw: full's, of the kept rows. */
const DRAW_CULL = /* wgsl */ `
${UNIFORMS}
${ROW_COLUMNS}
@group(0) @binding(11) var<storage, read> kept: array<u32>;
${COLOUR}
${DOT_BASE}
${DOT_ROW}
@vertex
fn vs(@builtin(vertex_index) vertex: u32, @builtin(instance_index) instance: u32) -> V {
	return dotAt(kept[instance], vertex);
}
`;

const DRAW_DENSITY = /* wgsl */ `
${UNIFORMS}
@group(0) @binding(6) var<storage, read> grid: array<u32>;

@vertex
fn vs(@builtin(vertex_index) vertex: u32) -> @builtin(position) vec4f {
	let p = vec2f(f32((vertex << 1u) & 2u), f32(vertex & 2u));
	return vec4f(p * 2.0 - 1.0, 0.0, 1.0);
}

@fragment
fn fs(@builtin(position) at: vec4f) -> @location(0) vec4f {
	let gx = min(u32(at.x) / u.cell, u.gridW - 1u);
	// The grid's y grows upward, the framebuffer's downward.
	let gy = u.gridH - 1u - min(u32(at.y) / u.cell, u.gridH - 1u);
	let cell = 2u * (gy * u.gridW + gx);
	let total = grid[cell];
	if (total == 0u) { discard; }
	let share = f32(grid[cell + 1u]) / f32(total);
	// What blending n dots of this alpha would have left.
	let coverage = 1.0 - pow(1.0 - u.alpha, f32(total));
	let colour = mix(vec3f(0.6), vec3f(0.27, 0.51, 0.71), share);
	return vec4f(colour, coverage * mix(0.35, 1.0, share));
}
`;

/** The shaders, by name: for validating them outside a browser. */
export const SHADERS = {
	GENERATE,
	MASK,
	BIN,
	DRAW_FULL,
	DRAW_REP,
	DRAW_DENSITY,
	CULL: cullShader(3),
	DRAW_CULL
};

export interface PhaseSummary {
	phase: string;
	frames: number;
	dtP50: number;
	dtP95: number;
	dtMax: number;
	droppedPct: number;
	encodeP50: number;
	encodeP95: number;
	/** GPU time per pass and their sum, ms; null without timestamp queries. */
	gpu: Record<PassName | 'total', { p50: number; p95: number; max: number }> | null;
}

const MAX_FRAMES = 20_000;
const RING = 8;

function quantile(sorted: Float64Array, q: number): number {
	if (sorted.length === 0) return NaN;
	return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))];
}

export class Spike {
	readonly device: GPUDevice;
	readonly options: SpikeOptions;
	readonly timed: boolean;
	readonly gridW: number;
	readonly gridH: number;
	/** Bytes held on the GPU, by what holds them. */
	readonly bytes: Record<string, number>;

	readonly #context: GPUCanvasContext;
	readonly #canvas: HTMLCanvasElement;
	readonly #format: GPUTextureFormat;
	readonly #uniformData = new ArrayBuffer(96);
	readonly #f32 = new Float32Array(this.#uniformData);
	readonly #u32 = new Uint32Array(this.#uniformData);
	readonly #uniforms: GPUBuffer;
	readonly #grid: GPUBuffer | null;
	readonly #maskPipeline: GPUComputePipeline;
	readonly #maskGroup: GPUBindGroup;
	readonly #binPipeline: GPUComputePipeline | null = null;
	readonly #binGroup: GPUBindGroup | null = null;
	readonly #drawPipeline: GPURenderPipeline;
	readonly #drawGroup: GPUBindGroup;
	// cull: the kept rows, the draw's arguments, and its dispatches, in
	// order, with how many workgroups each.
	readonly #records: GPUBuffer | null = null;
	readonly #args: GPUBuffer | null = null;
	readonly #cullSteps: { pipeline: GPUComputePipeline; group: GPUBindGroup; workgroups: number }[] =
		[];
	// A frame drawn off screen and read back (snapshot), made when first asked for.
	#offscreen: GPUTexture | null = null;
	#readback: GPUBuffer | null = null;
	readonly #msaa: GPUTextureView | null;
	readonly #colorAttachment: GPURenderPassColorAttachment;
	readonly #renderPass: GPURenderPassDescriptor;
	readonly #maskPass: GPUComputePassDescriptor = { label: 'mask' };
	readonly #binPass: GPUComputePassDescriptor = { label: 'bin' };
	readonly #submit: GPUCommandBuffer[] = [];

	readonly #querySet: GPUQuerySet | null = null;
	readonly #resolve: GPUBuffer | null = null;
	readonly #ring: { buffer: GPUBuffer; busy: boolean }[] = [];

	// Per frame, preallocated.
	readonly #ts = new Float64Array(MAX_FRAMES);
	readonly #encode = new Float64Array(MAX_FRAMES);
	readonly #phase = new Uint8Array(MAX_FRAMES);
	readonly #gpu = PASSES.map(() => new Float64Array(MAX_FRAMES).fill(NaN));
	readonly #phases: string[] = [];
	#frames = 0;

	#lastMaskKey = '';
	#lastBinKey = '';

	static async create(canvas: HTMLCanvasElement, options: SpikeOptions): Promise<Spike> {
		const adapter = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' });
		if (!adapter) throw new Error('No WebGPU adapter.');
		const timed = adapter.features.has('timestamp-query');
		const device = await adapter.requestDevice({
			requiredFeatures: timed ? ['timestamp-query'] : []
		});
		const spike = new Spike(device, canvas, options, timed);
		await spike.#generate();
		return spike;
	}

	readonly #columns: { x: GPUBuffer; y: GPUBuffer; c: GPUBuffer; cat: GPUBuffer; mask: GPUBuffer };

	private constructor(
		device: GPUDevice,
		canvas: HTMLCanvasElement,
		options: SpikeOptions,
		timed: boolean
	) {
		this.device = device;
		this.options = options;
		this.timed = timed;
		this.#canvas = canvas;
		const { rows, mode, cell, msaa } = options;
		// A pass over rows is one workgroup of 256 a 256 rows, in one dimension.
		if (rows > 65535 * WORKGROUP) {
			throw new Error(
				`At most ${65535 * WORKGROUP} rows: a dispatch has 65 535 workgroups a dimension.`
			);
		}

		const format = navigator.gpu.getPreferredCanvasFormat();
		this.#format = format;
		this.#context = canvas.getContext('webgpu')!;
		this.#context.configure({ device, format, alphaMode: 'opaque' });

		const column = (label: string) =>
			device.createBuffer({ label, size: rows * 4, usage: GPUBufferUsage.STORAGE });
		const words = Math.ceil(rows / 32);
		this.#columns = {
			x: column('x'),
			y: column('y'),
			c: column('c'),
			cat: column('cat'),
			mask: device.createBuffer({ label: 'mask', size: words * 4, usage: GPUBufferUsage.STORAGE })
		};
		this.#uniforms = device.createBuffer({
			size: this.#uniformData.byteLength,
			usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
		});

		this.gridW = Math.ceil(canvas.width / cell);
		this.gridH = Math.ceil(canvas.height / cell);
		const cells = this.gridW * this.gridH;
		const gridBytes =
			mode === 'density'
				? cells * 8
				: mode === 'rep'
					? cells * 4
					: mode === 'cull'
						? cells * 2 * options.k * 4
						: 0;
		const recordBytes = mode === 'cull' ? Math.min(rows, cells * 2 * options.k) * 4 : 0;
		const limit = device.limits.maxStorageBufferBindingSize;
		if (gridBytes > limit || recordBytes > limit) {
			throw new Error(
				`The grid (${(gridBytes / 1e6).toFixed(0)} MB) is past this device's storage binding ` +
					`limit (${(limit / 1e6).toFixed(0)} MB): use a larger ?cell.`
			);
		}
		this.#grid = gridBytes
			? device.createBuffer({
					label: 'grid',
					size: gridBytes,
					// COPY_DST for the frame's clearBuffer.
					usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
				})
			: null;

		const samples = msaa === 4 && mode !== 'density' ? 4 : 1;
		const msaaTexture =
			samples === 4
				? device.createTexture({
						size: [canvas.width, canvas.height],
						format,
						sampleCount: 4,
						usage: GPUTextureUsage.RENDER_ATTACHMENT
					})
				: null;
		this.#msaa = msaaTexture?.createView() ?? null;
		this.bytes = {
			columns: rows * 16,
			mask: words * 4,
			grid: gridBytes,
			msaa: msaaTexture ? canvas.width * canvas.height * 4 * 4 : 0,
			records: recordBytes
		};

		const { x, y, c, cat, mask } = this.#columns;
		const entry = (binding: number, buffer: GPUBuffer): GPUBindGroupEntry => ({
			binding,
			resource: { buffer }
		});
		const uniformEntry = entry(0, this.#uniforms);

		this.#maskPipeline = device.createComputePipeline({
			layout: 'auto',
			compute: { module: device.createShaderModule({ code: MASK }), entryPoint: 'writeMask' }
		});
		this.#maskGroup = device.createBindGroup({
			layout: this.#maskPipeline.getBindGroupLayout(0),
			entries: [uniformEntry, entry(1, x), entry(2, y), entry(3, c), entry(4, cat), entry(5, mask)]
		});

		const rowEntries = [uniformEntry, entry(1, x), entry(2, y), entry(3, c), entry(4, cat)];
		if (mode === 'density' || mode === 'rep') {
			const density = mode === 'density';
			this.#binPipeline = device.createComputePipeline({
				layout: 'auto',
				compute: {
					module: device.createShaderModule({ code: BIN }),
					entryPoint: density ? 'count' : 'pick'
				}
			});
			// `pick` reads no mask: an auto layout has only what the entry point uses.
			const entries = [uniformEntry, entry(1, x), entry(2, y), entry(6, this.#grid!)];
			if (density) entries.push(entry(5, mask));
			this.#binGroup = device.createBindGroup({
				layout: this.#binPipeline.getBindGroupLayout(0),
				entries
			});
		}

		if (mode === 'cull') {
			this.#records = device.createBuffer({
				label: 'kept rows',
				size: Math.max(4, recordBytes),
				usage: GPUBufferUsage.STORAGE
			});
			this.#args = device.createBuffer({
				label: 'args',
				size: 16,
				usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT
			});
			const keep = device.createBuffer({
				label: 'kept bits',
				size: words * 4,
				usage: GPUBufferUsage.STORAGE
			});
			const blocks = Math.ceil(words / 256);
			const blockSums = device.createBuffer({
				label: 'block sums',
				size: Math.max(4, blocks * 4),
				usage: GPUBufferUsage.STORAGE
			});
			const module = device.createShaderModule({ code: cullShader(options.k) });
			const step = (entryPoint: string, entries: GPUBindGroupEntry[], workgroups: number) => {
				const pipeline = device.createComputePipeline({
					layout: 'auto',
					compute: { module, entryPoint }
				});
				this.#cullSteps.push({
					pipeline,
					group: device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries }),
					workgroups
				});
			};
			step(
				'keepTop',
				[uniformEntry, entry(1, x), entry(2, y), entry(5, mask), entry(6, this.#grid!)],
				Math.ceil(rows / WORKGROUP)
			);
			step(
				'markKept',
				[uniformEntry, entry(6, this.#grid!), entry(9, keep)],
				Math.ceil((2 * cells) / WORKGROUP)
			);
			step('countWords', [uniformEntry, entry(9, keep), entry(10, blockSums)], blocks);
			step('scanBlocks', [uniformEntry, entry(10, blockSums), entry(12, this.#args)], 1);
			step(
				'writeRows',
				[uniformEntry, entry(9, keep), entry(10, blockSums), entry(11, this.#records)],
				blocks
			);
			this.bytes.keep = words * 4;
		}

		const renderPipeline = (module: GPUShaderModule, entryPoint: string) =>
			device.createRenderPipeline({
				layout: 'auto',
				vertex: { module, entryPoint },
				fragment: {
					module,
					entryPoint: 'fs',
					targets: [
						{
							format,
							blend: {
								color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha' },
								alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' }
							}
						}
					]
				},
				primitive: { topology: 'triangle-list' },
				multisample: { count: samples }
			});
		if (mode === 'cull') {
			this.#drawPipeline = renderPipeline(device.createShaderModule({ code: DRAW_CULL }), 'vs');
			this.#drawGroup = device.createBindGroup({
				layout: this.#drawPipeline.getBindGroupLayout(0),
				entries: [...rowEntries, entry(5, mask), entry(11, this.#records!)]
			});
		} else {
			const code = mode === 'full' ? DRAW_FULL : mode === 'rep' ? DRAW_REP : DRAW_DENSITY;
			this.#drawPipeline = renderPipeline(device.createShaderModule({ code }), 'vs');
			const drawEntries =
				mode === 'density'
					? [uniformEntry, entry(6, this.#grid!)]
					: [...rowEntries, entry(5, mask)];
			if (mode === 'rep') drawEntries.push(entry(6, this.#grid!));
			this.#drawGroup = device.createBindGroup({
				layout: this.#drawPipeline.getBindGroupLayout(0),
				entries: drawEntries
			});
		}

		// The canvas's view is the one object a frame must make: set per frame.
		this.#colorAttachment = {
			view: null as unknown as GPUTextureView,
			clearValue: { r: 1, g: 1, b: 1, a: 1 },
			loadOp: 'clear',
			storeOp: this.#msaa ? 'discard' : 'store'
		};
		this.#renderPass = { label: 'render', colorAttachments: [this.#colorAttachment] };

		if (timed) {
			this.#querySet = device.createQuerySet({ type: 'timestamp', count: PASSES.length * 2 });
			this.#resolve = device.createBuffer({
				size: PASSES.length * 16,
				usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC
			});
			for (let i = 0; i < RING; i++) {
				this.#ring.push({
					buffer: device.createBuffer({
						size: PASSES.length * 16,
						usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
					}),
					busy: false
				});
			}
			PASSES.forEach((name, k) => {
				const writes = {
					querySet: this.#querySet!,
					beginningOfPassWriteIndex: k * 2,
					endOfPassWriteIndex: k * 2 + 1
				};
				if (name === 'mask') this.#maskPass.timestampWrites = writes;
				else if (name === 'bin') this.#binPass.timestampWrites = writes;
				else this.#renderPass.timestampWrites = writes;
			});
		}
	}

	/** Fill the columns, on the GPU, and wait for it. */
	async #generate(): Promise<void> {
		const { device } = this;
		const { x, y, c, cat } = this.#columns;
		const pipeline = device.createComputePipeline({
			layout: 'auto',
			compute: { module: device.createShaderModule({ code: GENERATE }), entryPoint: 'generate' }
		});
		this.#writeUniforms({ view: [0, 1, 0, 1], brush: null, rect: null, categories: null });
		const group = device.createBindGroup({
			layout: pipeline.getBindGroupLayout(0),
			entries: [
				{ binding: 0, resource: { buffer: this.#uniforms } },
				{ binding: 1, resource: { buffer: x } },
				{ binding: 2, resource: { buffer: y } },
				{ binding: 3, resource: { buffer: c } },
				{ binding: 4, resource: { buffer: cat } }
			]
		});
		const encoder = device.createCommandEncoder();
		const pass = encoder.beginComputePass();
		pass.setPipeline(pipeline);
		pass.setBindGroup(0, group);
		pass.dispatchWorkgroups(Math.ceil(this.options.rows / WORKGROUP));
		pass.end();
		device.queue.submit([encoder.finish()]);
		await device.queue.onSubmittedWorkDone();
	}

	#writeUniforms(state: FrameState): void {
		const f = this.#f32;
		const u = this.#u32;
		f.set(state.view, 0);
		if (state.rect) f.set(state.rect, 4);
		if (state.brush) f.set(state.brush, 8);
		f[10] = this.#canvas.width;
		f[11] = this.#canvas.height;
		u[12] = this.options.rows;
		u[13] = state.categories ?? 0;
		u[14] = (state.brush ? 1 : 0) | (state.rect ? 2 : 0) | (state.categories !== null ? 4 : 0);
		u[15] = this.gridW;
		u[16] = this.gridH;
		u[17] = this.options.cell;
		f[18] = this.options.radius;
		f[19] = this.options.alpha;
		u[20] = ['one', 'cat', 'value'].indexOf(this.options.color);
		u[21] = this.options.select === 'filter' ? 1 : 0;
		u[22] = this.options.data === 'uniform' ? 1 : 0;
		u[23] = 0;
		this.device.queue.writeBuffer(this.#uniforms, 0, this.#uniformData);
	}

	/**
	 * One frame: the mask when the selection changed, the grid when the view
	 * or (for density) the selection changed, then the draw. `ts` is the
	 * frame's rAF timestamp.
	 */
	frame(ts: number, phase: string, state: FrameState): void {
		const t0 = performance.now();
		const { device } = this;
		this.#writeUniforms(state);
		const encoder = device.createCommandEncoder();
		const view = this.#context.getCurrentTexture().createView();
		const { maskRan, binRan } = this.#encodeFrame(encoder, state, view, false);

		const i = this.#frames < MAX_FRAMES ? this.#frames++ : -1;
		let slot = -1;
		if (this.#querySet && i >= 0) {
			slot = this.#ring.findIndex((r) => !r.busy);
			if (slot >= 0) {
				encoder.resolveQuerySet(this.#querySet, 0, PASSES.length * 2, this.#resolve!, 0);
				encoder.copyBufferToBuffer(
					this.#resolve!,
					0,
					this.#ring[slot].buffer,
					0,
					PASSES.length * 16
				);
			}
		}
		this.#submit[0] = encoder.finish();
		device.queue.submit(this.#submit);

		if (i >= 0) {
			let p = this.#phases.indexOf(phase);
			if (p < 0) p = this.#phases.push(phase) - 1;
			this.#ts[i] = ts;
			this.#phase[i] = p;
			this.#encode[i] = performance.now() - t0;
			if (slot >= 0) this.#read(slot, i, maskRan, binRan);
		}
	}

	/**
	 * The mask when the selection changed, the grid when the view or (density,
	 * cull) the selection changed, then the draw into `target`. `force` bins
	 * again whatever changed: two culled frames of one state, to see whether
	 * they are the same.
	 */
	#encodeFrame(
		encoder: GPUCommandEncoder,
		state: FrameState,
		target: GPUTextureView,
		force: boolean
	): { maskRan: boolean; binRan: boolean } {
		const { rows, mode } = this.options;
		const maskKey = `${state.brush}|${state.rect}|${state.categories}`;
		const maskDirty = maskKey !== this.#lastMaskKey;
		this.#lastMaskKey = maskKey;
		const binKey =
			mode === 'density' || mode === 'cull' ? `${state.view}|${maskKey}` : `${state.view}`;
		const binDirty = this.#grid !== null && (force || binKey !== this.#lastBinKey);
		this.#lastBinKey = binKey;

		if (maskDirty) {
			const pass = encoder.beginComputePass(this.#maskPass);
			pass.setPipeline(this.#maskPipeline);
			pass.setBindGroup(0, this.#maskGroup);
			pass.dispatchWorkgroups(Math.ceil(Math.ceil(rows / 32) / WORKGROUP));
			pass.end();
		}
		if (binDirty && mode === 'cull') {
			// The cells and the bits were cleared as they were read last time.
			const pass = encoder.beginComputePass(this.#binPass);
			for (const step of this.#cullSteps) {
				pass.setPipeline(step.pipeline);
				pass.setBindGroup(0, step.group);
				pass.dispatchWorkgroups(step.workgroups);
			}
			pass.end();
		} else if (binDirty) {
			encoder.clearBuffer(this.#grid!);
			const pass = encoder.beginComputePass(this.#binPass);
			pass.setPipeline(this.#binPipeline!);
			pass.setBindGroup(0, this.#binGroup!);
			pass.dispatchWorkgroups(Math.ceil(rows / WORKGROUP));
			pass.end();
		}

		if (this.#msaa) {
			this.#colorAttachment.view = this.#msaa;
			this.#colorAttachment.resolveTarget = target;
		} else {
			this.#colorAttachment.view = target;
		}
		const pass = encoder.beginRenderPass(this.#renderPass);
		if (mode === 'cull') {
			pass.setPipeline(this.#drawPipeline);
			pass.setBindGroup(0, this.#drawGroup);
			pass.drawIndirect(this.#args!, 0);
		} else {
			pass.setPipeline(this.#drawPipeline);
			pass.setBindGroup(0, this.#drawGroup);
			if (mode === 'full') pass.draw(6, rows);
			else if (mode === 'rep') pass.draw(6, this.gridW * this.gridH);
			else pass.draw(3);
		}
		pass.end();
		return { maskRan: maskDirty, binRan: binDirty };
	}

	/**
	 * One frame of `state` drawn off screen and read back: the canvas's bytes,
	 * row after row (in the canvas's format, BGRA on most). For comparing two
	 * ways of drawing, pixel for pixel. Not recorded as a frame.
	 */
	async snapshot(state: FrameState, force = false): Promise<Uint8Array> {
		const { device } = this;
		const w = this.#canvas.width;
		const h = this.#canvas.height;
		const bytesPerRow = Math.ceil((w * 4) / 256) * 256;
		this.#offscreen ??= device.createTexture({
			label: 'snapshot',
			size: [w, h],
			format: this.#format,
			usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC
		});
		this.#readback ??= device.createBuffer({
			label: 'snapshot readback',
			size: bytesPerRow * h,
			usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
		});
		this.#writeUniforms(state);
		const encoder = device.createCommandEncoder();
		this.#encodeFrame(encoder, state, this.#offscreen.createView(), force);
		encoder.copyTextureToBuffer(
			{ texture: this.#offscreen },
			{ buffer: this.#readback, bytesPerRow },
			[w, h]
		);
		device.queue.submit([encoder.finish()]);
		await this.#readback.mapAsync(GPUMapMode.READ);
		const mapped = new Uint8Array(this.#readback.getMappedRange());
		const out = new Uint8Array(w * h * 4);
		for (let row = 0; row < h; row++) {
			out.set(mapped.subarray(row * bytesPerRow, row * bytesPerRow + w * 4), row * w * 4);
		}
		this.#readback.unmap();
		return out;
	}

	/** The canvas's format, to read a snapshot's bytes in the right order. */
	get format(): GPUTextureFormat {
		return this.#format;
	}

	/** A frame's pass times, once its readback maps. A pass that did not run is 0. */
	#read(slot: number, frame: number, maskRan: boolean, binRan: boolean): void {
		const entry = this.#ring[slot];
		entry.busy = true;
		entry.buffer.mapAsync(GPUMapMode.READ).then(
			() => {
				const t = new BigInt64Array(entry.buffer.getMappedRange());
				const ran = [maskRan, binRan, true];
				for (let k = 0; k < PASSES.length; k++) {
					this.#gpu[k][frame] = ran[k] ? Number(t[k * 2 + 1] - t[k * 2]) / 1e6 : 0;
				}
				entry.buffer.unmap();
				entry.busy = false;
			},
			() => {
				entry.busy = false;
			}
		);
	}

	/** Forget the frames recorded so far: the session starts here. */
	reset(): void {
		this.#frames = 0;
		this.#phases.length = 0;
		for (const times of this.#gpu) times.fill(NaN);
	}

	/**
	 * Per phase. `cadence` is the display's frame interval, measured by the
	 * page before the session: a phase too slow to keep up cannot say what the
	 * display's rate was.
	 */
	summarize(cadence: number): { cadence: number; phases: PhaseSummary[] } {
		const n = this.#frames;
		const of = (p: number) => {
			const dt: number[] = [];
			const encode: number[] = [];
			const gpu: number[][] = PASSES.map(() => []);
			const total: number[] = [];
			for (let i = 1; i < n; i++) {
				if (this.#phase[i] !== p) continue;
				dt.push(this.#ts[i] - this.#ts[i - 1]);
				encode.push(this.#encode[i]);
				if (!Number.isNaN(this.#gpu[0][i])) {
					let sum = 0;
					for (let k = 0; k < PASSES.length; k++) {
						gpu[k].push(this.#gpu[k][i]);
						sum += this.#gpu[k][i];
					}
					total.push(sum);
				}
			}
			return { dt, encode, gpu, total };
		};
		const sorted = (xs: number[]) => Float64Array.from(xs).sort();
		const stat = (xs: number[]) => {
			const s = sorted(xs);
			return { p50: quantile(s, 0.5), p95: quantile(s, 0.95), max: s[s.length - 1] ?? NaN };
		};
		const phases = this.#phases.map((phase, p): PhaseSummary => {
			const { dt, encode, gpu, total } = of(p);
			const dts = sorted(dt);
			let slots = 0;
			let dropped = 0;
			for (const d of dt) {
				const k = Math.max(1, Math.round(d / cadence));
				slots += k;
				dropped += k - 1;
			}
			const encodes = sorted(encode);
			return {
				phase,
				frames: dt.length,
				dtP50: quantile(dts, 0.5),
				dtP95: quantile(dts, 0.95),
				dtMax: dts[dts.length - 1] ?? NaN,
				droppedPct: slots ? (100 * dropped) / slots : 0,
				encodeP50: quantile(encodes, 0.5),
				encodeP95: quantile(encodes, 0.95),
				gpu:
					this.timed && total.length
						? {
								mask: stat(gpu[0]),
								bin: stat(gpu[1]),
								render: stat(gpu[2]),
								total: stat(total)
							}
						: null
			};
		});
		return { cadence, phases };
	}

	toJSON() {
		const n = this.#frames;
		return {
			phases: this.#phases,
			ts: Array.from(this.#ts.subarray(0, n)),
			encode: Array.from(this.#encode.subarray(0, n)),
			phase: Array.from(this.#phase.subarray(0, n)),
			gpu: Object.fromEntries(
				PASSES.map((name, k) => [name, Array.from(this.#gpu[k].subarray(0, n))])
			)
		};
	}

	destroy(): void {
		this.device.destroy();
	}
}
