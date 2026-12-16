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
 * A third kind of clause is GIVEN its bits: a predicate only the database can
 * evaluate (a mark's own `filter()`, a time brush, a hand-written clause),
 * read as the mask's words (`QueryEngine.readTableMask`) and ANDed in word for
 * word. The store runs that read, ONE a clause whoever the marks under the
 * mask are, and the latest SQL wins. A clause whose SQL is in its key (a
 * mark's own filter) has its bits by `(table, tableVersion, sql)`, apart from
 * any mask: a brush coming and going changes the mask and not those bits, and
 * marks with the same filter share them.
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
	/**
	 * An interval on the column's values (the default), a set of its ids, or
	 * bits the database gives (`expr` then only names the clause).
	 */
	readonly kind?: 'interval' | 'set' | 'bits';
	/**
	 * For `bits`: the predicate, when it is part of what the clause IS (a
	 * mark's own filter). Its bits are then shared by every mask naming the
	 * same SQL on the table, and read when the first asks. Left out: the
	 * predicate changes under the clause (a selection), given by `setSql`.
	 */
	readonly sql?: string;
}

/** A given clause's words as they are read: u32 batches, in word order. */
export type BitsRead = (signal: AbortSignal) => Promise<Uint32Array[]>;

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

// Bits the database gave: the mask's own words, a predicate already evaluated.
struct GivenClause {
	_pad0: u32,
	_pad1: u32,
	rows: u32,
	first: u32,
};
@group(0) @binding(5) var<storage, read> given: array<u32>;
@group(0) @binding(6) var<uniform> givenClause: GivenClause;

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

@compute @workgroup_size(${WORKGROUP})
fn writeGivenMask(@builtin(global_invocation_id) id: vec3u) {
	let word = id.x;
	if (word * 32u >= givenClause.rows) { return; }
	// The last word's bits past the table are 0 as read: no row put them there.
	let bits = given[word];
	if (givenClause.first != 0u) { mask[word] = bits; } else { mask[word] = mask[word] & bits; }
}
`;

const keyOf = (k: TableMaskKey): string =>
	`${k.table}\u0000${k.tableVersion}\u0000${k.order}\u0000` +
	k.clauses
		.map((c) => `${c.id}\u0001${c.kind ?? 'interval'}\u0001${c.expr}\u0001${c.sql ?? ''}`)
		.join('\u0000');

/**
 * A given clause's words on the GPU, and the read that fills them. One a
 * clause; or, for a predicate that is in the key, one a `(table,
 * tableVersion, sql)`, shared and counted.
 */
class TableBits {
	buffer: GPUBuffer | null = null;
	/** Bumped when a read's words are on the GPU. */
	version = 0;
	ready = false;
	error: string | null = null;
	/** The SQL the buffer holds, or is being read for. */
	sql: string | null = null;
	/** The SQL whose words the buffer holds. */
	landedSql: string | null = null;
	/** The read in flight: aborted by its successor and when let go of. */
	abort: AbortController | null = null;
	/** Numbers reads, so one overtaken changes nothing when it settles. */
	token = 0;
	/** Masks that AND these bits in: told when they change. */
	readonly users: TableMask[] = [];
	/** For shared bits: holders, and the key they are kept under. */
	holders = 0;
	shared: string | null = null;
}

interface MaskClause {
	readonly id: string;
	readonly set: boolean;
	/** The column an interval or a set reads; null for given bits. */
	readonly column: TableColumn | null;
	/** Given bits, or null. */
	readonly bits: TableBits | null;
	/** The bits' version the last dispatch read; -1 before any. */
	sentBits: number;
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

	#store: Pick<TableMasks, 'retain' | 'release'>;

	constructor(key: TableMaskKey, rows: number, store: Pick<TableMasks, 'retain' | 'release'>) {
		this.key = key;
		this.rows = rows;
		this.#store = store;
	}

	/** One more holder, through its store (TableMasks.retain). Pair with `release`. */
	hold(): boolean {
		return this.#store.retain(this);
	}

	release(): void {
		this.#store.release(this);
	}

	/**
	 * Whether its bits are still those of an earlier selection: a clause's
	 * words are being read from the database for another predicate. Plain, read
	 * in the frame. A mark may draw the old selection meanwhile; what rests on
	 * something being true of the new one (one row an entity) must wait.
	 */
	get pending(): boolean {
		const clauses = this.clauses;
		for (let i = 0; i < clauses.length; i++) {
			const bits = clauses[i].bits;
			if (bits && bits.sql !== bits.landedSql) return true;
		}
		return false;
	}
}

export class TableMasks {
	/** Moves with any mask's bits: what a pan image of a masked layer depends on (GPUCoordinator). */
	writes = 0;
	#host: TableMasksHost;
	#masks = new Map<string, TableMask>();
	/** The masks as a list, for the frame's walk: no iterator a frame. */
	#list: TableMask[] = [];
	#pipeline: GPUComputePipeline | null = null;
	#setPipeline: GPUComputePipeline | null = null;
	#givenPipeline: GPUComputePipeline | null = null;
	/** Bits whose SQL is in their clause's key, by table, version and SQL. */
	#sharedBits = new Map<string, TableBits>();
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
	 * with `release`, with the same `invalidate`. `readBits` says how a `bits`
	 * clause with its SQL in the key is read, when nobody holds those bits yet.
	 */
	acquire(
		key: TableMaskKey,
		rows: number,
		read: (expr: string) => ColumnRead,
		invalidate?: () => void,
		readBits?: (sql: string) => BitsRead
	): TableMask {
		const sorted: TableMaskKey = {
			...key,
			clauses: [...key.clauses].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
		};
		const id = keyOf(sorted);
		let mask = this.#masks.get(id);
		if (!mask) {
			mask = this.#make(sorted, rows, read, readBits);
			this.#masks.set(id, mask);
			this.#list.push(mask);
		}
		mask.holders++;
		if (invalidate) mask.invalidators.push(invalidate);
		// A mask that can be computed as it is acquired has nobody else to ask
		// for its frame: one whose only clauses are shared bits already read
		// (a filter alone again, after a brush cleared) gets no bounds, no
		// members and no landing read.
		if (!mask.ready && this.#stale(mask)) invalidate?.();
		return mask;
	}

	/**
	 * One more holder of a mask already held: one who keeps it, and the columns
	 * it reads, past the mark that acquired it (a driver whose mark's lifecycle
	 * is replaced). False, and nothing held, for one given up.
	 */
	retain(mask: TableMask): boolean {
		if (mask.holders === 0) return false;
		mask.holders++;
		return true;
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
	 * The predicate of a `bits` clause that has none in its key (a selection
	 * the GPU cannot evaluate), and how its words are read. Called by every
	 * mark under the mask when the clause changes: the same SQL again does
	 * nothing, so ONE read runs a change, whoever asks first. Another SQL
	 * stops the read in flight; until the new words land the mask keeps the
	 * ones it has.
	 */
	setSql(mask: TableMask, clauseId: string, sql: string, read: BitsRead): void {
		const clauses = mask.clauses;
		for (let i = 0; i < clauses.length; i++) {
			const bits = clauses[i].bits;
			if (clauses[i].id !== clauseId || !bits || bits.shared !== null) continue;
			if (bits.sql === sql) return;
			bits.sql = sql;
			this.#readBits(bits, read);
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
				if (clause.bits) {
					this.#encodeGiven(device, mask, clause, clause.bits, i === 0);
					if (groups === 0) continue;
					pass ??= encoder.beginComputePass(this.#passDescriptor);
					pass.setPipeline(this.#ensureGivenPipeline(device));
					pass.setBindGroup(0, clause.group);
					pass.dispatchWorkgroups(groups);
					continue;
				}
				const column = clause.column!.buffer!;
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
			this.writes++;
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
		this.#givenPipeline = null;
		this.#module = null;
		this.#sharedBits.clear();
	}

	/** A given clause's part of `encode`: its bind group and uniform, made once. */
	#encodeGiven(
		device: GPUDevice,
		mask: TableMask,
		clause: MaskClause,
		bits: TableBits,
		first: boolean
	): void {
		if (!clause.group) {
			clause.group = device.createBindGroup({
				label: `table-mask ${clause.id}`,
				layout: this.#ensureGivenPipeline(device).getBindGroupLayout(0),
				entries: [
					{ binding: 2, resource: { buffer: mask.buffer! } },
					{ binding: 5, resource: { buffer: bits.buffer! } },
					{ binding: 6, resource: { buffer: clause.uniform! } }
				]
			});
			this.#uniformU32[0] = 0;
			this.#uniformU32[1] = 0;
			this.#uniformU32[2] = mask.rows;
			this.#uniformU32[3] = first ? 1 : 0;
			device.queue.writeBuffer(clause.uniform!, 0, this.#uniformScratch);
		}
		clause.sentBits = bits.version;
	}

	/** Bits for a clause: its own, or the shared ones for `sql`, read when first asked for. */
	#bitsFor(
		device: GPUDevice,
		key: TableMaskKey,
		rows: number,
		sql: string | undefined,
		readBits: ((sql: string) => BitsRead) | undefined
	): TableBits {
		const shared = sql === undefined ? null : `${key.table}\u0000${key.tableVersion}\u0000${sql}`;
		let bits = shared === null ? undefined : this.#sharedBits.get(shared);
		if (!bits) {
			bits = new TableBits();
			bits.buffer = device.createBuffer({
				label: `table-mask bits ${key.table}`,
				size: Math.max(4, Math.ceil(rows / 32) * 4),
				usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
			});
			if (shared !== null) {
				bits.shared = shared;
				bits.sql = sql!;
				this.#sharedBits.set(shared, bits);
				if (readBits) this.#readBits(bits, readBits(sql!));
				else bits.error = 'no read was given for a clause from the database';
			}
		}
		bits.holders++;
		return bits;
	}

	/** Read a given clause's words, in place of any read in flight. */
	#readBits(bits: TableBits, read: BitsRead): void {
		bits.abort?.abort();
		const abort = new AbortController();
		bits.abort = abort;
		const token = ++bits.token;
		read(abort.signal).then(
			(batches) => {
				const device = this.#host.device;
				// Overtaken, or let go of while it was read.
				if (bits.token !== token || !bits.buffer || !device) return;
				let words = 0;
				for (const batch of batches) words += batch.length;
				if (words * 4 > bits.buffer.size) {
					this.#failBits(bits, `a mask of ${words} words was read for ${bits.buffer.size / 4}`);
					return;
				}
				let word = 0;
				for (const batch of batches) {
					device.queue.writeBuffer(bits.buffer, word * 4, batch as Uint32Array<ArrayBuffer>);
					word += batch.length;
				}
				bits.version++;
				this.writes++;
				bits.landedSql = bits.sql;
				bits.ready = true;
				bits.error = null;
				for (let i = 0; i < bits.users.length; i++) this.#invalidate(bits.users[i]);
			},
			(error) => {
				if (bits.token !== token || abort.signal.aborted) return;
				this.#failBits(bits, error instanceof Error ? error.message : String(error));
			}
		);
	}

	#failBits(bits: TableBits, why: string): void {
		bits.error = why;
		for (let i = 0; i < bits.users.length; i++) bits.users[i].error = why;
	}

	/** One mask lets go of a given clause's bits: its own go, shared ones at their last holder. */
	#releaseBits(bits: TableBits, mask: TableMask): void {
		const at = bits.users.indexOf(mask);
		if (at !== -1) bits.users.splice(at, 1);
		if (--bits.holders > 0) return;
		if (bits.shared !== null) this.#sharedBits.delete(bits.shared);
		bits.abort?.abort();
		bits.token++;
		if (bits.buffer) this.#host.retire(bits.buffer);
		bits.buffer = null;
		bits.ready = false;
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

	#make(
		key: TableMaskKey,
		rows: number,
		read: (expr: string) => ColumnRead,
		readBits: ((sql: string) => BitsRead) | undefined
	): TableMask {
		const mask = new TableMask(key, rows, this);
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
		for (const { id, expr, kind, sql } of key.clauses) {
			const bits = kind === 'bits' ? this.#bitsFor(device, key, rows, sql, readBits) : null;
			const column = bits
				? null
				: this.#host.tableColumns.acquire(
						{ table: key.table, tableVersion: key.tableVersion, expr, order: key.order },
						read(expr)
					);
			if (bits) {
				bits.users.push(mask);
				if (bits.error) mask.error = bits.error;
			}
			mask.clauses.push({
				id,
				set: kind === 'set',
				column,
				bits,
				sentBits: -1,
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
			// reason this mask never will be. (Given bits say so themselves.)
			if (!column) continue;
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
			if (clause.bits) {
				if (!clause.bits.ready) return false;
				if (clause.sentBits !== clause.bits.version) stale = true;
				continue;
			}
			const column = clause.column!.buffer;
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

	#ensureGivenPipeline(device: GPUDevice): GPUComputePipeline {
		return (this.#givenPipeline ??= device.createComputePipeline({
			label: 'table-mask given',
			layout: 'auto',
			compute: { module: this.#ensureModule(device), entryPoint: 'writeGivenMask' }
		}));
	}

	#drop(mask: TableMask): void {
		for (const clause of mask.clauses) {
			if (clause.column) this.#host.tableColumns.release(clause.column);
			if (clause.bits) this.#releaseBits(clause.bits, mask);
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
