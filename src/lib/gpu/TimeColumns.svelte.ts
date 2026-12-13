/**
 * Time columns on the GPU: each exact as one 64-bit integer a row (a SOURCE), and
 * what the shaders read derived from it, an f32 a row near the view (a
 * DERIVED column, one a source and scale). See time-derive.ts for the format
 * and the kernel.
 *
 * A source is a result's time channel: an i64 of microseconds since the
 * epoch a row, written a record batch at its row offset as the result holds
 * it. No row is touched in JS and the batches are never joined up.
 * Whoever made it releases it.
 *
 * A derived column has the shape of a resident `TableColumn` (`buffer`,
 * `length`, a reactive `version`), so a driver binds it as it binds one. It
 * is held by count (`derived`, `retain`, `release`) and holds its source.
 *
 * `encode` runs in every frame before anything reads a column, and derives
 * each column whose source was written or whose scale's GPU origin moved
 * since it was derived: one dispatch a column. At rest that is two compares a
 * column.
 */

import type { TimeMicrosBatches } from '$lib/data/DataAccessor';
import type { GpuColumn } from './gpu-column';
import { TIME_DERIVE_PARAMS_BYTES, TIME_DERIVE_WGSL, TIME_DERIVE_WORKGROUP } from './time-derive';

/** What the store needs of the GPU (`GPUCoordinator` is one). */
export interface TimeColumnsHost {
	readonly device: GPUDevice | null;
	/** Give up a buffer a frame not yet submitted may still read. */
	retire(buffer: GPUBuffer): void;
}

/** What the store and the origin's step need of a time scale (`TimeScaleState` is one). */
export interface TimeOriginScale {
	/** Moves with every change of the GPU origin. */
	readonly gpuOriginVersion: number;
	/** The GPU origin in whole seconds from t0, read without subscribing. */
	readonly gpuOriginNow: number;
	/** t0 in whole seconds since the epoch, or null before there is one. */
	readonly originSeconds: number | null;
	gpuOriginDue(): 'no' | 'soft' | 'hard';
	gpuOriginWanted(): number;
	/** Where the scale's marks count their time channels from (TimeScaleState.queryOriginNow): what the GPU origin follows. */
	readonly queryOriginNow: number;
	setGpuOrigin(seconds: number): boolean;
	isAtRest(): boolean;
	/** The charts drawn through the scale. */
	readonly _affectedChartsArray?: readonly string[];
}

/** WebGPU's default limits that bound a source: what a device asked for with no others has. */
const DEFAULT_LIMITS = {
	maxBufferSize: 268_435_456,
	maxStorageBufferBindingSize: 134_217_728,
	maxComputeWorkgroupsPerDimension: 65_535
};

/** A buffer is never empty, and a storage binding is whole elements. */
const MIN_ROWS = 1;

/** A time channel's exact values on the GPU: an i64 of microseconds since the epoch a row. */
export class TimeSource {
	/** Eight bytes a row, or null: no device yet, or given up. */
	buffer: GPUBuffer | null = null;
	rows = 0;
	/** Moves when the rows are written. */
	version = 0;
	/** Who holds it: its maker and each column derived from it (the store's). */
	holders = 0;
	/** Values not yet on the GPU (no device when they came): written by the next frame. */
	pending: TimeMicrosBatches | null = null;
}

/** A source's values as an f32 a row, in seconds from a scale's GPU origin. */
export class DerivedTimeColumn implements GpuColumn {
	/** A result's rows, not a table's. */
	readonly resident = false;
	readonly source: TimeSource;
	readonly scale: TimeOriginScale;
	/** An f32 a row, or null: no device yet, or given up. */
	buffer: GPUBuffer | null = null;
	/** Rows. */
	length = 0;
	/** Bumped when `buffer` changes (reactive: a driver's commit effect reads it and binds). */
	version = $state(0);
	/** How many hold it (the store's). */
	holders = 0;
	/** Moves each time the rows are derived again under the same buffer (plain: read in the frame). */
	contentVersion = 0;

	// The store's: what it was last derived from, and the kernel's bindings.
	sourceVersion = -1;
	originVersion = -1;
	params: GPUBuffer | null = null;
	group: GPUBindGroup | null = null;

	#store: Pick<TimeColumns, 'retain' | 'release'>;

	constructor(
		source: TimeSource,
		scale: TimeOriginScale,
		store: Pick<TimeColumns, 'retain' | 'release'>
	) {
		this.source = source;
		this.scale = scale;
		this.#store = store;
	}

	/** One more holder, through its store (TimeColumns.retain). */
	hold(): boolean {
		return this.#store.retain(this);
	}

	release(): void {
		this.#store.release(this);
	}
}

export class TimeColumns {
	/** Moves with any derivation: what a pan image of a layer drawing one depends on (GPUCoordinator). */
	writes = 0;
	#host: TimeColumnsHost;
	#sources: TimeSource[] = [];
	#derived: DerivedTimeColumn[] = [];
	/** The scales with a derived column or a follower, each once: what the origin's step walks, every frame. */
	#scales: TimeOriginScale[] = [];
	/** Scales followed without a derived column (a time bin's edges, uploaded less the origin), by count. */
	#followers = new Map<TimeOriginScale, number>();
	#pipeline: GPUComputePipeline | null = null;
	#paramsScratch = new Uint32Array(TIME_DERIVE_PARAMS_BYTES / 4);
	#passDescriptor: GPUComputePassDescriptor = { label: 'time-derive' };

	constructor(host: TimeColumnsHost) {
		this.#host = host;
	}

	/**
	 * The most rows a source may have on this device: its eight bytes a row
	 * bound whole as one storage binding, and one workgroup of the derive
	 * kernel a TIME_DERIVE_WORKGROUP rows, in one dimension. On the default
	 * limits both come to about 16.7M rows. A result with more is not
	 * derived: its channels stay arrays (TimeChannels). With no device yet,
	 * WebGPU's default limits, which are what the coordinator's device has:
	 * it asks for no others.
	 */
	get maxRows(): number {
		const limits = this.#host.device?.limits ?? DEFAULT_LIMITS;
		return Math.min(
			Math.floor(Math.min(limits.maxBufferSize, limits.maxStorageBufferBindingSize) / 8),
			limits.maxComputeWorkgroupsPerDimension * TIME_DERIVE_WORKGROUP
		);
	}

	/** A source of `values`, held by the caller. Pair with `releaseSource`. */
	source(values: TimeMicrosBatches): TimeSource {
		const source = new TimeSource();
		source.holders = 1;
		source.rows = values.rows;
		source.pending = values;
		this.#sources.push(source);
		this.#upload(source);
		return source;
	}

	/** The source's maker lets go. With no column derived from it left, its buffer is given up. */
	releaseSource(source: TimeSource): void {
		if (source.holders === 0) return;
		if (--source.holders > 0) return;
		const at = this.#sources.indexOf(source);
		if (at >= 0) this.#sources.splice(at, 1);
		source.pending = null;
		const buffer = source.buffer;
		source.buffer = null;
		// A frame already recorded may read it: destroyed after the next submit.
		if (buffer) this.#host.retire(buffer);
	}

	/**
	 * The column derived from `source` for `scale`, held by one more. Pair
	 * every call with a `release`.
	 */
	derived(source: TimeSource, scale: TimeOriginScale): DerivedTimeColumn {
		const list = this.#derived;
		for (let i = 0; i < list.length; i++) {
			const column = list[i];
			if (column.source === source && column.scale === scale) {
				column.holders++;
				return column;
			}
		}
		const column = new DerivedTimeColumn(source, scale, this);
		column.holders = 1;
		column.length = source.rows;
		source.holders++;
		list.push(column);
		if (!this.#scales.includes(scale)) this.#scales.push(scale);
		this.#allocate(column);
		return column;
	}

	/**
	 * One more holder of a column already held (a driver keeping what it
	 * draws past the mark that asked for it). Pair with a `release`. False,
	 * and nothing held, for a column the store has let go of.
	 */
	retain(column: DerivedTimeColumn): boolean {
		if (column.holders === 0) return false;
		column.holders++;
		return true;
	}

	/** One holder lets go. At none, the column's buffers are given up, and its hold on its source. */
	release(column: DerivedTimeColumn): void {
		if (column.holders === 0) return;
		if (--column.holders > 0) return;
		const list = this.#derived;
		const at = list.indexOf(column);
		if (at >= 0) list.splice(at, 1);
		this.#forgetScale(column.scale);
		this.#drop(column);
		this.releaseSource(column.source);
	}

	/**
	 * A mark follows `scale`'s GPU origin with no derived column: it uploads
	 * its time bins' edges less the origin (MarkLifecycleV2.edgeData), made
	 * again when it moves. The scale's origin is then stepped like one with a
	 * derived column; whether it may move is still the scale's guard. Pair
	 * every call with `unfollowScale`.
	 */
	followScale(scale: TimeOriginScale): void {
		this.#followers.set(scale, (this.#followers.get(scale) ?? 0) + 1);
		if (!this.#scales.includes(scale)) this.#scales.push(scale);
	}

	unfollowScale(scale: TimeOriginScale): void {
		const count = this.#followers.get(scale);
		if (count === undefined) return;
		if (count > 1) {
			this.#followers.set(scale, count - 1);
			return;
		}
		this.#followers.delete(scale);
		this.#forgetScale(scale);
	}

	/** Off the step's list, once nothing follows the scale: no derived column on it, no follower. */
	#forgetScale(scale: TimeOriginScale): void {
		if (this.#followers.has(scale) || this.#derived.some((c) => c.scale === scale)) return;
		const s = this.#scales.indexOf(scale);
		if (s >= 0) this.#scales.splice(s, 1);
	}

	/** The scales something follows (a derived column, or a follower): a held array, for the origin's step. */
	get scales(): readonly TimeOriginScale[] {
		return this.#scales;
	}

	/** Sources and derived columns held, and their bytes on the GPU: for a test, and a test page's counts. */
	stats(): { sources: number; derived: number; bytes: number } {
		let bytes = 0;
		for (const source of this.#sources) bytes += source.buffer?.size ?? 0;
		for (const column of this.#derived) {
			bytes += (column.buffer?.size ?? 0) + (column.params?.size ?? 0);
		}
		return { sources: this.#sources.length, derived: this.#derived.length, bytes };
	}

	/**
	 * Derive every column that is behind its source or its scale's GPU
	 * origin, in one compute pass. Called in each frame before anything reads
	 * a column. Allocates nothing when nothing is behind.
	 */
	encode(encoder: GPUCommandEncoder): void {
		const list = this.#derived;
		if (list.length === 0) return;
		const device = this.#host.device;
		if (!device) return;
		let pass: GPUComputePassEncoder | null = null;
		for (let i = 0; i < list.length; i++) {
			const column = list[i];
			const source = column.source;
			if (source.pending) this.#upload(source);
			if (!column.buffer) this.#allocate(column);
			const scale = column.scale;
			if (
				column.sourceVersion === source.version &&
				column.originVersion === scale.gpuOriginVersion
			) {
				continue;
			}
			if (!source.buffer || !column.buffer || !column.params) continue;
			column.sourceVersion = source.version;
			column.originVersion = scale.gpuOriginVersion;
			column.contentVersion++;
			this.writes++;
			if (source.rows === 0) continue;
			const pipeline = (this.#pipeline ??= device.createComputePipeline({
				label: 'time-derive',
				layout: 'auto',
				compute: {
					module: device.createShaderModule({ label: 'time-derive', code: TIME_DERIVE_WGSL }),
					entryPoint: 'derive'
				}
			}));
			column.group ??= device.createBindGroup({
				label: 'time-derive',
				layout: pipeline.getBindGroupLayout(0),
				entries: [
					{ binding: 0, resource: { buffer: source.buffer } },
					{ binding: 1, resource: { buffer: column.buffer } },
					{ binding: 2, resource: { buffer: column.params } }
				]
			});
			// The origin as the instant it is: t0 and the GPU origin from it,
			// both whole seconds, in microseconds as two words.
			// (Whole numbers under 2^53: exact in a double. A word before
			// 1970 wraps into the Uint32Array as two's complement.)
			const g = ((scale.originSeconds ?? 0) + scale.gpuOriginNow) * 1e6;
			const params = this.#paramsScratch;
			const gHi = Math.floor(g / 4294967296);
			params[0] = g - gHi * 4294967296;
			params[1] = gHi;
			params[2] = source.rows;
			params[3] = 0;
			device.queue.writeBuffer(column.params, 0, params);
			pass ??= encoder.beginComputePass(this.#passDescriptor);
			pass.setPipeline(pipeline);
			pass.setBindGroup(0, column.group);
			pass.dispatchWorkgroups(Math.ceil(source.rows / TIME_DERIVE_WORKGROUP));
		}
		pass?.end();
	}

	/** Give up everything: the coordinator is going. */
	destroy(): void {
		for (const column of this.#derived) {
			column.holders = 0;
			this.#drop(column);
		}
		for (const source of this.#sources) {
			source.holders = 0;
			source.pending = null;
			if (source.buffer) this.#host.retire(source.buffer);
			source.buffer = null;
		}
		this.#derived.length = 0;
		this.#sources.length = 0;
		this.#scales.length = 0;
		this.#pipeline = null;
	}

	/** The source's pending values onto the GPU, a batch at its row offset. */
	#upload(source: TimeSource): void {
		const values = source.pending;
		const device = this.#host.device;
		if (!values || !device) return;
		const rows = source.rows;
		source.buffer ??= device.createBuffer({
			label: 'time-source',
			size: Math.max(MIN_ROWS, rows) * 8,
			usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
		});
		let row = 0;
		for (let i = 0; i < values.micros.length; i++) {
			const micros = values.micros[i] as BigInt64Array<ArrayBuffer>;
			device.queue.writeBuffer(source.buffer, row * 8, micros);
			row += micros.length;
		}
		source.pending = null;
		source.version++;
	}

	/** The column's buffers, once there is a device. */
	#allocate(column: DerivedTimeColumn): void {
		const device = this.#host.device;
		if (!device || column.buffer) return;
		column.buffer = device.createBuffer({
			label: 'time-derived',
			size: Math.max(MIN_ROWS, column.length) * 4,
			// As a resident column's: VERTEX for an instance attribute,
			// COPY_SRC for a morph that copies a column into its own buffers.
			usage:
				GPUBufferUsage.STORAGE |
				GPUBufferUsage.VERTEX |
				GPUBufferUsage.COPY_DST |
				GPUBufferUsage.COPY_SRC
		});
		column.params = device.createBuffer({
			label: 'time-derive-params',
			size: TIME_DERIVE_PARAMS_BYTES,
			usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
		});
		column.version++;
	}

	#drop(column: DerivedTimeColumn): void {
		column.group = null;
		// A frame already recorded may read them: destroyed after the next submit.
		if (column.buffer) this.#host.retire(column.buffer);
		if (column.params) this.#host.retire(column.params);
		column.buffer = null;
		column.params = null;
		column.length = 0;
	}
}
