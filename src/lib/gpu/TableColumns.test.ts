import { describe, it, expect, beforeAll } from 'vitest';
import { TableColumns, type ColumnRead, type TableColumnKey } from './TableColumns.svelte';

/**
 * A table's column is on the GPU once, whoever draws it: read by the first
 * mark to ask, shared by the rest, given up when the last lets go, and never
 * a column of an older table version.
 */

beforeAll(() => {
	(globalThis as Record<string, unknown>).GPUBufferUsage ??= {
		COPY_SRC: 4,
		COPY_DST: 8,
		VERTEX: 32,
		STORAGE: 128
	};
});

function setup(device = true) {
	const writes: { buffer: FakeBuffer; offset: number; rows: number[] }[] = [];
	const made: FakeBuffer[] = [];
	const retired: FakeBuffer[] = [];
	interface FakeBuffer {
		label: string;
		size: number;
		usage: number;
	}
	const gpu = {
		createBuffer(d: { label: string; size: number; usage: number }) {
			const buffer = { ...d };
			made.push(buffer);
			return buffer;
		},
		queue: {
			writeBuffer(buffer: FakeBuffer, offset: number, data: Float32Array) {
				writes.push({ buffer, offset, rows: Array.from(data) });
			}
		}
	};
	const store = new TableColumns({
		get device() {
			return (device ? gpu : null) as never;
		},
		retire: (b) => retired.push(b as never)
	});
	return { store, writes, made, retired };
}

const key = (over: Partial<TableColumnKey> = {}): TableColumnKey => ({
	table: 't',
	tableVersion: 1,
	expr: 'f32:"x"',
	order: 'rowid',
	...over
});

/** A read that counts its calls and finishes when told to. */
function reader(...batches: number[][]) {
	let calls = 0;
	let finish!: () => void;
	let fail!: (e: Error) => void;
	let signal: AbortSignal | null = null;
	const done = new Promise<Float32Array[]>((res, rej) => {
		finish = () => res(batches.map((b) => new Float32Array(b)));
		fail = rej;
	});
	const read: ColumnRead = (s) => {
		calls++;
		signal = s;
		return done;
	};
	return { read, finish, fail, calls: () => calls, signal: () => signal };
}

describe('a resident column', () => {
	it('is written batch by batch at its row offset, into one buffer of its rows', async () => {
		const { store, writes, made } = setup();
		const r = reader([1, 2, 3], [4, 5]);
		const column = store.acquire(key(), r.read);
		expect(column.buffer).toBeNull();
		r.finish();
		await column.ready;

		expect(made).toHaveLength(1);
		expect(made[0].size).toBe(5 * 4);
		expect(made[0].usage).toBe(128 | 32 | 8 | 4);
		expect(writes.map((w) => [w.offset, w.rows])).toEqual([
			[0, [1, 2, 3]],
			[12, [4, 5]]
		]);
		expect(column.buffer).toBe(made[0]);
		expect(column.length).toBe(5);
		expect(column.version).toBe(1);
	});

	it('is read once, whoever asks: in flight or done', async () => {
		const { store, made } = setup();
		const r = reader([1, 2]);
		const other = reader([9]);
		const a = store.acquire(key(), r.read);
		const b = store.acquire(key(), other.read);
		expect(b).toBe(a);
		r.finish();
		await a.ready;
		const c = store.acquire(key(), other.read);
		expect(c).toBe(a);
		expect(r.calls()).toBe(1);
		expect(other.calls()).toBe(0);
		expect(made).toHaveLength(1);
	});

	it('is given up when its last holder lets go, not before', async () => {
		const { store, made, retired } = setup();
		const r = reader([1, 2]);
		const a = store.acquire(key(), r.read);
		store.acquire(key(), r.read);
		r.finish();
		await a.ready;

		store.release(a);
		expect(retired).toHaveLength(0);
		expect(a.buffer).toBe(made[0]);

		store.release(a);
		// Retired, not destroyed: a frame already recorded may read it.
		expect(retired).toEqual([made[0]]);
		expect(a.buffer).toBeNull();
		expect(store.stats()).toEqual({ columns: 0, bytes: 0 });

		// One release too many does nothing.
		store.release(a);
		expect(retired).toHaveLength(1);
	});

	it('is read again by the next mark to ask after that', async () => {
		const { store, made } = setup();
		const first = reader([1]);
		const a = store.acquire(key(), first.read);
		first.finish();
		await a.ready;
		store.release(a);

		const second = reader([1]);
		const b = store.acquire(key(), second.read);
		expect(b).not.toBe(a);
		second.finish();
		await b.ready;
		expect(second.calls()).toBe(1);
		expect(made).toHaveLength(2);
	});

	it('of another table version, expression or table is another column', async () => {
		const { store } = setup();
		const r = reader([1]);
		const a = store.acquire(key(), r.read);
		expect(store.acquire(key({ tableVersion: 2 }), r.read)).not.toBe(a);
		expect(store.acquire(key({ expr: 'id:"x"' }), r.read)).not.toBe(a);
		expect(store.acquire(key({ table: 'u' }), r.read)).not.toBe(a);
		expect(store.stats().columns).toBe(4);
	});

	it('let go of while it is read makes no buffer, and stops the read', async () => {
		const { store, made, retired } = setup();
		const r = reader([1, 2]);
		const a = store.acquire(key(), r.read);
		store.release(a);
		expect(r.signal()!.aborted).toBe(true);
		r.finish();
		await a.ready;
		expect(made).toHaveLength(0);
		expect(retired).toHaveLength(0);
		expect(a.error).toBeNull();
	});

	it('whose read fails says why, and does not reject', async () => {
		const { store, made } = setup();
		const r = reader();
		const a = store.acquire(key(), r.read);
		r.fail(new Error('Binder Error: no such column'));
		await a.ready;
		expect(a.error).toBe('Binder Error: no such column');
		expect(a.buffer).toBeNull();
		expect(a.version).toBe(1);
		expect(made).toHaveLength(0);
	});

	it('with no rows is a buffer all the same: a binding needs one', async () => {
		const { store, made, writes } = setup();
		const r = reader();
		const a = store.acquire(key(), r.read);
		r.finish();
		await a.ready;
		expect(made[0].size).toBe(4);
		expect(writes).toHaveLength(0);
		expect(a.length).toBe(0);
	});

	it('with no device fails, said as an error', async () => {
		const { store } = setup(false);
		const r = reader([1]);
		const a = store.acquire(key(), r.read);
		r.finish();
		await a.ready;
		expect(a.error).toMatch(/device/);
	});
});

describe('a column retained', () => {
	it('outlives the mark that acquired it, and goes with the last release', async () => {
		const { store, retired } = setup();
		const r = reader([1, 2]);
		const column = store.acquire(key(), r.read);
		r.finish();
		await column.ready;
		expect(store.retain(column)).toBe(true);
		// The mark's lifecycle is replaced: it lets go, the driver still holds.
		store.release(column);
		expect(column.buffer).not.toBeNull();
		expect(retired).toEqual([]);
		// A new mark asks for it again: the same column, no read.
		const again = store.acquire(key(), reader([9]).read);
		expect(again).toBe(column);
		store.release(again);
		store.release(column);
		expect(column.buffer).toBeNull();
		expect(retired).toHaveLength(1);
		expect(store.stats().columns).toBe(0);
	});

	it('is refused once the store has let it go: no hold on a dropped column', async () => {
		const { store, retired } = setup();
		const r = reader([1]);
		const column = store.acquire(key(), r.read);
		r.finish();
		await column.ready;
		store.release(column);
		expect(store.retain(column)).toBe(false);
		expect(column.holders).toBe(0);
		// A new column of the same key is another object; the old one stays let go.
		const fresh = store.acquire(key(), reader([2]).read);
		expect(fresh).not.toBe(column);
		expect(store.retain(column)).toBe(false);
		expect(fresh.holders).toBe(1);
		expect(retired).toHaveLength(1);
	});
});

describe('the store', () => {
	it('counts its columns and their bytes', async () => {
		const { store } = setup();
		const r = reader([1, 2, 3]);
		const a = store.acquire(key(), r.read);
		const b = store.acquire(key({ expr: 'f32:"y"' }), r.read);
		r.finish();
		await Promise.all([a.ready, b.ready]);
		expect(store.stats()).toEqual({ columns: 2, bytes: 24 });
	});

	it('gives up every column when it is destroyed', async () => {
		const { store, retired } = setup();
		const done = reader([1]);
		const pending = reader([1]);
		const a = store.acquire(key(), done.read);
		const b = store.acquire(key({ expr: 'f32:"y"' }), pending.read);
		done.finish();
		await a.ready;
		store.destroy();
		expect(retired).toHaveLength(1);
		expect(pending.signal()!.aborted).toBe(true);
		pending.finish();
		await b.ready;
		expect(b.buffer).toBeNull();
		expect(store.stats().columns).toBe(0);
	});
});
