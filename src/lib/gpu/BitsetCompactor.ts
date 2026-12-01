/**
 * A bit a row in; the set rows' indices out, in ascending order, with the
 * arguments of an indirect draw over them.
 *
 * It knows no geometry. A front end decides which bits are set: a scatter's
 * overdraw culling sets the rows each cell keeps, in the shared scratch
 * (`bits`); a masked scatter's bits are its mask, read where they are (the
 * `source` of `encode`). A mark then draws its kept rows only, in their own
 * order, by `drawIndirect` with `args`.
 *
 * Three dispatches, in the front end's compute pass after its bits are set:
 * count each workgroup's rows (256 words of 32), scan those counts in one
 * workgroup (and write the draw's instance count), write each set row's index
 * at its place. Writing clears the scratch words it read; a source's are left
 * as they are.
 *
 * The scratch bits and the block sums are one set for every mark: a use
 * leaves the bits zero and writes every block sum it reads before reading it,
 * and the uses of a frame are dispatches in order, so the set is shared, grown
 * to the largest table asked for and never one a mark. A source is read in
 * place rather than copied into the scratch: copies are encoded outside the
 * pass, so a second mark's copy would land before the first mark's use. What
 * a mark keeps between frames is its own `CompactTarget`: its kept rows and
 * its arguments. A frame that does not compact draws them again.
 */

/** What the compactor needs of the GPU (`GPUCoordinator` is one). */
export interface CompactorHost {
	readonly device: GPUDevice | null;
	/** Give up a buffer a frame not yet submitted may still read. */
	retire(buffer: GPUBuffer): void;
}

/** Words a workgroup counts and writes, and the size of the one that scans. */
const SCAN = 256;

const PARAMS_BYTES = 16;

export const COMPACT_WGSL = /* wgsl */ `
struct Params {
	rows: u32,
	// Indices the kept list holds: past it they are counted, not written.
	capacity: u32,
	// The draw's vertices an instance (6 for a quad).
	vertices: u32,
	// 1: the bits are the shared scratch, cleared as they are read; 0: a
	// source (a mask), left as it is.
	clear: u32,
};
@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read_write> bits: array<u32>;
@group(0) @binding(2) var<storage, read_write> blockSums: array<u32>;
@group(0) @binding(3) var<storage, read_write> kept: array<u32>;
@group(0) @binding(4) var<storage, read_write> args: array<u32>;

const SCAN = ${SCAN}u;

fn words() -> u32 { return (params.rows + 31u) / 32u; }

var<workgroup> scratch: array<u32, SCAN>;

// The exclusive prefix sum of a workgroup's values. Every invocation of the
// workgroup calls it: it holds barriers.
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

// How many rows each workgroup's words hold.
@compute @workgroup_size(SCAN)
fn countWords(
	@builtin(global_invocation_id) id: vec3u,
	@builtin(local_invocation_id) local: vec3u,
	@builtin(workgroup_id) group: vec3u
) {
	var count = 0u;
	if (id.x < words()) { count = countOneBits(bits[id.x]); }
	let before = scanWorkgroup(local.x, count);
	if (local.x == SCAN - 1u) { blockSums[group.x] = before + count; }
}

// The workgroups' counts into their offsets, by one workgroup, and the
// draw's arguments.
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
		args[0] = params.vertices;
		args[1] = min(before + sum, params.capacity);
		args[2] = 0u;
		args[3] = 0u;
	}
}

// Each set row's index at its place, ascending; the scratch's words cleared.
@compute @workgroup_size(SCAN)
fn writeRows(
	@builtin(global_invocation_id) id: vec3u,
	@builtin(local_invocation_id) local: vec3u,
	@builtin(workgroup_id) group: vec3u
) {
	var word = 0u;
	if (id.x < words()) { word = bits[id.x]; }
	let before = scanWorkgroup(local.x, countOneBits(word));
	if (word == 0u) { return; }
	var at = blockSums[group.x] + before;
	var rest = word;
	loop {
		if (rest == 0u || at >= params.capacity) { break; }
		kept[at] = id.x * 32u + firstTrailingBit(rest);
		at++;
		rest = rest & (rest - 1u);
	}
	if (params.clear != 0u) { bits[id.x] = 0u; }
}
`;

/** Workgroups a pass over `rows` bits takes: one for 256 words. */
const blocksFor = (rows: number): number => Math.max(1, Math.ceil(Math.ceil(rows / 32) / SCAN));

/**
 * One mark's compaction: its kept rows and its draw's arguments, kept between
 * frames. For one row count: a table of another size is another target.
 */
export class CompactTarget {
	readonly rows: number;
	/** The kept rows' indices it holds at most (the draw's instances are capped there). */
	readonly capacity: number;
	/** The draw's vertices an instance: 6 for a quad. */
	readonly vertices: number;
	/** The kept rows' indices, ascending: `u32`, at most `capacity`. */
	kept: GPUBuffer | null;
	/** `drawIndirect`'s arguments: the vertices of an instance, the kept rows as instances. */
	args: GPUBuffer | null;

	/** The compactor's: its parameters, and its bind groups over the bits they name. */
	params: GPUBuffer | null;
	groups: GPUBindGroup[] | null = null;
	/** The scratch's generation the groups were made for, and the bits they read. */
	generation = -1;
	bits: GPUBuffer | null = null;
	/** Whether `params` says to clear the bits read: 1 for the scratch. */
	clear = 1;

	constructor(
		rows: number,
		capacity: number,
		vertices: number,
		kept: GPUBuffer,
		args: GPUBuffer,
		params: GPUBuffer
	) {
		this.rows = rows;
		this.capacity = capacity;
		this.vertices = vertices;
		this.kept = kept;
		this.args = args;
		this.params = params;
	}
}

export class BitsetCompactor {
	#host: CompactorHost;
	#bits: GPUBuffer | null = null;
	#blockSums: GPUBuffer | null = null;
	/** Rows the scratch bits and the block sums hold now. */
	#bitsRows = 0;
	#sumsRows = 0;
	/** Moves when a scratch buffer is replaced: targets' bind groups are made again. */
	#generation = 0;
	#pipelines: GPUComputePipeline[] | null = null;
	#paramsScratch = new Uint32Array(PARAMS_BYTES / 4);

	constructor(host: CompactorHost) {
		this.#host = host;
	}

	/**
	 * The shared bits, for at least `rows` rows: a front end sets a row's bit
	 * in its compute pass, before `encode` there without a source. Zero
	 * whenever no use is under way. Grown, never shrunk; the bits of a grown
	 * set start zero.
	 */
	bits(rows: number): GPUBuffer {
		this.#reserveBits(rows);
		return this.#bits!;
	}

	/**
	 * A mark's target, for a table of `rows` rows keeping at most `capacity`
	 * of them (`rows` when every row may be kept). `vertices` a drawn
	 * instance: 6 for a quad. Pair with `release`.
	 */
	target(rows: number, capacity = rows, vertices = 6): CompactTarget {
		const device = this.#device();
		const held = Math.min(capacity, rows);
		const kept = device.createBuffer({
			label: 'compact kept rows',
			size: Math.max(4, held * 4),
			// COPY_SRC: read back by /test/mask-count.
			usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
		});
		const args = device.createBuffer({
			label: 'compact draw args',
			size: 16,
			usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_SRC
		});
		const params = device.createBuffer({
			label: 'compact params',
			size: PARAMS_BYTES,
			usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
		});
		const target = new CompactTarget(rows, held, vertices, kept, args, params);
		this.#writeParams(target);
		return target;
	}

	/** A target's buffers given up: retired, as a frame already recorded may read them. */
	release(target: CompactTarget): void {
		for (const buffer of [target.kept, target.args, target.params]) {
			if (buffer) this.#host.retire(buffer);
		}
		target.kept = null;
		target.args = null;
		target.params = null;
		target.groups = null;
		target.bits = null;
	}

	/**
	 * The three dispatches, into `pass`. Without `source`, after the front end
	 * has set `target`'s rows in the shared bits (in this pass), which are
	 * cleared. With one (`u32` words, a bit a row, bits past `target.rows`
	 * zero: a `TableMask`'s buffer), its bits are read and left as they are.
	 * A target reads one kind in a frame: switching rewrites its parameters.
	 * Allocates nothing once the target's bind groups are made.
	 */
	encode(
		pass: GPUComputePassEncoder,
		target: CompactTarget,
		source: GPUBuffer | null = null
	): void {
		if (!target.kept) return;
		this.#reserveSums(target.rows);
		if (!source) this.#reserveBits(target.rows);
		const bits = source ?? this.#bits!;
		const clear = source ? 0 : 1;
		if (target.clear !== clear) {
			target.clear = clear;
			this.#writeParams(target);
		}
		const pipelines = this.#ensurePipelines();
		if (target.generation !== this.#generation || target.bits !== bits || !target.groups) {
			target.groups = this.#groupsFor(target, bits, pipelines);
			target.generation = this.#generation;
			target.bits = bits;
		}
		const blocks = blocksFor(target.rows);
		pass.setPipeline(pipelines[0]);
		pass.setBindGroup(0, target.groups[0]);
		pass.dispatchWorkgroups(blocks);
		pass.setPipeline(pipelines[1]);
		pass.setBindGroup(0, target.groups[1]);
		pass.dispatchWorkgroups(1);
		pass.setPipeline(pipelines[2]);
		pass.setBindGroup(0, target.groups[2]);
		pass.dispatchWorkgroups(blocks);
	}

	/** Scratch held, in bytes: for a test page's counts. */
	get scratchBytes(): number {
		return (this.#bits?.size ?? 0) + (this.#blockSums?.size ?? 0);
	}

	destroy(): void {
		if (this.#bits) this.#host.retire(this.#bits);
		if (this.#blockSums) this.#host.retire(this.#blockSums);
		this.#bits = null;
		this.#blockSums = null;
		this.#bitsRows = 0;
		this.#sumsRows = 0;
		this.#pipelines = null;
	}

	#device(): GPUDevice {
		const device = this.#host.device;
		if (!device) throw new Error('fjader: compaction needs a WebGPU device');
		return device;
	}

	#writeParams(target: CompactTarget): void {
		const p = this.#paramsScratch;
		p[0] = target.rows;
		p[1] = target.capacity;
		p[2] = target.vertices;
		p[3] = target.clear;
		this.#device().queue.writeBuffer(target.params!, 0, p);
	}

	#reserveBits(rows: number): void {
		if (rows <= this.#bitsRows && this.#bits) return;
		if (this.#bits) this.#host.retire(this.#bits);
		this.#bits = this.#device().createBuffer({
			label: 'compact bits',
			size: Math.max(4, Math.ceil(rows / 32) * 4),
			// Words copied in and read back by /test/mask-count.
			usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
		});
		this.#bitsRows = rows;
		this.#generation++;
	}

	#reserveSums(rows: number): void {
		if (rows <= this.#sumsRows && this.#blockSums) return;
		if (this.#blockSums) this.#host.retire(this.#blockSums);
		this.#blockSums = this.#device().createBuffer({
			label: 'compact block sums',
			size: blocksFor(rows) * 4,
			usage: GPUBufferUsage.STORAGE
		});
		this.#sumsRows = rows;
		this.#generation++;
	}

	#ensurePipelines(): GPUComputePipeline[] {
		if (this.#pipelines) return this.#pipelines;
		const device = this.#device();
		const module = device.createShaderModule({ label: 'bitset compactor', code: COMPACT_WGSL });
		this.#pipelines = ['countWords', 'scanBlocks', 'writeRows'].map((entryPoint) =>
			device.createComputePipeline({
				label: `compact ${entryPoint}`,
				layout: 'auto',
				compute: { module, entryPoint }
			})
		);
		return this.#pipelines;
	}

	/** Each dispatch's bind group: its pipeline's automatic layout has only what it reads. */
	#groupsFor(
		target: CompactTarget,
		bitsBuffer: GPUBuffer,
		pipelines: GPUComputePipeline[]
	): GPUBindGroup[] {
		const device = this.#device();
		const entry = (binding: number, buffer: GPUBuffer): GPUBindGroupEntry => ({
			binding,
			resource: { buffer }
		});
		const params = entry(0, target.params!);
		const bits = entry(1, bitsBuffer);
		const sums = entry(2, this.#blockSums!);
		const entries = [
			[params, bits, sums],
			[params, sums, entry(4, target.args!)],
			[params, bits, sums, entry(3, target.kept!)]
		];
		return pipelines.map((pipeline, i) =>
			device.createBindGroup({
				label: `compact ${['count', 'scan', 'write'][i]}`,
				layout: pipeline.getBindGroupLayout(0),
				entries: entries[i]
			})
		);
	}
}

/**
 * One storage buffer of scratch for every mark, grown to the largest size
 * asked for and never shrunk: a front end's own (a scatter's culling grid)
 * beside the compactor's. Its reader leaves it zero, so the uses of a frame,
 * dispatches in order, share it. `generation` moves when the buffer is
 * replaced: a bind group holding the old one is to be made again.
 */
export class ScratchBuffer {
	#host: CompactorHost;
	#label: string;
	#buffer: GPUBuffer | null = null;
	generation = 0;

	constructor(host: CompactorHost, label: string) {
		this.#host = host;
		this.#label = label;
	}

	/** The buffer, of at least `bytes` (zero when made). */
	at(bytes: number): GPUBuffer {
		const needed = Math.max(4, Math.ceil(bytes / 4) * 4);
		if (this.#buffer && this.#buffer.size >= needed) return this.#buffer;
		const device = this.#host.device;
		if (!device) throw new Error('fjader: scratch needs a WebGPU device');
		if (this.#buffer) this.#host.retire(this.#buffer);
		this.#buffer = device.createBuffer({
			label: this.#label,
			size: needed,
			usage: GPUBufferUsage.STORAGE
		});
		this.generation++;
		return this.#buffer;
	}

	get bytes(): number {
		return this.#buffer?.size ?? 0;
	}

	destroy(): void {
		if (this.#buffer) this.#host.retire(this.#buffer);
		this.#buffer = null;
	}
}
