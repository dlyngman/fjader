import { describe, it, expect, beforeAll } from 'vitest';
import { TableColumns } from './TableColumns.svelte';
import { TableMasks, type TableMaskKey } from './TableMasks.svelte';

/**
 * A mask is computed on the GPU from its clauses' columns and bounds: when
 * they are all there, in one pass a frame, a dispatch a clause, and not again
 * until one of them changes.
 */

beforeAll(() => {
	(globalThis as Record<string, unknown>).GPUBufferUsage ??= {
		COPY_SRC: 4,
		COPY_DST: 8,
		UNIFORM: 64,
		VERTEX: 32,
		STORAGE: 128
	};
});

interface FakeBuffer {
	label: string;
	size: number;
	usage: number;
}

function setup() {
	const made: FakeBuffer[] = [];
	const retired: FakeBuffer[] = [];
	/** Each uniform write: the clause's buffer label and what was written. */
	const uniforms: { label: string; lo: number; hi: number; rows: number; first: number }[] = [];
	/** Each write of a given clause's words: the byte offset and the words. */
	const given: { offset: number; words: number[] }[] = [];
	/** Each write of a set clause's bitset. */
	const members: { label: string; words: number[] }[] = [];
	/** Each compute pass of an encode: its dispatches, as [bind group label, workgroups]. */
	const passes: [string, number][][] = [];
	const device = {
		createBuffer(d: FakeBuffer) {
			const buffer = { ...d };
			made.push(buffer);
			return buffer;
		},
		createShaderModule: () => ({}),
		createComputePipeline: () => ({ getBindGroupLayout: () => ({}) }),
		createBindGroup: (d: { label: string; entries: { resource: { buffer: FakeBuffer } }[] }) => ({
			label: d.label,
			buffers: d.entries.map((e) => e.resource.buffer.label)
		}),
		queue: {
			writeBuffer(buffer: FakeBuffer, offset: number, data: ArrayBuffer | Float32Array) {
				if (buffer.label.startsWith('table-mask bits')) {
					given.push({ offset, words: Array.from(data as unknown as Uint32Array) });
				}
				if (buffer.label.startsWith('table-mask members')) {
					members.push({ label: buffer.label, words: Array.from(data as unknown as Uint32Array) });
				}
				if (buffer.usage & 64) {
					const bytes = data as ArrayBuffer;
					const f = new Float32Array(bytes.slice(0));
					const u = new Uint32Array(f.buffer);
					uniforms.push({ label: buffer.label, lo: f[0], hi: f[1], rows: u[2], first: u[3] });
				}
			}
		}
	};
	const host = {
		get device() {
			return device as never;
		},
		retire: (b: GPUBuffer) => retired.push(b as never),
		tableColumns: null as unknown as TableColumns
	};
	host.tableColumns = new TableColumns(host);
	const store = new TableMasks(host);
	const encoder = {
		beginComputePass() {
			const dispatches: [string, number][] = [];
			passes.push(dispatches);
			let group = '';
			return {
				setPipeline() {},
				setBindGroup(_i: number, g: { label: string }) {
					group = g.label;
				},
				dispatchWorkgroups(n: number) {
					dispatches.push([group, n]);
				},
				end() {}
			};
		}
	};
	/** One frame's compute: the passes it opened. */
	const frame = () => {
		passes.length = 0;
		uniforms.length = 0;
		store.encode(encoder as never);
		return passes.map((p) => [...p]);
	};
	return { store, host, made, retired, uniforms, members, given, frame };
}

const ROWS = 100000; // 3125 words, 49 workgroups of 64
const GROUPS = 49;

/** Column reads that finish when told to. */
function reads() {
	const finish: (() => void)[] = [];
	const fail: ((e: Error) => void)[] = [];
	let calls = 0;
	const read = () => () => {
		calls++;
		return new Promise<Float32Array[]>((res, rej) => {
			finish.push(() => res([new Float32Array(4)]));
			fail.push(rej);
		});
	};
	const settle = () => new Promise((r) => setTimeout(r, 0));
	return {
		read,
		calls: () => calls,
		async finishAll() {
			for (const f of finish.splice(0)) f();
			await settle();
		},
		async failAll(e: Error) {
			for (const f of fail.splice(0)) f(e);
			await settle();
		}
	};
}

const key = (...clauses: [id: string, expr: string][]): TableMaskKey => ({
	table: 't',
	tableVersion: 1,
	order: 'rowid',
	clauses: clauses.map(([id, expr]) => ({ id, expr }))
});

describe('a mask', () => {
	it('is computed once its clauses have bounds and their columns have landed', async () => {
		const { store, frame, uniforms } = setup();
		const r = reads();
		const mask = store.acquire(key(['brush', 'f32:"x"']), ROWS, r.read);
		expect(mask.ready).toBe(false);

		// Bounds, no column yet: nothing.
		store.setBounds(mask, 'brush', 1, 2);
		expect(frame()).toEqual([]);

		await r.finishAll();
		expect(frame()).toEqual([[['table-mask brush', GROUPS]]]);
		expect(uniforms).toEqual([
			{ label: 'table-mask clause brush', lo: 1, hi: 2, rows: ROWS, first: 1 }
		]);
		expect(mask.ready).toBe(true);
		expect(mask.version).toBe(1);
	});

	it('is ready once and stays so: a later computation moves only its count', async () => {
		const { store, frame } = setup();
		const r = reads();
		const mask = store.acquire(key(['brush', 'f32:"x"']), ROWS, r.read);
		store.setBounds(mask, 'brush', 1, 2);
		await r.finishAll();
		frame();
		store.setBounds(mask, 'brush', 1, 3);
		frame();
		expect(mask.ready).toBe(true);
		expect(mask.version).toBe(2);
		store.release(mask);
		expect(mask.ready).toBe(false);
	});

	it('waits for bounds too', async () => {
		const { store, frame } = setup();
		const r = reads();
		const mask = store.acquire(key(['brush', 'f32:"x"']), ROWS, r.read);
		await r.finishAll();
		expect(frame()).toEqual([]);
		store.setBounds(mask, 'brush', 0, 1);
		expect(frame()).toHaveLength(1);
	});

	it('dispatches nothing on a frame where nothing it reads changed', async () => {
		const { store, frame } = setup();
		const r = reads();
		const mask = store.acquire(key(['brush', 'f32:"x"']), ROWS, r.read);
		store.setBounds(mask, 'brush', 1, 2);
		await r.finishAll();
		frame();
		expect(frame()).toEqual([]);
		// The same bounds given again: a brush that did not move.
		store.setBounds(mask, 'brush', 1, 2);
		expect(frame()).toEqual([]);
		expect(mask.version).toBe(1);
	});

	it('runs a dispatch a clause in one pass: the first writes, the rest AND', async () => {
		const { store, frame, uniforms } = setup();
		const r = reads();
		const mask = store.acquire(key(['rect/y', 'f32:"y"'], ['rect/x', 'f32:"x"']), ROWS, r.read);
		store.setBounds(mask, 'rect/x', 0, 1);
		store.setBounds(mask, 'rect/y', 2, 3);
		await r.finishAll();
		// In the key's order (sorted by id), whatever order they were given in.
		expect(frame()).toEqual([
			[
				['table-mask rect/x', GROUPS],
				['table-mask rect/y', GROUPS]
			]
		]);
		expect(uniforms.map((u) => [u.label, u.lo, u.hi, u.first])).toEqual([
			['table-mask clause rect/x', 0, 1, 1],
			['table-mask clause rect/y', 2, 3, 0]
		]);
	});

	it('is computed again from its first clause when one clause moves', async () => {
		const { store, frame, uniforms } = setup();
		const r = reads();
		const mask = store.acquire(key(['a', 'f32:"x"'], ['b', 'f32:"y"']), ROWS, r.read);
		store.setBounds(mask, 'a', 0, 1);
		store.setBounds(mask, 'b', 2, 3);
		await r.finishAll();
		frame();

		store.setBounds(mask, 'b', 2, 4);
		expect(frame()).toEqual([
			[
				['table-mask a', GROUPS],
				['table-mask b', GROUPS]
			]
		]);
		// Only the bounds that moved are uploaded.
		expect(uniforms.map((u) => u.label)).toEqual(['table-mask clause b']);
		expect(mask.version).toBe(2);
	});

	it('of no rows is ready with nothing dispatched', async () => {
		const { store, frame } = setup();
		const r = reads();
		const mask = store.acquire(key(['brush', 'f32:"x"']), 0, r.read);
		store.setBounds(mask, 'brush', 0, 1);
		await r.finishAll();
		expect(frame()).toEqual([]);
		expect(mask.ready).toBe(true);
	});

	it('whose column cannot be read says why and is never computed', async () => {
		const { store, frame } = setup();
		const r = reads();
		const mask = store.acquire(key(['brush', 'f32:"x"']), ROWS, r.read);
		store.setBounds(mask, 'brush', 0, 1);
		await r.failAll(new Error('Conversion Error'));
		expect(mask.error).toBe('Conversion Error');
		expect(frame()).toEqual([]);
		expect(mask.ready).toBe(false);
	});
});

describe('a set clause', () => {
	const setKey = (...more: [string, string][]): TableMaskKey => ({
		table: 't',
		tableVersion: 1,
		order: 'rowid',
		clauses: [
			{ id: 'toggle', expr: 'id:carrier', kind: 'set' },
			...more.map(([id, expr]) => ({ id, expr }))
		]
	});

	it('waits for its members, then is one dispatch with its ids as bits', async () => {
		const { store, frame, uniforms, members } = setup();
		const r = reads();
		const mask = store.acquire(setKey(), ROWS, r.read);
		await r.finishAll();
		expect(frame()).toEqual([]);

		store.setMembers(mask, 'toggle', [0, 3, 33]);
		expect(frame()).toEqual([[['table-mask toggle', GROUPS]]]);
		// Bits 0 and 3 of the first word, bit 1 of the second.
		expect(members.at(-1)).toEqual({ label: 'table-mask members toggle', words: [0b1001, 0b10] });
		// The uniform: the words' count, the rows, first.
		expect(uniforms.at(-1)).toMatchObject({
			label: 'table-mask clause toggle',
			rows: ROWS,
			first: 1
		});
		expect(mask.ready).toBe(true);
	});

	it('is not computed again for the same ids, and is for others', async () => {
		const { store, frame } = setup();
		const r = reads();
		const mask = store.acquire(setKey(), ROWS, r.read);
		store.setMembers(mask, 'toggle', [1, 2]);
		await r.finishAll();
		frame();
		store.setMembers(mask, 'toggle', [2, 1]);
		expect(frame()).toEqual([]);
		store.setMembers(mask, 'toggle', [2]);
		expect(frame()).toHaveLength(1);
	});

	it('gets a larger bitset when a later selection has a larger id', async () => {
		const { store, frame, made, retired } = setup();
		const r = reads();
		const mask = store.acquire(setKey(), ROWS, r.read);
		store.setMembers(mask, 'toggle', [1]);
		await r.finishAll();
		frame();
		const first = made.filter((b) => b.label === 'table-mask members toggle');
		expect(first.map((b) => b.size)).toEqual([4]);

		store.setMembers(mask, 'toggle', [1, 200]);
		expect(frame()).toHaveLength(1);
		const all = made.filter((b) => b.label === 'table-mask members toggle');
		// Seven words for id 200; the first buffer retired, not destroyed.
		expect(all.map((b) => b.size)).toEqual([4, 28]);
		expect(retired).toContain(first[0]);

		// A smaller selection again keeps the larger buffer.
		store.setMembers(mask, 'toggle', [0]);
		frame();
		expect(made.filter((b) => b.label === 'table-mask members toggle')).toHaveLength(2);
	});

	it('of nothing selected is one empty word: no row passes', async () => {
		const { store, frame, members } = setup();
		const r = reads();
		const mask = store.acquire(setKey(), ROWS, r.read);
		store.setMembers(mask, 'toggle', []);
		await r.finishAll();
		expect(frame()).toHaveLength(1);
		expect(members.at(-1)!.words).toEqual([0]);
	});

	it("ANDs with an interval in the same pass, in the key's order", async () => {
		const { store, frame, uniforms } = setup();
		const r = reads();
		const mask = store.acquire(setKey(['brush', 'f32:"x"']), ROWS, r.read);
		store.setMembers(mask, 'toggle', [4]);
		store.setBounds(mask, 'brush', 0, 1);
		await r.finishAll();
		expect(frame()).toEqual([
			[
				['table-mask brush', GROUPS],
				['table-mask toggle', GROUPS]
			]
		]);
		expect(uniforms.map((u) => [u.label, u.first])).toEqual([
			['table-mask clause brush', 1],
			['table-mask clause toggle', 0]
		]);
	});

	it('is another mask than an interval on the same source and column', () => {
		const { store } = setup();
		const r = reads();
		const set = store.acquire(setKey(), ROWS, r.read);
		const interval = store.acquire(key(['toggle', 'id:carrier']), ROWS, r.read);
		expect(interval).not.toBe(set);
	});

	it('gives up its bitset with the mask', async () => {
		const { store, frame, retired } = setup();
		const r = reads();
		const mask = store.acquire(setKey(), ROWS, r.read);
		store.setMembers(mask, 'toggle', [1]);
		await r.finishAll();
		frame();
		store.release(mask);
		expect(retired.map((b) => b.label)).toContain('table-mask members toggle');
	});
});

describe('a clause given its bits by the database', () => {
	const settle = () => new Promise((r) => setTimeout(r, 0));
	/** A read of words that finishes when told to, and says whether it was stopped. */
	function bitsRead(...batches: number[][]) {
		let finish!: () => void;
		let fail!: (e: Error) => void;
		let signal: AbortSignal | null = null;
		let calls = 0;
		const done = new Promise<Uint32Array[]>((res, rej) => {
			finish = () => res(batches.map((b) => new Uint32Array(b)));
			fail = rej;
		});
		return {
			read: (s: AbortSignal) => (calls++, (signal = s), done),
			finish: async () => (finish(), await settle()),
			fail: async (e: Error) => (fail(e), await settle()),
			calls: () => calls,
			aborted: () => signal?.aborted ?? false
		};
	}
	const bitsKey = (...more: [string, string][]): TableMaskKey => ({
		table: 't',
		tableVersion: 1,
		order: 'rowid',
		clauses: [
			{ id: 'time', expr: 'sql:time', kind: 'bits' },
			...more.map(([id, expr]) => ({ id, expr }))
		]
	});
	const SMALL = 100; // 4 words, 1 workgroup

	it('waits for its words, written batch by batch at their word, then is one dispatch', async () => {
		const { store, frame, given } = setup();
		const r = reads();
		const mask = store.acquire(bitsKey(), SMALL, r.read);
		expect(frame()).toEqual([]);

		const words = bitsRead([1, 2, 3], [4]);
		store.setSql(mask, 'time', 'a BETWEEN 1 AND 2', words.read);
		expect(frame()).toEqual([]);
		await words.finish();
		expect(given).toEqual([
			{ offset: 0, words: [1, 2, 3] },
			{ offset: 12, words: [4] }
		]);
		expect(frame()).toEqual([[['table-mask time', 1]]]);
		expect(mask.ready).toBe(true);
		expect(frame()).toEqual([]);
	});

	it('reads once a change, whoever asks: the same SQL again does nothing', async () => {
		const { store } = setup();
		const r = reads();
		const mask = store.acquire(bitsKey(), SMALL, r.read);
		const first = bitsRead([1, 1, 1, 1]);
		const again = bitsRead([9, 9, 9, 9]);
		// Nine marks under one mask each hand the same clause over.
		store.setSql(mask, 'time', 'p', first.read);
		store.setSql(mask, 'time', 'p', again.read);
		store.setSql(mask, 'time', 'p', again.read);
		expect(first.calls()).toBe(1);
		expect(again.calls()).toBe(0);
	});

	it('stops the read in flight for another SQL, and an overtaken read changes nothing', async () => {
		const { store, frame, given } = setup();
		const r = reads();
		const mask = store.acquire(bitsKey(), SMALL, r.read);
		const old = bitsRead([1, 1, 1, 1]);
		const next = bitsRead([2, 2, 2, 2]);
		store.setSql(mask, 'time', 'p1', old.read);
		store.setSql(mask, 'time', 'p2', next.read);
		expect(old.aborted()).toBe(true);
		await next.finish();
		await old.finish();
		expect(given.map((g) => g.words)).toEqual([[2, 2, 2, 2]]);
		expect(frame()).toHaveLength(1);
	});

	it('keeps the words it has until the next ones land, then is computed again', async () => {
		const { store, frame } = setup();
		const r = reads();
		const mask = store.acquire(bitsKey(), SMALL, r.read);
		const first = bitsRead([1, 1, 1, 1]);
		store.setSql(mask, 'time', 'p1', first.read);
		await first.finish();
		frame();
		const next = bitsRead([2, 2, 2, 2]);
		store.setSql(mask, 'time', 'p2', next.read);
		// In flight: nothing to compute, and the mask stays ready.
		expect(frame()).toEqual([]);
		expect(mask.ready).toBe(true);
		await next.finish();
		expect(frame()).toHaveLength(1);
	});

	it('is pending from another SQL until its words land', async () => {
		const { store } = setup();
		const r = reads();
		const mask = store.acquire(bitsKey(), SMALL, r.read);
		for (const sql of ['p1', 'p2']) {
			const words = bitsRead([1, 1, 1, 1]);
			store.setSql(mask, 'time', sql, words.read);
			expect(mask.pending).toBe(true);
			await words.finish();
			expect(mask.pending).toBe(false);
		}
	});

	it('asks its holders for a frame when its words land', async () => {
		const { store } = setup();
		const r = reads();
		let asked = 0;
		const mask = store.acquire(bitsKey(), SMALL, r.read, () => asked++);
		const words = bitsRead([1, 1, 1, 1]);
		store.setSql(mask, 'time', 'p', words.read);
		expect(asked).toBe(0);
		await words.finish();
		expect(asked).toBe(1);
	});

	it('ANDs with an interval in one pass', async () => {
		const { store, frame, uniforms } = setup();
		const r = reads();
		const mask = store.acquire(bitsKey(['brush', 'f32:"x"']), SMALL, r.read);
		const words = bitsRead([1, 1, 1, 1]);
		store.setSql(mask, 'time', 'p', words.read);
		store.setBounds(mask, 'brush', 0, 1);
		await words.finish();
		await r.finishAll();
		expect(frame()).toEqual([
			[
				['table-mask brush', 1],
				['table-mask time', 1]
			]
		]);
		// In the key's order: the brush writes each word, the given bits AND in.
		expect(uniforms.map((u) => [u.label, u.first])).toEqual([
			['table-mask clause brush', 1],
			['table-mask clause time', 0]
		]);
	});

	it('says why when its read fails, and is not computed', async () => {
		const { store, frame } = setup();
		const r = reads();
		const mask = store.acquire(bitsKey(), SMALL, r.read);
		const words = bitsRead();
		store.setSql(mask, 'time', 'p', words.read);
		await words.fail(new Error('Binder Error: no such column'));
		expect(mask.error).toBe('Binder Error: no such column');
		expect(frame()).toEqual([]);
	});

	it('refuses more words than the table has', async () => {
		const { store } = setup();
		const r = reads();
		const mask = store.acquire(bitsKey(), SMALL, r.read);
		const words = bitsRead([1, 2, 3, 4, 5]);
		store.setSql(mask, 'time', 'p', words.read);
		await words.finish();
		expect(mask.error).toMatch(/5 words/);
	});

	it('stops its read and gives up its words with the mask', async () => {
		const { store, retired } = setup();
		const r = reads();
		const mask = store.acquire(bitsKey(), SMALL, r.read);
		const words = bitsRead([1, 1, 1, 1]);
		store.setSql(mask, 'time', 'p', words.read);
		store.release(mask);
		expect(words.aborted()).toBe(true);
		expect(retired.map((b) => b.label)).toContain('table-mask bits t');
	});

	describe("whose SQL is its key (a mark's own filter)", () => {
		const filterKey = (...more: [string, string][]): TableMaskKey => ({
			table: 't',
			tableVersion: 1,
			order: 'rowid',
			clauses: [
				{ id: 'filter', expr: 'sql:filter', kind: 'bits', sql: '"x" > 0' },
				...more.map(([id, expr]) => ({ id, expr }))
			]
		});

		it('is read when first asked for, with no setSql', async () => {
			const { store, frame } = setup();
			const r = reads();
			const words = bitsRead([1, 1, 1, 1]);
			const asked: string[] = [];
			const mask = store.acquire(filterKey(), SMALL, r.read, undefined, (sql) => {
				asked.push(sql);
				return words.read;
			});
			expect(asked).toEqual(['"x" > 0']);
			await words.finish();
			expect(frame()).toEqual([[['table-mask filter', 1]]]);
			expect(mask.ready).toBe(true);
		});

		it('keeps its words when a brush comes and goes: one read for the three masks', async () => {
			const { store, frame, given, retired } = setup();
			const r = reads();
			const words = bitsRead([1, 1, 1, 1]);
			let readsStarted = 0;
			const readBits = () => (readsStarted++, words.read);
			// The filter alone.
			const alone = store.acquire(filterKey(), SMALL, r.read, undefined, readBits);
			await words.finish();
			frame();
			// A brush starts: another mask, acquired before the first is let go of.
			const brushed = store.acquire(
				filterKey(['brush', 'f32:"x"']),
				SMALL,
				r.read,
				undefined,
				readBits
			);
			store.release(alone);
			store.setBounds(brushed, 'brush', 0, 1);
			await r.finishAll();
			expect(frame()).toHaveLength(1);
			// It clears: the filter alone again. Its bits are there and nothing
			// else will land or move, so acquiring it is what asks for the frame
			// it is computed in.
			let asked = 0;
			const ask = () => asked++;
			const again = store.acquire(filterKey(), SMALL, r.read, ask, readBits);
			expect(asked).toBe(1);
			store.release(brushed);
			expect(frame()).toHaveLength(1);
			// A second holder of the mask, now computed, asks for nothing.
			store.acquire(filterKey(), SMALL, r.read, ask, readBits);
			expect(asked).toBe(1);
			store.release(again, ask);

			expect(readsStarted).toBe(1);
			expect(given).toHaveLength(1);
			expect(retired.map((b) => b.label)).not.toContain('table-mask bits t');
			store.release(again, ask);
			expect(retired.map((b) => b.label)).toContain('table-mask bits t');
		});

		it('still being read when acquired asks for no frame until its words land', async () => {
			const { store } = setup();
			const r = reads();
			const words = bitsRead([1, 1, 1, 1]);
			let asked = 0;
			store.acquire(
				filterKey(),
				SMALL,
				r.read,
				() => asked++,
				() => words.read
			);
			expect(asked).toBe(0);
			await words.finish();
			expect(asked).toBe(1);
		});

		it('is another clause for another SQL, and for another table version', () => {
			const { store } = setup();
			const r = reads();
			let readsStarted = 0;
			const readBits = () => (readsStarted++, bitsRead([1]).read);
			const a = store.acquire(filterKey(), SMALL, r.read, undefined, readBits);
			const other = {
				...filterKey(),
				clauses: [{ id: 'filter', expr: 'sql:filter', kind: 'bits' as const, sql: '"x" > 1' }]
			};
			expect(store.acquire(other, SMALL, r.read, undefined, readBits)).not.toBe(a);
			expect(
				store.acquire({ ...filterKey(), tableVersion: 2 }, SMALL, r.read, undefined, readBits)
			).not.toBe(a);
			expect(readsStarted).toBe(3);
		});
	});
});

describe('the masks of a frame', () => {
	it('share one compute pass', async () => {
		const { store, frame } = setup();
		const r = reads();
		const a = store.acquire(key(['a', 'f32:"x"']), ROWS, r.read);
		const b = store.acquire(key(['b', 'f32:"y"']), ROWS, r.read);
		store.setBounds(a, 'a', 0, 1);
		store.setBounds(b, 'b', 0, 1);
		await r.finishAll();
		const passes = frame();
		expect(passes).toHaveLength(1);
		expect(passes[0]).toHaveLength(2);
	});
});

describe('who a mask is shared with', () => {
	it('every mark under the same set of clauses, in any order', () => {
		const { store } = setup();
		const r = reads();
		const a = store.acquire(key(['a', 'f32:"x"'], ['b', 'f32:"y"']), ROWS, r.read);
		expect(store.acquire(key(['b', 'f32:"y"'], ['a', 'f32:"x"']), ROWS, r.read)).toBe(a);
		// Another set (a chart its own brush does not filter), another table version.
		expect(store.acquire(key(['a', 'f32:"x"']), ROWS, r.read)).not.toBe(a);
		expect(
			store.acquire({ ...key(['a', 'f32:"x"'], ['b', 'f32:"y"']), tableVersion: 2 }, ROWS, r.read)
		).not.toBe(a);
		expect(store.stats().masks).toBe(3);
	});

	it("its clauses' columns are the table's: read once, shared with a mark that draws them", async () => {
		const { store, host } = setup();
		const r = reads();
		const drawn = host.tableColumns.acquire(
			{ table: 't', tableVersion: 1, expr: 'f32:"x"', order: 'rowid' },
			r.read()
		);
		store.acquire(key(['a', 'f32:"x"']), ROWS, r.read);
		store.acquire(key(['a', 'f32:"x"'], ['b', 'f32:"y"']), ROWS, r.read);
		// x once (three holders), y once.
		expect(r.calls()).toBe(2);
		expect(host.tableColumns.stats().columns).toBe(2);
		expect(drawn.holders).toBe(3);
	});
});

describe('asking for a frame', () => {
	it('is done when bounds move and when a column lands, not when bounds stay', async () => {
		const { store } = setup();
		const r = reads();
		let asked = 0;
		const invalidate = () => asked++;
		const mask = store.acquire(key(['brush', 'f32:"x"']), ROWS, r.read, invalidate);
		store.setBounds(mask, 'brush', 0, 1);
		expect(asked).toBe(1);
		store.setBounds(mask, 'brush', 0, 1);
		expect(asked).toBe(1);
		await r.finishAll();
		expect(asked).toBe(2);
		store.setBounds(mask, 'brush', 0, 2);
		expect(asked).toBe(3);

		// Let go: no more.
		store.release(mask, invalidate);
		store.setBounds(mask, 'brush', 0, 3);
		expect(asked).toBe(3);
	});
});

describe('letting go', () => {
	it('not while someone else holds it: the mark after it gets the same mask, its bits computed', async () => {
		const { store, frame } = setup();
		const r = reads();
		const key: TableMaskKey = {
			table: 't',
			tableVersion: 1,
			order: 'rowid',
			clauses: [{ id: 'year', expr: 'f32:"year"' }]
		};
		const mask = store.acquire(key, 100, r.read);
		store.setBounds(mask, 'year', 1, 1);
		expect(mask.hold()).toBe(true);
		store.release(mask);
		expect(mask.buffer).not.toBeNull();
		expect(store.acquire(key, 100, r.read)).toBe(mask);
		store.release(mask);
		mask.release();
		expect(mask.buffer).toBeNull();
		expect(mask.hold()).toBe(false);
		expect(frame()).toEqual([]);
	});

	it('at the last holder retires the mask and its uniforms and releases its columns', async () => {
		const { store, host, retired, made } = setup();
		const r = reads();
		const mask = store.acquire(key(['a', 'f32:"x"'], ['b', 'f32:"y"']), ROWS, r.read);
		store.acquire(key(['a', 'f32:"x"'], ['b', 'f32:"y"']), ROWS, r.read);
		await r.finishAll();

		store.release(mask);
		expect(retired).toHaveLength(0);
		store.release(mask);
		// The mask, two uniforms, two columns.
		expect(retired).toHaveLength(5);
		expect(mask.buffer).toBeNull();
		expect(store.stats()).toEqual({ masks: 0, bytes: 0 });
		expect(host.tableColumns.stats().columns).toBe(0);
		// One word a 32 rows, and readable back for a count.
		const maskBuffer = made.find((b) => b.label === 'table-mask t')!;
		expect(maskBuffer.size).toBe(Math.ceil(ROWS / 32) * 4);
		expect(maskBuffer.usage).toBe(128 | 4);
	});

	it('of everything, when the store is destroyed', async () => {
		const { store, host, frame } = setup();
		const r = reads();
		const mask = store.acquire(key(['a', 'f32:"x"']), ROWS, r.read);
		store.setBounds(mask, 'a', 0, 1);
		await r.finishAll();
		store.destroy();
		expect(mask.buffer).toBeNull();
		expect(host.tableColumns.stats().columns).toBe(0);
		expect(frame()).toEqual([]);
	});
});
