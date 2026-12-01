import { NAN_WGSL } from './NanShaderLib';
import type { ColumnRead, TableColumn, TableColumns } from './TableColumns.svelte';

/**
 * A selection over a table's resident rows: one bit a row, in the table's
 * order, set when the row passes every clause of the set. A mark draws the
 * rows whose bit is set.
 *
 * A mask is keyed by the SET of clauses that filter its marks (their sources
 * and columns), not by their bounds: a brush moving writes new bounds and the
 * same buffer is computed again. Marks under the same set share one mask; a
 * chart its own brush does not filter has another set, so another mask.
 *
 * A clause is an INTERVAL on a column (`lo <= value <= hi`, both included; a
 * NULL, held as NaN, never passes) or a SET of a field's categories (the row's
 * identity id is one of the selected ids; a row with no category, -1 or NaN,
 * never passes). Its column is a table's resident column, acquired here from
 * `TableColumns`: a brushed column no mark draws is read once, and shared with
 * one that does; a set reads the field's id column, the one a colour by that
 * field binds.
 *
 * Computed on the GPU: one dispatch a clause, one invocation a 32-row word
 * (it owns its word: no atomics). The first clause writes the word, each
 * further one ANDs into it. Every dispatch of a frame goes into ONE compute
 * pass (`encode`), and a mask whose bounds and columns are what it was last
 * computed from dispatches nothing.
 */

/** One clause of a mask's key: an interval or a set on a column, without its bounds or members. */
export interface MaskClauseKey {
	/** Names the clause in its set: its source (and axis). */
	readonly id: string;
	/** The column's key in `TableColumns` (`tableColumnExpr`): a value for an interval, an id for a set. */
	readonly expr: string;
	/** An interval on the column's values (the default), or a set of its ids. */
	readonly kind?: 'interval' | 'set';
}

export interface TableMaskKey {
	table: string;
	tableVersion: number;
	order: 'rowid';
	clauses: readonly MaskClauseKey[];
}

/** What the store needs of the GPU (`GPUCoordinator` is one). */
export interface TableMasksHost {
	readonly device: GPUDevice | null;
	readonly tableColumns: TableColumns;
	retire(buffer: GPUBuffer): void;
}

const WORKGROUP = 64;
const UNIFORM_BYTES = 16;

const MASK_WGSL = /* wgsl */ `
${NAN_WGSL}

struct Clause {
	lo: f32,
	hi: f32,
	rows: u32,
	// 1: this clause writes the word. 0: it ANDs into what the clauses before it left.
	first: u32,
};
@group(0) @binding(0) var<uniform> clause: Clause;
@group(0) @binding(1) var<storage, read> values: array<f32>;
@group(0) @binding(2) var<storage, read_write> mask: array<u32>;

// A set of categories: a bit an identity id, set for the selected ones.
struct SetClause {
	// The words in members: an id past them is not selected.
	wordCount: u32,
	_pad: u32,
	rows: u32,
	first: u32,
};
@group(0) @binding(3) var<storage, read> members: array<u32>;
@group(0) @binding(4) var<uniform> setClause: SetClause;

// One invocation a 32-row word: it owns its word.
@compute @workgroup_size(${WORKGROUP})
fn writeMask(@builtin(global_invocation_id) id: vec3u) {
	let word = id.x;
	let firstRow = word * 32u;
	if (firstRow >= clause.rows) { return; }
	var bits = 0u;
	for (var b = 0u; b < 32u; b++) {
		let row = firstRow + b;
		// The last word's rows past the table stay 0.
		if (row >= clause.rows) { break; }
		let v = values[row];
		// By the bits: a float test of NaN can be compiled away (NanShaderLib).
		if (!isNaN(v) && v >= clause.lo && v <= clause.hi) { bits |= 1u << b; }
	}
	if (clause.first != 0u) { mask[word] = bits; } else { mask[word] = mask[word] & bits; }
}

@compute @workgroup_size(${WORKGROUP})
fn writeSetMask(@builtin(global_invocation_id) id: vec3u) {
	let word = id.x;
	let firstRow = word * 32u;
	if (firstRow >= setClause.rows) { return; }
	var bits = 0u;
	for (var b = 0u; b < 32u; b++) {
		let row = firstRow + b;
		if (row >= setClause.rows) { break; }
		let v = values[row];
		// A row with no category is -1, or NaN: neither is an id. By the bits
		// for the NaN, which a float test may not see.
		if (isNaN(v) || v < 0.0) { continue; }
		let category = u32(v);
		let at = category >> 5u;
		if (at < setClause.wordCount && ((members[at] >> (category & 31u)) & 1u) != 0u) {
			bits |= 1u << b;
		}
	}
	if (setClause.first != 0u) { mask[word] = bits; } else { mask[word] = mask[word] & bits; }
}
`;

const keyOf = (k: TableMaskKey): string =>
	`${k.table}\u0000${k.tableVersion}\u0000${k.order}\u0000` +
	k.clauses.map((c) => `${c.id}\u0001${c.kind ?? 'interval'}\u0001${c.expr}`).join('\u0000');

interface MaskClause {
	readonly id: string;
	readonly set: boolean;
	readonly column: TableColumn;
	lo: number;
	hi: number;
	/** Whether bounds (or members) have been given at all. */
	bounded: boolean;
	/** A set's selected ids as bits, as last given; null for an interval. */
	words: Uint32Array | null;
	/** The words on the GPU are not `words`. */
	wordsStale: boolean;
	/** A set's bitset on the GPU: at least `words`, replaced when they outgrow it. */
	members: GPUBuffer | null;
	uniform: GPUBuffer | null;
	group: GPUBindGroup | null;
	/** What the last dispatch read: the column's buffer and the bounds. */
	sentColumn: GPUBuffer | null;
	sentLo: number;
	sentHi: number;
}

/**
 * One mask, as a mark holds it. `buffer` exists from the start (its rows are
 * known); `ready` turns true when its bits have been computed once (reactive:
 * a driver binds then). `version` counts computations and is NOT reactive: it
 * moves on every brush frame, and nothing in Svelte may wake for that.
 */
export class TableMask {
	readonly key: TableMaskKey;
	/** The table's rows: one bit each. */
	readonly rows: number;
	/** `ceil(rows / 32)` words of u32, or null: no device, or given up. */
	buffer: GPUBuffer | null = null;
	/** Whether its bits are on the GPU: computed at least once. */
	ready = $state(false);
	/** How often it has been computed. Plain: a brush moves it every frame. */
	version = 0;
	/** Why it cannot be computed (a column's read failed), or null. */
	error: string | null = $state(null);

	/** The store's: holders, their redraw requests, the clauses in key order. */
	holders = 0;
	readonly invalidators: (() => void)[] = [];
	readonly clauses: MaskClause[] = [];

	constructor(key: TableMaskKey, rows: number) {
		this.key = key;
		this.rows = rows;
	}
}

export class TableMasks {
	#host: TableMasksHost;
	#masks = new Map<string, TableMask>();
	/** The masks as a list, for the frame's walk: no iterator a frame. */
	#list: TableMask[] = [];
	#pipeline: GPUComputePipeline | null = null;
	#setPipeline: GPUComputePipeline | null = null;
	#module: GPUShaderModule | null = null;
	#uniformScratch = new ArrayBuffer(UNIFORM_BYTES);
	#uniformF32 = new Float32Array(this.#uniformScratch);
	#uniformU32 = new Uint32Array(this.#uniformScratch);
	#passDescriptor: GPUComputePassDescriptor = { label: 'table-masks' };

	constructor(host: TableMasksHost) {
		this.#host = host;
	}

	/**
	 * The mask for `key`, held by one more mark. `clauses` in any order: a set.
	 * `read` says how a clause's column is read when nobody holds it yet.
	 * `invalidate` is called when the mask is to be computed again, so the
	 * holder's chart draws a frame (the frame is where it is computed). Pair
	 * with `release`, with the same `invalidate`.
	 */
	acquire(
		key: TableMaskKey,
		rows: number,
		read: (expr: string) => ColumnRead,
		invalidate?: () => void
	): TableMask {
		const sorted: TableMaskKey = {
			...key,
			clauses: [...key.clauses].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
		};
		const id = keyOf(sorted);
		let mask = this.#masks.get(id);
		if (!mask) {
			mask = this.#make(sorted, rows, read);
			this.#masks.set(id, mask);
			this.#list.push(mask);
		}
		mask.holders++;
		if (invalidate) mask.invalidators.push(invalidate);
		return mask;
	}

	/** One mark lets go. At none, the mask and its hold on the columns are given up. */
	release(mask: TableMask, invalidate?: () => void): void {
		if (mask.holders === 0) return;
		if (invalidate) {
			const at = mask.invalidators.indexOf(invalidate);
			if (at !== -1) mask.invalidators.splice(at, 1);
		}
		if (--mask.holders > 0) return;
		this.#masks.delete(keyOf(mask.key));
		const at = this.#list.indexOf(mask);
		if (at !== -1) this.#list.splice(at, 1);
		this.#drop(mask);
	}

	/**
	 * A clause's bounds, as the GPU compares them (f32, rounded inwards:
	 * mask-clauses.ts). Called on every brush move; nothing is uploaded or
	 * dispatched here, and bounds that are the ones last given ask for no
	 * frame.
	 */
	setBounds(mask: TableMask, clauseId: string, lo: number, hi: number): void {
		const clauses = mask.clauses;
		for (let i = 0; i < clauses.length; i++) {
			const clause = clauses[i];
			if (clause.id !== clauseId) continue;
			if (clause.bounded && clause.lo === lo && clause.hi === hi) return;
			clause.lo = lo;
			clause.hi = hi;
			clause.bounded = true;
			this.#invalidate(mask);
			return;
		}
	}

	/**
	 * A set clause's selected identity ids. Called when its toggle changes: a
	 * click, not a frame. The same ids again ask for no frame.
	 */
	setMembers(mask: TableMask, clauseId: string, ids: Iterable<number>): void {
		const clauses = mask.clauses;
		for (let i = 0; i < clauses.length; i++) {
			const clause = clauses[i];
			if (clause.id !== clauseId || !clause.set) continue;
			let max = -1;
			for (const id of ids) if (id > max) max = id;
			// One word at least: a set of nothing selects no row.
			const words = new Uint32Array(max < 0 ? 1 : (max >> 5) + 1);
			for (const id of ids) if (id >= 0) words[id >> 5] |= 1 << (id & 31);
			const held = clause.words;
			if (clause.bounded && held && held.length === words.length) {
				let same = true;
				for (let w = 0; w < words.length; w++) {
					if (held[w] !== words[w]) {
						same = false;
						break;
					}
				}
				if (same) return;
			}
			clause.words = words;
			clause.wordsStale = true;
			clause.bounded = true;
			this.#invalidate(mask);
			return;
		}
	}

	/**
	 * Compute every mask that is not what it was last computed from, into
	 * `encoder`, in ONE compute pass; nothing when none is. Called once a
	 * frame, before the draws (the coordinator's compute work).
	 *
	 * A mask waits until each clause has bounds and its column's rows are on
	 * the GPU. Then all its clauses are dispatched in order, the first
	 * writing and the rest ANDing: a change to one clause's bounds computes
	 * the mask again from the first.
	 */
	encode(encoder: GPUCommandEncoder): void {
		const device = this.#host.device;
		if (!device) return;
		let pass: GPUComputePassEncoder | null = null;
		const list = this.#list;
		for (let m = 0; m < list.length; m++) {
			const mask = list[m];
			if (!mask.buffer || !this.#stale(mask)) continue;
			const groups = Math.ceil(Math.ceil(mask.rows / 32) / WORKGROUP);
			const clauses = mask.clauses;
			for (let i = 0; i < clauses.length; i++) {
				const clause = clauses[i];
				const column = clause.column.buffer!;
				if (clause.set) {
					this.#encodeSet(device, mask, clause, column, i === 0);
					clause.sentColumn = column;
					if (groups === 0) continue;
					pass ??= encoder.beginComputePass(this.#passDescriptor);
					pass.setPipeline(this.#ensureSetPipeline(device));
					pass.setBindGroup(0, clause.group);
					pass.dispatchWorkgroups(groups);
					continue;
				}
				if (!clause.group || clause.sentColumn !== column) {
					clause.group = device.createBindGroup({
						label: `table-mask ${clause.id}`,
						layout: this.#ensurePipeline(device).getBindGroupLayout(0),
						entries: [
							{ binding: 0, resource: { buffer: clause.uniform! } },
							{ binding: 1, resource: { buffer: column } },
							{ binding: 2, resource: { buffer: mask.buffer } }
						]
					});
				}
				if (
					clause.sentColumn === null ||
					clause.sentLo !== clause.lo ||
					clause.sentHi !== clause.hi
				) {
					this.#uniformF32[0] = clause.lo;
					this.#uniformF32[1] = clause.hi;
					this.#uniformU32[2] = mask.rows;
					this.#uniformU32[3] = i === 0 ? 1 : 0;
					device.queue.writeBuffer(clause.uniform!, 0, this.#uniformScratch);
				}
				clause.sentColumn = column;
				clause.sentLo = clause.lo;
				clause.sentHi = clause.hi;
				if (groups === 0) continue;
				pass ??= encoder.beginComputePass(this.#passDescriptor);
				pass.setPipeline(this.#ensurePipeline(device));
				pass.setBindGroup(0, clause.group);
				pass.dispatchWorkgroups(groups);
			}
			mask.version++;
			// Written once: a brush frame after the first writes no state.
			if (!mask.ready) mask.ready = true;
		}
		pass?.end();
	}

	/** Masks held, and their bytes on the GPU: for a test page's counts. */
	stats(): { masks: number; bytes: number } {
		let bytes = 0;
		for (let i = 0; i < this.#list.length; i++) bytes += this.#list[i].buffer?.size ?? 0;
		return { masks: this.#list.length, bytes };
	}

	/** Give up every mask: the coordinator is going. */
	destroy(): void {
		for (const mask of this.#list) {
			mask.holders = 0;
			mask.invalidators.length = 0;
			this.#drop(mask);
		}
		this.#list.length = 0;
		this.#masks.clear();
		this.#pipeline = null;
		this.#setPipeline = null;
		this.#module = null;
	}

	/**
	 * A set clause's part of `encode`: its bitset on the GPU (a buffer made or
	 * replaced when the words outgrow it, which takes a new bind group), the
	 * words when they changed, and its uniform.
	 */
	#encodeSet(
		device: GPUDevice,
		mask: TableMask,
		clause: MaskClause,
		column: GPUBuffer,
		first: boolean
	): void {
		const words = clause.words!;
		const needed = Math.max(4, words.length * 4);
		let rebind = !clause.group || clause.sentColumn !== column;
		if (!clause.members || clause.members.size < needed) {
			if (clause.members) this.#host.retire(clause.members);
			clause.members = device.createBuffer({
				label: `table-mask members ${clause.id}`,
				size: needed,
				usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
			});
			clause.wordsStale = true;
			rebind = true;
		}
		if (rebind) {
			clause.group = device.createBindGroup({
				label: `table-mask ${clause.id}`,
				layout: this.#ensureSetPipeline(device).getBindGroupLayout(0),
				entries: [
					{ binding: 1, resource: { buffer: column } },
					{ binding: 2, resource: { buffer: mask.buffer! } },
					{ binding: 3, resource: { buffer: clause.members } },
					{ binding: 4, resource: { buffer: clause.uniform! } }
				]
			});
		}
		if (clause.wordsStale || clause.sentColumn === null) {
			device.queue.writeBuffer(clause.members, 0, words as Uint32Array<ArrayBuffer>);
			this.#uniformU32[0] = words.length;
			this.#uniformU32[1] = 0;
			this.#uniformU32[2] = mask.rows;
			this.#uniformU32[3] = first ? 1 : 0;
			device.queue.writeBuffer(clause.uniform!, 0, this.#uniformScratch);
			clause.wordsStale = false;
		}
	}

	#make(key: TableMaskKey, rows: number, read: (expr: string) => ColumnRead): TableMask {
		const mask = new TableMask(key, rows);
		const device = this.#host.device;
		if (!device) {
			mask.error = 'no WebGPU device';
			return mask;
		}
		mask.buffer = device.createBuffer({
			label: `table-mask ${key.table}`,
			size: Math.max(4, Math.ceil(rows / 32) * 4),
			// COPY_SRC: a test reads a mask back to count its rows against the database's.
			usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
		});
		for (const { id, expr, kind } of key.clauses) {
			const column = this.#host.tableColumns.acquire(
				{ table: key.table, tableVersion: key.tableVersion, expr, order: key.order },
				read(expr)
			);
			mask.clauses.push({
				id,
				set: kind === 'set',
				column,
				lo: 0,
				hi: 0,
				bounded: false,
				words: null,
				wordsStale: false,
				members: null,
				uniform: device.createBuffer({
					label: `table-mask clause ${id}`,
					size: UNIFORM_BYTES,
					usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
				}),
				group: null,
				sentColumn: null,
				sentLo: 0,
				sentHi: 0
			});
			// Its rows landing is a reason to compute; its read failing, the
			// reason this mask never will be.
			void column.ready.then(() => {
				if (mask.holders === 0) return;
				if (column.error) mask.error = column.error;
				else this.#invalidate(mask);
			});
		}
		return mask;
	}

	/** Whether `mask` can be computed and is not what it was last computed from. */
	#stale(mask: TableMask): boolean {
		const clauses = mask.clauses;
		let stale = mask.version === 0;
		for (let i = 0; i < clauses.length; i++) {
			const clause = clauses[i];
			const column = clause.column.buffer;
			if (!clause.bounded || !column) return false;
			if (
				clause.sentColumn !== column ||
				(clause.set
					? clause.wordsStale
					: clause.sentLo !== clause.lo || clause.sentHi !== clause.hi)
			) {
				stale = true;
			}
		}
		return stale;
	}

	#invalidate(mask: TableMask): void {
		const invalidators = mask.invalidators;
		for (let i = 0; i < invalidators.length; i++) invalidators[i]();
	}

	#ensureModule(device: GPUDevice): GPUShaderModule {
		return (this.#module ??= device.createShaderModule({ label: 'table-mask', code: MASK_WGSL }));
	}

	#ensurePipeline(device: GPUDevice): GPUComputePipeline {
		return (this.#pipeline ??= device.createComputePipeline({
			label: 'table-mask',
			layout: 'auto',
			compute: { module: this.#ensureModule(device), entryPoint: 'writeMask' }
		}));
	}

	#ensureSetPipeline(device: GPUDevice): GPUComputePipeline {
		return (this.#setPipeline ??= device.createComputePipeline({
			label: 'table-mask set',
			layout: 'auto',
			compute: { module: this.#ensureModule(device), entryPoint: 'writeSetMask' }
		}));
	}

	#drop(mask: TableMask): void {
		for (const clause of mask.clauses) {
			this.#host.tableColumns.release(clause.column);
			if (clause.uniform) this.#host.retire(clause.uniform);
			clause.uniform = null;
			if (clause.members) this.#host.retire(clause.members);
			clause.members = null;
			clause.group = null;
		}
		mask.clauses.length = 0;
		if (mask.buffer) this.#host.retire(mask.buffer);
		mask.buffer = null;
		mask.ready = false;
	}
}
