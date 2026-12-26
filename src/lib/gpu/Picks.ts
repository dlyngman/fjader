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
	NO_ROW,
	PICK_ANSWER_BYTES,
	PICK_FOUND_BYTES,
	PICK_PARAMS_BYTES,
	pickPlan,
	pickWgsl,
	type PickShape
} from './pick-kernel';

/** What a renderer has drawn, for a pick to search. */
export interface PickSource {
	shape: PickShape;
	/** What the shape reads: the placement records. */
	buffer: GPUBuffer;
	/** Rows drawn. */
	count: number;
	/** What the drawn rows are of: the mark's own, handed back with the answer. */
	rows: unknown;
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
	/** CSS px, 0 inside the row's shape. */
	distance: number;
}

/** A pick asked for. */
export interface Pick {
	/** Its answer; null for one given up: cancelled, or its device gone. */
	readonly answer: Promise<PickAnswer | null>;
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
	/** As it was encoded. */
	rows: unknown;
	index: Uint32Array | null;
	ratio: number;
}

interface Readback {
	buffer: GPUBuffer;
	busy: boolean;
	picks: Waiting[];
}

interface Pipelines {
	nearest: GPUComputePipeline;
	reduce: GPUComputePipeline;
}

export class Picks {
	readonly #host: PicksHost;
	#queue: Waiting[] = [];
	#device: GPUDevice | null = null;
	#layout: GPUBindGroupLayout | null = null;
	#params: GPUBuffer | null = null;
	#answers: GPUBuffer | null = null;
	#found: GPUBuffer | null = null;
	#ring: Readback[] = [];
	/** null: being compiled; 'failed': could not be. */
	#pipelines = new Map<PickShape, Pipelines | 'failed' | null>();
	/** By the buffer a pick searches; made again when `found` grows. */
	#groups = new WeakMap<GPUBuffer, GPUBindGroup>();
	/** Encoded in this frame, not submitted yet. */
	#encoded: Readback | null = null;
	readonly #f32 = new Float32Array((MOST * PARAMS_STRIDE) / 4);
	readonly #u32 = new Uint32Array(this.#f32.buffer);
	readonly #offset = [0];

	constructor(host: PicksHost) {
		this.#host = host;
	}

	/** Compile what a pick of this shape needs, ahead of the first one. */
	prepare(shape: PickShape): void {
		const device = this.#ensure();
		if (!device || this.#pipelines.has(shape)) return;
		this.#pipelines.set(shape, null);
		const module = device.createShaderModule({ label: `pick ${shape}`, code: pickWgsl(shape) });
		const layout = device.createPipelineLayout({ bindGroupLayouts: [this.#layout!] });
		const make = (entryPoint: string) =>
			device.createComputePipelineAsync({
				label: `pick ${shape} ${entryPoint}`,
				layout,
				compute: { module, entryPoint }
			});
		Promise.all([make('nearest'), make('reduce')]).then(
			([nearest, reduce]) => {
				if (this.#device !== device) return;
				this.#pipelines.set(shape, { nearest, reduce });
				if (this.#queue.length > 0) this.#host.wake();
			},
			(error) => {
				if (this.#device !== device) return;
				this.#pipelines.set(shape, 'failed');
				console.error('[fjader] Picking could not be compiled: no tooltip on these marks.', error);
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
			rows: null,
			index: null,
			ratio: 1
		};
		this.#queue.push(waiting);
		this.#host.wake();
		return {
			answer,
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
		const device = this.#device!;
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
				settle(pick, { row: null, rows: source?.rows ?? null, distance: Infinity });
				continue;
			}
			const pipelines = this.#pipelines.get(source.shape);
			if (pipelines === 'failed') {
				this.#queue.splice(i, 1);
				settle(pick, null);
				continue;
			}
			if (!pipelines) {
				this.prepare(source.shape);
				i++;
				continue;
			}
			this.#queue.splice(i, 1);
			const { rowsALane, groups } = pickPlan(source.count);
			this.#reserveFound(groups);
			const at = (sent * PARAMS_STRIDE) / 4;
			this.#f32[at] = pick.x * ratio;
			this.#f32[at + 1] = pick.y * ratio;
			this.#f32[at + 2] = pick.reach * ratio;
			this.#u32[at + 3] = source.count;
			this.#u32[at + 4] = rowsALane;
			this.#u32[at + 5] = groups;
			this.#u32[at + 6] = sent;
			pick.rows = source.rows;
			pick.index = source.index;
			pick.ratio = ratio;
			// From here the frame holds it: one that throws gives it back (#takeBack).
			this.#encoded = readback;
			readback.busy = true;
			readback.picks.push(pick);
			pass ??= encoder.beginComputePass({ label: 'pick' });
			this.#offset[0] = sent * PARAMS_STRIDE;
			pass.setBindGroup(0, this.#group(device, source.buffer), this.#offset);
			pass.setPipeline(pipelines.nearest);
			pass.dispatchWorkgroups(groups);
			pass.setPipeline(pipelines.reduce);
			pass.dispatchWorkgroups(1);
			sent++;
		}
		if (!pass) return;
		pass.end();
		device.queue.writeBuffer(this.#params!, 0, this.#f32, 0, (sent * PARAMS_STRIDE) / 4);
		const bytes = sent * PICK_ANSWER_BYTES;
		encoder.copyBufferToBuffer(this.#answers!, 0, readback.buffer, 0, bytes);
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
			await buffer.mapAsync(GPUMapMode.READ, 0, picks.length * PICK_ANSWER_BYTES);
			const range = buffer.getMappedRange(0, picks.length * PICK_ANSWER_BYTES);
			const f32 = new Float32Array(range);
			const u32 = new Uint32Array(range);
			for (let i = 0; i < picks.length; i++) {
				const pick = picks[i];
				const drawn = u32[2 * i + 1];
				const row = drawn === NO_ROW ? null : pick.index ? pick.index[drawn] : drawn;
				settle(pick, { row, rows: pick.rows, distance: f32[2 * i] / pick.ratio });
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
		this.#queue.unshift(...readback.picks.filter((pick) => !pick.done));
		readback.picks.length = 0;
		readback.busy = false;
	}

	#ensure(): GPUDevice | null {
		const device = this.#host.device;
		if (!device || this.#device === device) return device;
		this.#device = device;
		const compute = GPUShaderStage.COMPUTE;
		this.#layout = device.createBindGroupLayout({
			label: 'pick',
			entries: [
				{
					binding: 0,
					visibility: compute,
					buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: PICK_PARAMS_BYTES }
				},
				{ binding: 1, visibility: compute, buffer: { type: 'read-only-storage' } },
				{ binding: 2, visibility: compute, buffer: { type: 'storage' } },
				{ binding: 3, visibility: compute, buffer: { type: 'storage' } }
			]
		});
		this.#params = device.createBuffer({
			label: 'pick params',
			size: MOST * PARAMS_STRIDE,
			usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
		});
		this.#answers = device.createBuffer({
			label: 'pick answers',
			size: MOST * PICK_ANSWER_BYTES,
			usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
		});
		this.#ring = Array.from({ length: RING }, (_, i) => ({
			buffer: device.createBuffer({
				label: `pick readback ${i}`,
				size: MOST * PICK_ANSWER_BYTES,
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
		this.#groups = new WeakMap();
	}

	#group(device: GPUDevice, buffer: GPUBuffer): GPUBindGroup {
		let group = this.#groups.get(buffer);
		if (!group) {
			group = device.createBindGroup({
				label: 'pick',
				layout: this.#layout!,
				entries: [
					{ binding: 0, resource: { buffer: this.#params!, size: PICK_PARAMS_BYTES } },
					{ binding: 1, resource: { buffer } },
					{ binding: 2, resource: { buffer: this.#found! } },
					{ binding: 3, resource: { buffer: this.#answers! } }
				]
			});
			this.#groups.set(buffer, group);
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
		this.#pipelines.clear();
		this.#device = null;
	}
}

function settle(pick: Waiting, answer: PickAnswer | null): void {
	if (pick.done) return;
	pick.done = true;
	pick.resolve(answer);
}
