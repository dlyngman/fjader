/**
 * The picks of every chart: which row a mark drew nearest a point, asked for by
 * a hover or a click, found on the GPU in the coordinator's frame (pick-kernel)
 * and read back a frame or two later.
 *
 * A hover's pick waits until its chart is at rest: while its shapes move, an
 * answer is out of date before it arrives. A click's is sent in the next frame,
 * whatever moves, against the shapes that frame draws.
 *
 * What is read back is a row NUMBER. The rows it counts are the ones on screen,
 * which may be a result older than the mark's latest (a rebin holds what it
 * drew): so a pick takes them from the renderer as it is encoded, and hands
 * them over with the answer.
 *
 * One frame's picks share a pass and a readback. No readback free: they stay in
 * the queue, and nothing waits for the GPU.
 */
import {
	BOX_SEARCH_WGSL,
	NO_ROW,
	PICK_FOUND_BYTES,
	PICK_PARAMS_BYTES,
	REDUCE_WGSL,
	pickPlan
} from './pick-kernel';

/** What a mark's own search is encoded with (`PickSource.search`). */
export interface PickFrame {
	pass: GPUComputePassEncoder;
	/** The pick's parameters: `PICK_PARAMS_BYTES` of `params` from `offset`. */
	params: GPUBuffer;
	offset: number;
	/** Where its candidates go. */
	found: GPUBuffer;
	/** Workgroups to dispatch. */
	groups: number;
	/**
	 * Set the chart's groups 0 and 2, as its draws have them, and return the
	 * immediates `owner`'s layer is drawn with; null: it is not drawn yet.
	 */
	chart(owner: unknown): Float32Array<ArrayBuffer> | null;
}

/**
 * A mark's own search: it encodes the first pass. False: it cannot be yet (its
 * kernel is compiling); 'failed': it never will.
 */
export type PickSearch = (frame: PickFrame) => boolean | 'failed';

/** What a renderer has drawn, for a pick to search. */
export interface PickSource {
	/** The first pass: over the placement records in `boxes`, or the mark's own. */
	search: { boxes: GPUBuffer } | PickSearch;
	/** Told to the search (PickParams.flags). */
	flags: number;
	/** Rows drawn. */
	count: number;
	/** What the drawn rows are of: the mark's own, handed back with the answer. */
	rows: unknown;
	/** Moves when other rows of them are drawn (a selection's mask). */
	version: number;
	/** The row each drawn one shows, where they are not the rows one to one (a rebin's cut bars). */
	index: Uint32Array | null;
	/** Whether the rows drawn are the ones the mark means to draw: not while a rebin holds the old ones. */
	settled: boolean;
}

export interface PickRequest {
	chartId: string;
	/** Asked as the pick is encoded; null: the mark draws nothing. */
	source: () => PickSource | null;
	/** CSS px in the plot. */
	x: number;
	y: number;
	/** How far a row may be, CSS px. */
	reach: number;
	/** Whether it waits for its chart to be at rest: a hover, not a click. */
	waits: boolean;
}

export interface PickAnswer {
	/** Of `rows`; null: none within reach. */
	row: number | null;
	rows: unknown;
	/** The source's `version` as it was searched. */
	version: number;
	/** CSS px, 0 inside the row's shape. */
	distance: number;
	/** Where the row is, CSS px in the plot: a dot's centre, a box's middle. */
	x: number;
	y: number;
}

/** A pick asked for. */
export interface Pick {
	/** Its answer; null for one given up: cancelled, or its device gone. */
	readonly answer: Promise<PickAnswer | null>;
	/** Whether a frame has it: one that has not is still in the queue, its place the older the longer. */
	readonly sent: boolean;
	/** Give it up: its answer is null, at once. */
	cancel(): void;
}

/** What the picks borrow from the coordinator. */
export interface PicksHost {
	readonly device: GPUDevice | null;
	/** Whether nothing moves the chart's shapes. */
	atRest(chartId: string): boolean;
	/** Device px a CSS px of the chart's plot; 0: it has no size yet. */
	pixelRatio(chartId: string): number;
	/** PickFrame.chart, for a chart. */
	bindChart(
		pass: GPUComputePassEncoder,
		chartId: string,
		owner: unknown
	): Float32Array<ArrayBuffer> | null;
	/** Give up a buffer a frame not yet submitted may still read. */
	retire(buffer: GPUBuffer): void;
	wake(): void;
}

/** Picks a frame may send: a chart's marks, and a click or two. */
const MOST = 16;
/** Readbacks in flight at most. */
const RING = 3;
/** Between the frame's parameters: the default alignment of a dynamic offset. */
const PARAMS_STRIDE = 256;

interface Waiting extends PickRequest {
	resolve: (answer: PickAnswer | null) => void;
	done: boolean;
	sent: boolean;
	/** As it was encoded. */
	rows: unknown;
	version: number;
	index: Uint32Array | null;
	ratio: number;
}

interface Readback {
	buffer: GPUBuffer;
	busy: boolean;
	picks: Waiting[];
}

interface Pipelines {
	boxes: GPUComputePipeline;
	reduce: GPUComputePipeline;
}

/** The answer of a pick with nothing to find: nothing drawn, or no way to search it. */
function nothing(source: PickSource | null = null): PickAnswer {
	const { rows = null, version = 0 } = source ?? {};
	return { row: null, rows, version, distance: Infinity, x: 0, y: 0 };
}

export class Picks {
	readonly #host: PicksHost;
	#queue: Waiting[] = [];
	#device: GPUDevice | null = null;
	#boxLayout: GPUBindGroupLayout | null = null;
	#reduceLayout: GPUBindGroupLayout | null = null;
	#params: GPUBuffer | null = null;
	#answers: GPUBuffer | null = null;
	#found: GPUBuffer | null = null;
	#ring: Readback[] = [];
	#pipelines: Pipelines | 'failed' | 'compiling' | null = null;
	/** By the boxes a pick searches; made again when `found` grows, as the reduction's is. */
	#boxGroups = new WeakMap<GPUBuffer, GPUBindGroup>();
	#reduceGroup: GPUBindGroup | null = null;
	/** Encoded in this frame, not submitted yet. */
	#encoded: Readback | null = null;
	readonly #f32 = new Float32Array((MOST * PARAMS_STRIDE) / 4);
	readonly #u32 = new Uint32Array(this.#f32.buffer);
	readonly #offset = [0];

	constructor(host: PicksHost) {
		this.#host = host;
	}

	/** Compile what a pick needs, ahead of the first one. A mark's own search is its renderer's. */
	prepare(): void {
		const device = this.#ensure();
		if (!device || this.#pipelines !== null) return;
		this.#pipelines = 'compiling';
		const make = (entryPoint: string, code: string, layout: GPUBindGroupLayout) =>
			device.createComputePipelineAsync({
				label: `pick ${entryPoint}`,
				layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
				compute: {
					module: device.createShaderModule({ label: `pick ${entryPoint}`, code }),
					entryPoint
				}
			});
		Promise.all([
			make('search', BOX_SEARCH_WGSL, this.#boxLayout!),
			make('reduce', REDUCE_WGSL, this.#reduceLayout!)
		]).then(
			([boxes, reduce]) => {
				if (this.#device !== device) return;
				this.#pipelines = { boxes, reduce };
				if (this.#queue.length > 0) this.#host.wake();
			},
			(error) => {
				if (this.#device !== device) return;
				this.#pipelines = 'failed';
				console.error('[fjader] Picking could not be compiled: no tooltip on some marks.', error);
			}
		);
	}

	request(request: PickRequest): Pick {
		let resolve!: (answer: PickAnswer | null) => void;
		const answer = new Promise<PickAnswer | null>((r) => (resolve = r));
		const waiting: Waiting = {
			...request,
			resolve,
			done: false,
			sent: false,
			rows: null,
			version: 0,
			index: null,
			ratio: 1
		};
		this.#queue.push(waiting);
		this.#host.wake();
		return {
			answer,
			get sent() {
				return waiting.sent;
			},
			cancel: () => {
				const at = this.#queue.indexOf(waiting);
				if (at >= 0) this.#queue.splice(at, 1);
				settle(waiting, null);
			}
		};
	}

	/** Whether the loop must stay awake for a pick not sent yet. */
	get waiting(): boolean {
		return this.#queue.length > 0;
	}

	/** Whether a pick would be sent by a frame now: a frame with no chart to draw is made for it. */
	get due(): boolean {
		if (this.#queue.length === 0 || !this.#free()) return false;
		for (const pick of this.#queue) if (this.#sendable(pick)) return true;
		return false;
	}

	#sendable(pick: Waiting): boolean {
		return !pick.waits || this.#host.atRest(pick.chartId);
	}

	#free(): Readback | null {
		if (this.#ring.length === 0) this.#ensure();
		for (const readback of this.#ring) if (!readback.busy) return readback;
		return null;
	}

	/**
	 * This frame's picks, after the placement whose records they read. A pick
	 * with nothing to search is answered here.
	 */
	encode(encoder: GPUCommandEncoder): void {
		if (this.#encoded) this.#takeBack(this.#encoded);
		if (this.#queue.length === 0) return;
		const readback = this.#free();
		if (!readback) return;
		const pipelines = this.#pipelines;
		if (pipelines === 'failed') {
			for (const pick of this.#queue) settle(pick, nothing());
			this.#queue.length = 0;
			return;
		}
		if (pipelines === null || pipelines === 'compiling') return this.prepare();
		let pass: GPUComputePassEncoder | null = null;
		let sent = 0;
		for (let i = 0; i < this.#queue.length && sent < MOST; ) {
			const pick = this.#queue[i];
			const source = this.#sendable(pick) ? pick.source() : undefined;
			if (source === undefined || (source && pick.waits && !source.settled)) {
				i++;
				continue;
			}
			const ratio = this.#host.pixelRatio(pick.chartId);
			if (!source || source.count === 0 || !(ratio > 0)) {
				this.#queue.splice(i, 1);
				settle(pick, nothing(source));
				continue;
			}
			const { rowsALane, groups } = pickPlan(source.count);
			this.#reserveFound(groups);
			pass ??= encoder.beginComputePass({ label: 'pick' });
			const searched = this.#search(pass, pipelines, pick, source, sent * PARAMS_STRIDE, groups);
			if (searched === 'failed') {
				// Not left in the queue, which would keep the loop awake for it.
				this.#queue.splice(i, 1);
				settle(pick, nothing(source));
				continue;
			}
			if (!searched) {
				i++;
				continue;
			}
			this.#queue.splice(i, 1);
			// From here the frame holds it: one that throws gives it back (#takeBack).
			this.#encoded = readback;
			readback.busy = true;
			readback.picks.push(pick);
			pick.sent = true;
			const at = (sent * PARAMS_STRIDE) / 4;
			this.#f32[at] = pick.x * ratio;
			this.#f32[at + 1] = pick.y * ratio;
			this.#f32[at + 2] = pick.reach * ratio;
			this.#u32[at + 3] = source.count;
			this.#u32[at + 4] = rowsALane;
			this.#u32[at + 5] = groups;
			this.#u32[at + 6] = sent;
			this.#u32[at + 7] = source.flags;
			pick.rows = source.rows;
			pick.version = source.version;
			pick.index = source.index;
			pick.ratio = ratio;
			pass.setPipeline(pipelines.reduce);
			pass.setBindGroup(0, this.#reduceGroup!, this.#offset);
			pass.dispatchWorkgroups(1);
			sent++;
		}
		pass?.end();
		if (sent === 0) return;
		this.#device!.queue.writeBuffer(this.#params!, 0, this.#f32, 0, (sent * PARAMS_STRIDE) / 4);
		const bytes = sent * PICK_FOUND_BYTES;
		encoder.copyBufferToBuffer(this.#answers!, 0, readback.buffer, 0, bytes);
	}

	/** The first pass of one pick: the boxes', or the mark's own (PickSearch). */
	#search(
		pass: GPUComputePassEncoder,
		pipelines: Pipelines,
		pick: Waiting,
		{ search }: PickSource,
		offset: number,
		groups: number
	): boolean | 'failed' {
		this.#offset[0] = offset;
		if (typeof search === 'function') {
			return search({
				pass,
				params: this.#params!,
				offset,
				found: this.#found!,
				groups,
				chart: (owner) => this.#host.bindChart(pass, pick.chartId, owner)
			});
		}
		pass.setPipeline(pipelines.boxes);
		pass.setBindGroup(0, this.#boxGroup(search.boxes), this.#offset);
		pass.dispatchWorkgroups(groups);
		return true;
	}

	/** After the frame's submit: its answers, once the GPU has them. */
	afterSubmit(): void {
		const readback = this.#encoded;
		if (!readback) return;
		this.#encoded = null;
		void this.#read(readback);
	}

	async #read(readback: Readback): Promise<void> {
		const { buffer, picks } = readback;
		try {
			await buffer.mapAsync(GPUMapMode.READ, 0, picks.length * PICK_FOUND_BYTES);
			const range = buffer.getMappedRange(0, picks.length * PICK_FOUND_BYTES);
			const f32 = new Float32Array(range);
			const u32 = new Uint32Array(range);
			for (let i = 0; i < picks.length; i++) {
				const pick = picks[i];
				const at = 4 * i;
				const drawn = u32[at + 1];
				const row = drawn === NO_ROW ? null : pick.index ? pick.index[drawn] : drawn;
				const { rows, version, ratio } = pick;
				const distance = f32[at] / ratio;
				settle(pick, {
					row,
					rows,
					version,
					distance,
					x: f32[at + 2] / ratio,
					y: f32[at + 3] / ratio
				});
			}
			buffer.unmap();
		} catch {
			// The device is gone, or the buffer with it.
			for (const pick of picks) settle(pick, null);
		}
		picks.length = 0;
		readback.busy = false;
		if (this.#queue.length > 0) this.#host.wake();
	}

	/** A frame that encoded picks and was never submitted: they go in this one. */
	#takeBack(readback: Readback): void {
		this.#encoded = null;
		for (const pick of readback.picks) pick.sent = false;
		this.#queue.unshift(...readback.picks.filter((pick) => !pick.done));
		readback.picks.length = 0;
		readback.busy = false;
	}

	#ensure(): GPUDevice | null {
		const device = this.#host.device;
		if (!device || this.#device === device) return device;
		this.#device = device;
		const compute = GPUShaderStage.COMPUTE;
		const params: GPUBindGroupLayoutEntry = {
			binding: 0,
			visibility: compute,
			buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: PICK_PARAMS_BYTES }
		};
		const storage = (binding: number, type: GPUBufferBindingType): GPUBindGroupLayoutEntry => ({
			binding,
			visibility: compute,
			buffer: { type }
		});
		this.#boxLayout = device.createBindGroupLayout({
			label: 'pick boxes',
			entries: [params, storage(1, 'read-only-storage'), storage(2, 'storage')]
		});
		this.#reduceLayout = device.createBindGroupLayout({
			label: 'pick reduce',
			entries: [params, storage(2, 'storage'), storage(3, 'storage')]
		});
		this.#params = device.createBuffer({
			label: 'pick params',
			size: MOST * PARAMS_STRIDE,
			usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
		});
		this.#answers = device.createBuffer({
			label: 'pick answers',
			size: MOST * PICK_FOUND_BYTES,
			usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
		});
		this.#ring = Array.from({ length: RING }, (_, i) => ({
			buffer: device.createBuffer({
				label: `pick readback ${i}`,
				size: MOST * PICK_FOUND_BYTES,
				usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
			}),
			busy: false,
			picks: []
		}));
		return device;
	}

	#reserveFound(groups: number): void {
		const bytes = groups * PICK_FOUND_BYTES;
		if (this.#found && this.#found.size >= bytes) return;
		if (this.#found) this.#host.retire(this.#found);
		this.#found = this.#device!.createBuffer({
			label: 'pick found',
			size: Math.max(256, bytes),
			usage: GPUBufferUsage.STORAGE
		});
		this.#boxGroups = new WeakMap();
		this.#reduceGroup = this.#device!.createBindGroup({
			label: 'pick reduce',
			layout: this.#reduceLayout!,
			entries: [this.#paramsEntry(), at(2, this.#found), at(3, this.#answers!)]
		});
	}

	#paramsEntry(): GPUBindGroupEntry {
		return { binding: 0, resource: { buffer: this.#params!, size: PICK_PARAMS_BYTES } };
	}

	#boxGroup(boxes: GPUBuffer): GPUBindGroup {
		let group = this.#boxGroups.get(boxes);
		if (!group) {
			group = this.#device!.createBindGroup({
				label: 'pick boxes',
				layout: this.#boxLayout!,
				entries: [this.#paramsEntry(), at(1, boxes), at(2, this.#found!)]
			});
			this.#boxGroups.set(boxes, group);
		}
		return group;
	}

	#giveUp(): void {
		for (const pick of this.#queue) settle(pick, null);
		this.#queue.length = 0;
	}

	destroy(): void {
		this.#giveUp();
		for (const { buffer, picks } of this.#ring) {
			for (const pick of picks) settle(pick, null);
			buffer.destroy();
		}
		this.#ring = [];
		this.#encoded = null;
		for (const buffer of [this.#params, this.#answers, this.#found]) buffer?.destroy();
		this.#params = this.#answers = this.#found = null;
		this.#pipelines = null;
		this.#reduceGroup = null;
		this.#device = null;
	}
}

const at = (binding: number, buffer: GPUBuffer): GPUBindGroupEntry => ({
	binding,
	resource: { buffer }
});

function settle(pick: Waiting, answer: PickAnswer | null): void {
	if (pick.done) return;
	pick.done = true;
	pick.resolve(answer);
}
