import {
	EMPTY_VALUE,
	ENTITY_PARAMS_BYTES,
	ENTITY_WGSL,
	scatterShader,
	type RowTestKind
} from './EntityShader';
import type { GpuColumn } from './gpu-column';
import type { MorphWork } from './MorphedChannels';
import { workgroupsFor } from './ResolveShader';

/**
 * A long table's rows as one row an entity: what a mark draws whose dots are
 * entities (a country), of a table with a row an entity and a period, under a
 * filter that leaves one of them.
 *
 * The table's columns stay where they are (TableColumns), the entity's slot
 * among them (TableColumnSpec 'slot'). When the filter's bits or a column
 * change, one compute step finds each entity's row and gathers its values
 * (EntityShader): no query, nothing uploaded. Only then: at rest it costs a
 * comparison a frame.
 *
 * TWO SETS, as values (EntitySet). The FRONT one is what is drawn; a change
 * gathers into the other and says so (`onGathered`), and its owner travels
 * from one to the other or binds the new one at once, then calls `landed`.
 * The frame that gathers still draws the front set, its bits included, so
 * nothing is bound again inside an encode. A change before the last one
 * landed gathers into the same set: its owner starts from the screen.
 *
 * AN ENTITY THAT LEAVES keeps its last row's values in the new set (`rowOf`
 * is kept, and only overwritten by entities with a row now), under an alpha of
 * 0: it fades where its data was. ONE THAT COMES has NaN in the old set, at
 * which a morph takes its end at once: it fades in where it lands.
 *
 * THE SWEEP keeps the second true. Landed, the entities that left are emptied
 * in the front set and in `rowOf`. Otherwise one that left at A and came back
 * two periods later at B would still hold A, and fly from there.
 */

/** A bit a row, or an entity: a buffer of u32 words and a version that moves with them, 0 before the first. A `TableMask` is one. */
export interface RowBits {
	readonly buffer: GPUBuffer | null;
	readonly version: number;
	/** Whether the bits are still an earlier selection's, others on their way (`TableMask.pending`). */
	readonly pending?: boolean;
	/** One more holder, where a store counts them (`TableMask`). Pair with `release`. */
	hold?(): boolean;
	release?(): void;
}

/** Which rows are in: every one, or those whose bit is set. Other tests are other kernels (EntityShader). */
export type RowTest = { readonly kind: 'all' } | { readonly kind: 'bits'; readonly bits: RowBits };

/** What the rows of a column are in the order of: a column switch travels only between columns that agree (column-switches.ts). */
export interface RowsKey {
	readonly table: string;
	readonly tableVersion: number;
	readonly order: string;
}

/** One channel of a set: a value an entity, by slot. Its buffer lives as long as its EntityColumns. */
export class EntityColumn implements GpuColumn {
	readonly resident = true;
	readonly key: RowsKey;
	readonly length: number;
	buffer: GPUBuffer | null;
	readonly version = 1;
	/** Moves when it is gathered or swept. */
	contentVersion = 0;

	constructor(key: RowsKey, length: number, buffer: GPUBuffer) {
		this.key = key;
		this.length = length;
		this.buffer = buffer;
	}

	hold(): boolean {
		return this.buffer !== null;
	}
	release(): void {}
}

/** The entities under one filter: a column a channel, each entity's alpha, and which have a row. */
export interface EntitySet {
	readonly columns: Readonly<Record<string, EntityColumn>>;
	/** 1 for an entity with a row, 0 for one without. */
	readonly alpha: EntityColumn;
	/** A bit an entity, set where it has a row. */
	readonly present: RowBits;
	/** What its x and y count from (EntitySources.origins). */
	readonly origins: Origins;
	/** The columns it was last gathered from, by channel. */
	readonly from: Readonly<Record<string, GpuColumn>>;
	/** What it was last gathered from (`setSources`); absent or null before the first gather. */
	readonly gatheredFrom?: EntitySources | null;
}

/** What a set's positions on each axis count from: a time column's origin, else 0. */
export interface Origins {
	readonly x: number;
	readonly y: number;
}
const NO_ORIGINS: Origins = { x: 0, y: 0 };
/** No number of rows: what the uniform holds before the first gather. */
const NO_COUNT = 0xffffffff;

/** What a gather read that the one before did not. */
export interface EntityChange {
	/** Other rows are in: the test or its bits, or the slots. */
	readonly rows: boolean;
	/** The channels gathered from another column, and which it was (null: none before). */
	readonly columns: readonly {
		readonly channel: string;
		readonly before: GpuColumn | null;
		readonly after: GpuColumn;
	}[];
}

/** What it needs of the GPU (`GPUCoordinator` is one). */
export interface EntityHost {
	readonly device: GPUDevice | null;
	/** Run in the frame after the masks and before the morphs, when one of `charts` draws. */
	registerEntityWork(key: string, work: MorphWork, charts: () => readonly string[]): void;
	removeEntityWork(key: string): void;
	retire(buffer: GPUBuffer): void;
}

export interface EntityColumnsOptions {
	readonly host: EntityHost;
	/** Unique to its mark: the work's key, and its buffers' label. */
	readonly label: string;
	readonly charts: () => readonly string[];
	/** The table, its version, and what its entities are of (`by:country`). */
	readonly key: RowsKey;
	/** The table's entities (QueryEngine.tableEntities). */
	readonly entities: number;
	/** The channels gathered. Others are another object's. */
	readonly channels: readonly string[];
	/**
	 * A set was gathered in the frame just encoded: after it, never inside it.
	 * `from` is the set drawn, null before the first.
	 */
	readonly onGathered: (to: EntitySet, from: EntitySet | null, change: EntityChange) => void;
	/** Run `fn` after the current task's work (default: a microtask). */
	readonly defer?: (fn: () => void) => void;
}

/** What is gathered from: the slot column, a column a channel, and the rows that are in. */
export interface EntitySources {
	/** The rows its columns hold: a table's, or a result's, another number each time. */
	readonly rows: number;
	readonly slots: GpuColumn;
	readonly columns: Readonly<Record<string, GpuColumn>>;
	readonly test: RowTest;
	/** What the columns on each axis count from: said of the set gathered from them. Absent: 0. */
	readonly origins?: Origins;
	/**
	 * The columns are written over for each gather (a query's result): an
	 * entity that leaves keeps its last VALUES, its last row being another's now.
	 */
	readonly rewritten?: boolean;
}

interface Bits {
	buffer: GPUBuffer | null;
	version: number;
}
interface OwnSet extends EntitySet {
	readonly present: Bits;
	origins: Origins;
	from: Readonly<Record<string, GpuColumn>>;
	gatheredFrom: EntitySources | null;
	/** The scatter's bind group that fills it, and the pipeline it is for. */
	readonly scatter: Bound & { pipeline: GPUComputePipeline | null };
}

/** A bind group and the buffers it was made of: made again only for others. */
interface Bound {
	group: GPUBindGroup | null;
	buffers: (GPUBuffer | null)[];
}

interface Pipelines {
	scatter: Map<RowTestKind, GPUComputePipeline>;
	gather: GPUComputePipeline;
	gatherPresent: GPUComputePipeline;
	presence: GPUComputePipeline;
	sweepValues: GPUComputePipeline;
	sweepRows: GPUComputePipeline;
}
const PIPELINES = new WeakMap<GPUDevice, Pipelines>();

function pipelinesFor(device: GPUDevice): Pipelines {
	let made = PIPELINES.get(device);
	if (!made) {
		const module = device.createShaderModule({ label: 'entities', code: ENTITY_WGSL });
		const make = (label: string, entryPoint: string, constants?: Record<string, number>) =>
			device.createComputePipeline({
				label,
				layout: 'auto',
				compute: { module, entryPoint, constants }
			});
		made = {
			scatter: new Map(),
			gather: make('entity gather', 'gather'),
			gatherPresent: make('entity gather present', 'gatherPresent'),
			presence: make('entity presence', 'presence'),
			sweepValues: make('entity sweep values', 'sweep', { EMPTY: EMPTY_VALUE }),
			sweepRows: make('entity sweep rows', 'sweep', { EMPTY: 0 })
		};
		PIPELINES.set(device, made);
	}
	return made;
}

function scatterPipelineFor(device: GPUDevice, kind: RowTestKind): GPUComputePipeline {
	const { scatter } = pipelinesFor(device);
	let pipeline = scatter.get(kind);
	if (!pipeline) {
		pipeline = device.createComputePipeline({
			label: `entity scatter ${kind}`,
			layout: 'auto',
			compute: {
				module: device.createShaderModule({ label: 'entity scatter', code: scatterShader(kind) }),
				entryPoint: 'scatter'
			}
		});
		scatter.set(kind, pipeline);
	}
	return pipeline;
}

export class EntityColumns implements MorphWork {
	#options: EntityColumnsOptions;
	#device: GPUDevice;
	#params: GPUBuffer;
	/** Rows (as last uploaded: none yet), entities. */
	#paramsData = new Uint32Array(ENTITY_PARAMS_BYTES / 4);
	/** An entity's row + 1: its last one, for an entity still fading out. */
	#rowOf: GPUBuffer;
	#sets: readonly [OwnSet, OwnSet];
	/** Which set is drawn; the other is gathered into. */
	#front: 0 | 1 = 0;
	/** Whether a set has ever landed: before, there is nothing drawn to travel from. */
	#shown = false;
	#sweepDue = false;
	#destroyed = false;

	#sources: EntitySources | null = null;
	/** What the last gather read. */
	#readSlots: GPUBuffer | null = null;
	#readSlotsContent = -1;
	#readRewritten = false;
	#readColumns: (GPUBuffer | null)[];
	/** The columns themselves, to say what changed. */
	#readFrom: (GpuColumn | null)[];
	#readContent: number[];
	#readKind: RowTestKind | null = null;
	#readBits: GPUBuffer | null = null;
	#readBitsVersion = -1;

	/** Whether the set gathered into holds nothing of this flight yet: none was gathered since the last landing. */
	#untouched = true;

	/** What `prepare` decided, for `dispatch`. */
	#gathers = false;
	#sweeps = false;
	/** Whether the set to gather into was given what is drawn (#carryValues). */
	#carried = false;

	#bound = new Map<GPUBuffer, Map<GPUComputePipeline, Bound>>();

	constructor(options: EntityColumnsOptions) {
		const { host, label, key, entities, channels } = options;
		const device = host.device;
		if (!device) throw new Error('fjader: entity columns need a WebGPU device');
		this.#options = options;
		this.#device = device;
		const storage = (role: string, bytes: number) =>
			device.createBuffer({
				label: `${label} ${role}`,
				size: Math.max(4, bytes),
				// COPY_SRC: a morph copies a column into its own buffers. DST: the bits are cleared.
				usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
			});
		this.#params = device.createBuffer({
			label: `${label} params`,
			size: ENTITY_PARAMS_BYTES,
			usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
		});
		// No count yet: a first result of 0 rows is uploaded as any other is.
		this.#paramsData[0] = NO_COUNT;
		this.#paramsData[1] = entities;
		this.#rowOf = storage('rows', entities * 4);
		const set = (name: string): OwnSet => {
			const column = (channel: string) =>
				new EntityColumn(key, entities, storage(`${name} ${channel}`, entities * 4));
			return {
				columns: Object.fromEntries(channels.map((channel) => [channel, column(channel)])),
				alpha: column('alpha'),
				present: { buffer: storage(`${name} present`, Math.ceil(entities / 32) * 4), version: 0 },
				origins: NO_ORIGINS,
				from: {},
				gatheredFrom: null,
				scatter: { group: null, buffers: [null, null], pipeline: null }
			};
		};
		this.#sets = [set('a'), set('b')];
		this.#readColumns = channels.map(() => null);
		this.#readFrom = channels.map(() => null);
		this.#readContent = channels.map(() => -1);
		host.registerEntityWork(label, this, options.charts);
	}

	/** The set drawn, or null before the first has landed. */
	get front(): EntitySet | null {
		return this.#shown ? this.#sets[this.#front] : null;
	}

	/**
	 * What to gather from, from the next frame on. The caller holds the columns,
	 * and asks for a frame; one not on the GPU yet is waited for, what is drawn
	 * staying.
	 */
	setSources(sources: EntitySources | null): void {
		this.#sources = sources;
	}

	/** `set` is what is drawn now (its morph landed, or it was bound at once). Anything but the set last gathered is ignored. */
	landed(set: EntitySet): void {
		const back = this.#front === 0 ? 1 : 0;
		if (this.#destroyed || set !== this.#sets[back]) return;
		this.#front = back;
		this.#shown = true;
		this.#sweepDue = true;
		this.#untouched = true;
	}

	/** Whether what was last gathered is what the sources hold now: no gather is to come for them. */
	get current(): boolean {
		return this.#sources !== null && !this.#rowsDiffer() && !this.#columnsDiffer();
	}

	/** Whether other rows are in than the last gather read. Allocates nothing. */
	#rowsDiffer(): boolean {
		const { slots, test } = this.#sources!;
		if (this.#readSlots !== slots.buffer || this.#readKind !== test.kind) return true;
		if (this.#readSlotsContent !== (slots.contentVersion ?? 0)) return true;
		if (test.kind !== 'bits') return false;
		const { bits } = test;
		return (
			!!bits.pending || this.#readBits !== bits.buffer || this.#readBitsVersion !== bits.version
		);
	}

	#columnDiffers(i: number): boolean {
		const column = this.#sources!.columns[this.#options.channels[i]];
		return (
			this.#readColumns[i] !== column.buffer ||
			this.#readContent[i] !== (column.contentVersion ?? 0)
		);
	}

	#columnsDiffer(): boolean {
		for (let i = 0; i < this.#readColumns.length; i++) if (this.#columnDiffers(i)) return true;
		return false;
	}

	/** Whether everything there is to gather from is on the GPU, the bits those of the filter now. */
	#ready(): boolean {
		const sources = this.#sources;
		if (!sources || !sources.slots.buffer) return false;
		const { test } = sources;
		if (test.kind === 'bits') {
			if (!test.bits.buffer || test.bits.version === 0 || test.bits.pending) return false;
		}
		const { channels } = this.#options;
		for (let i = 0; i < channels.length; i++) {
			if (!sources.columns[channels[i]]?.buffer) return false;
		}
		return true;
	}

	prepare(encoder: GPUCommandEncoder): boolean {
		if (this.#destroyed) return false;
		this.#gathers = this.#ready() && (this.#rowsDiffer() || this.#columnsDiffer());
		this.#sweeps = this.#sweepDue;
		this.#carried = false;
		if (this.#gathers) {
			const back = this.#sets[this.#front === 0 ? 1 : 0];
			encoder.clearBuffer(back.present.buffer!);
			const rewritten = !!this.#sources!.rewritten;
			// No row of an earlier result means anything in this one, or in a table.
			if (rewritten || this.#readRewritten) encoder.clearBuffer(this.#rowOf);
			this.#readRewritten = rewritten;
			if (rewritten) {
				this.#carried = this.#untouched && this.#shown;
				if (this.#carried) this.#carryValues(encoder, back);
			}
		}
		return this.#gathers || this.#sweeps;
	}

	/** What is drawn, into the set to gather into: where an entity that leaves stays. */
	#carryValues(encoder: GPUCommandEncoder, back: OwnSet): void {
		const front = this.#sets[this.#front];
		for (const channel of this.#options.channels) {
			const from = front.columns[channel].buffer!;
			encoder.copyBufferToBuffer(from, 0, back.columns[channel].buffer!, 0, from.size);
		}
	}

	dispatch(pass: GPUComputePassEncoder): void {
		// The sweep first: it empties what the gather must not find.
		const front = this.#sets[this.#front];
		const back = this.#sets[this.#front === 0 ? 1 : 0];
		if (this.#sweeps) {
			this.#sweepValues(pass, front, front);
			// Copied before this pass, so unswept: those that had left are in it too.
			if (this.#carried) this.#sweepValues(pass, back, front);
			this.#run(pass, pipelinesFor(this.#device).sweepRows, this.#rowOf, 3, front.present.buffer!);
			this.#sweepDue = false;
		}
		if (this.#gathers) this.#gather(pass, back);
	}

	/** The entities with no row in `drawn`, emptied in `set`. */
	#sweepValues(pass: GPUComputePassEncoder, set: OwnSet, drawn: OwnSet): void {
		const { sweepValues } = pipelinesFor(this.#device);
		for (const channel of this.#options.channels) {
			const column = set.columns[channel];
			this.#run(pass, sweepValues, column.buffer!, 3, drawn.present.buffer!);
			column.contentVersion++;
		}
	}

	#gather(pass: GPUComputePassEncoder, set: OwnSet): void {
		const { channels } = this.#options;
		const { rows, slots, columns, test } = this.#sources!;
		if (this.#paramsData[0] !== rows) {
			this.#paramsData[0] = rows;
			this.#device.queue.writeBuffer(this.#params, 0, this.#paramsData);
		}
		const { gather: whole, gatherPresent, presence } = pipelinesFor(this.#device);
		// Before anything is drawn there is no value to keep: NaN for no row.
		const gather = this.#sources!.rewritten && this.#shown ? gatherPresent : whole;
		this.#untouched = false;
		const bits = test.kind === 'bits' ? test.bits : null;
		const change = {
			rows: this.#rowsDiffer(),
			columns: channels.flatMap((channel, i) =>
				this.#columnDiffers(i)
					? [{ channel, before: this.#readFrom[i], after: columns[channel] }]
					: []
			)
		};

		const scatter = scatterPipelineFor(this.#device, test.kind);
		const present = set.present.buffer!;
		// One a set: its bits are its own, so going back and forth makes none.
		const bound = set.scatter;
		const at = bound.buffers;
		if (
			!bound.group ||
			bound.pipeline !== scatter ||
			at[0] !== slots.buffer ||
			at[1] !== (bits?.buffer ?? null)
		) {
			at[0] = slots.buffer;
			at[1] = bits?.buffer ?? null;
			bound.group = this.#device.createBindGroup({
				label: 'entity scatter',
				layout: scatter.getBindGroupLayout(0),
				entries: [
					{ binding: 0, resource: { buffer: this.#params } },
					{ binding: 1, resource: { buffer: slots.buffer! } },
					...(bits ? [{ binding: 2, resource: { buffer: bits.buffer! } }] : []),
					{ binding: 3, resource: { buffer: this.#rowOf } },
					{ binding: 4, resource: { buffer: present } }
				]
			});
			bound.pipeline = scatter;
		}
		pass.setPipeline(scatter);
		pass.setBindGroup(0, bound.group);
		pass.dispatchWorkgroups(workgroupsFor(rows));

		for (let i = 0; i < channels.length; i++) {
			const source = columns[channels[i]];
			const column = set.columns[channels[i]];
			this.#run(pass, gather, column.buffer!, 1, source.buffer!, 2, this.#rowOf);
			column.contentVersion++;
			this.#readColumns[i] = source.buffer;
			this.#readFrom[i] = source;
			this.#readContent[i] = source.contentVersion ?? 0;
		}
		this.#run(pass, presence, set.alpha.buffer!, 3, present);
		set.alpha.contentVersion++;
		set.present.version++;
		set.origins = this.#sources!.origins ?? NO_ORIGINS;
		set.from = columns;
		set.gatheredFrom = this.#sources;

		this.#readSlots = slots.buffer;
		this.#readSlotsContent = slots.contentVersion ?? 0;
		this.#readKind = test.kind;
		this.#readBits = bits?.buffer ?? null;
		this.#readBitsVersion = bits?.version ?? -1;
		const defer = this.#options.defer ?? queueMicrotask;
		defer(() => {
			if (!this.#destroyed) this.#options.onGathered(set, this.front, change);
		});
	}

	/** One kernel over the entities, writing `values`, with one or two buffers it reads at their bindings. */
	#run(
		pass: GPUComputePassEncoder,
		pipeline: GPUComputePipeline,
		values: GPUBuffer,
		bindingA: number,
		a: GPUBuffer,
		bindingB = 0,
		b: GPUBuffer | null = null
	): void {
		let byPipeline = this.#bound.get(values);
		if (!byPipeline) this.#bound.set(values, (byPipeline = new Map()));
		let bound = byPipeline.get(pipeline);
		if (!bound) byPipeline.set(pipeline, (bound = { group: null, buffers: [null, null] }));
		if (!bound.group || bound.buffers[0] !== a || bound.buffers[1] !== b) {
			bound.buffers[0] = a;
			bound.buffers[1] = b;
			bound.group = this.#device.createBindGroup({
				label: 'entities',
				layout: pipeline.getBindGroupLayout(0),
				entries: [
					{ binding: 0, resource: { buffer: this.#params } },
					{ binding: bindingA, resource: { buffer: a } },
					...(b ? [{ binding: bindingB, resource: { buffer: b } }] : []),
					{ binding: 4, resource: { buffer: values } }
				]
			});
		}
		pass.setPipeline(pipeline);
		pass.setBindGroup(0, bound.group);
		pass.dispatchWorkgroups(workgroupsFor(this.#options.entities));
	}

	/** Give up its buffers, after the frame that may still read them. */
	destroy(): void {
		if (this.#destroyed) return;
		this.#destroyed = true;
		const { host, label } = this.#options;
		host.removeEntityWork(label);
		host.retire(this.#params);
		host.retire(this.#rowOf);
		for (const set of this.#sets) {
			for (const column of [...Object.values(set.columns), set.alpha]) {
				host.retire(column.buffer!);
				column.buffer = null;
			}
			host.retire(set.present.buffer!);
			set.present.buffer = null;
		}
		this.#bound.clear();
		this.#sources = null;
	}
}
