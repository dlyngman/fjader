/**
 * Two marks asking the same SQL share one query: the first caller's promise is
 * in the cache while it runs, and the second is handed it. Cancelling the
 * first (its mark unmounts: handle.destroy) must not cost the second its
 * result.
 *
 * On the main connection a sent statement cannot be interrupted, so the shared
 * promise settles whatever the first caller does. A sliced lane does cancel,
 * and its promise rejects with an AbortError.
 */
import { describe, it, expect } from 'vitest';
import { QueryEngine } from './QueryEngine';
import type { DuckDBConnection } from './QueryEngine';

async function ipc() {
	const { tableToIPC, tableFromArrays } = await import('@uwdata/flechette');
	return tableToIPC(tableFromArrays({ a: [1] }), { format: 'stream' })!;
}

const SQL = 'SELECT a FROM flights';

describe('a shared in-flight query, cancelled by one of its callers', () => {
	it('on the main connection: the other caller still gets the result', async () => {
		let finish!: () => void;
		const sent: string[] = [];
		const conn: DuckDBConnection = {
			async query(sql: string) {
				sent.push(sql);
				await new Promise<void>((r) => (finish = r));
				return { numRows: 1, get: () => ({ a: 1 }) } as never;
			},
			async close() {}
		};
		const engine = new QueryEngine(conn);

		const first = engine.query(SQL, { callerId: 'mark-1' });
		first.catch(() => {});
		await new Promise((r) => setTimeout(r, 0));
		const second = engine.query(SQL, { callerId: 'mark-2' });
		await new Promise((r) => setTimeout(r, 0));
		// One statement for the two of them.
		expect(sent).toEqual([SQL]);

		engine.cancel('mark-1');
		finish();

		await expect(first).rejects.toThrow('superseded');
		expect((await second).numRows).toBe(1);
	});

	/** A connection whose reads go to a lane that cancels as SlicedLane does. */
	function laneConnection() {
		const sent: string[] = [];
		const cancelled: string[] = [];
		const conn: DuckDBConnection = {
			async query() {
				return { numRows: 0, get: () => undefined } as never;
			},
			async queryIPC(sql: string) {
				sent.push(`main ${sql}`);
				return ipc();
			},
			async exec() {},
			async close() {},
			openSlicedLane: async () => ({
				// A statement aborted while it runs is cancelled in the worker and
				// rejects with an AbortError.
				query(sql: string, signal?: AbortSignal) {
					sent.push(`lane ${sql}`);
					return new Promise((resolve, reject) => {
						const timer = setTimeout(
							async () => resolve({ ipc: [await ipc()], polls: 3, execMs: 30 }),
							20
						);
						signal?.addEventListener('abort', () => {
							clearTimeout(timer);
							cancelled.push(sql);
							reject(new DOMException('Statement aborted', 'AbortError'));
						});
					});
				},
				async exec() {
					return { polls: 0 };
				},
				async close() {}
			})
		};
		return { conn, sent, cancelled };
	}
	const read = (callerId: string) => ({ callerId, source: 'flights', data: true });

	it('on a sliced lane: the other caller still gets the result', async () => {
		const { conn, sent, cancelled } = laneConnection();
		const engine = new QueryEngine(conn);

		const first = engine.query(SQL, read('mark-1'));
		first.catch(() => {});
		await new Promise((r) => setTimeout(r, 0));
		const second = engine.query(SQL, read('mark-2'));
		await new Promise((r) => setTimeout(r, 0));
		expect(sent).toEqual([`lane ${SQL}`]);

		engine.cancel('mark-1');

		await expect(first).rejects.toMatchObject({ name: 'AbortError' });
		expect((await second).numRows).toBe(1);
		// The statement ran to its end, once.
		expect(cancelled).toEqual([]);
		expect(sent).toEqual([`lane ${SQL}`]);
		// And its result stays in the cache: a third caller sends nothing.
		expect((await engine.query(SQL, read('mark-3'))).numRows).toBe(1);
		expect(sent).toEqual([`lane ${SQL}`]);
	});

	it('on a sliced lane: asked for right after the cancel, it is sent anew', async () => {
		const { conn, sent, cancelled } = laneConnection();
		const engine = new QueryEngine(conn);

		const first = engine.query(SQL, read('mark-1'));
		first.catch(() => {});
		await new Promise((r) => setTimeout(r, 0));
		engine.cancel('mark-1');
		// In the same tick: the cancelled statement has not rejected yet.
		const second = engine.query(SQL, read('mark-2'));
		const third = engine.query(SQL, read('mark-3'));

		await expect(first).rejects.toMatchObject({ name: 'AbortError' });
		expect((await second).numRows).toBe(1);
		expect((await third).numRows).toBe(1);
		expect(cancelled).toEqual([SQL]);
		// Once for the two of them, and the cancelled run's end takes nothing of
		// theirs out of the cache.
		expect(sent).toEqual([`lane ${SQL}`, `lane ${SQL}`]);
		await engine.query(SQL, read('mark-4'));
		expect(sent).toHaveLength(2);
	});

	it('on a sliced lane, with no caller id: a signal aborted leaves nothing to join', async () => {
		const { conn, sent } = laneConnection();
		const engine = new QueryEngine(conn);
		const ask = { cache: true, source: 'flights', data: true };

		const stop = new AbortController();
		const first = engine.query(SQL, { ...ask, signal: stop.signal });
		first.catch(() => {});
		await new Promise((r) => setTimeout(r, 0));
		stop.abort();
		const second = engine.query(SQL, ask);

		await expect(first).rejects.toMatchObject({ name: 'AbortError' });
		expect((await second).numRows).toBe(1);
		expect(sent).toHaveLength(2);
	});

	it('on the main connection: asked for after the cancel, it joins what still runs', async () => {
		let finish!: () => void;
		const sent: string[] = [];
		const conn: DuckDBConnection = {
			async query(sql: string) {
				sent.push(sql);
				await new Promise<void>((r) => (finish = r));
				return { numRows: 1, get: () => ({ a: 1 }) } as never;
			},
			async close() {}
		};
		const engine = new QueryEngine(conn);

		const first = engine.query(SQL, { callerId: 'mark-1' });
		first.catch(() => {});
		await new Promise((r) => setTimeout(r, 0));
		engine.cancel('mark-1');
		const second = engine.query(SQL, { callerId: 'mark-1' });
		await new Promise((r) => setTimeout(r, 0));
		finish();

		await expect(first).rejects.toThrow('superseded');
		expect((await second).numRows).toBe(1);
		// A statement sent there runs to its end: a second one would be wasted.
		expect(sent).toEqual([SQL]);
	});

	it('a failing query that is not cached leaves another caller’s cached result alone', async () => {
		let fail = false;
		const sent: string[] = [];
		const conn: DuckDBConnection = {
			async query(sql: string) {
				sent.push(sql);
				if (fail) throw new Error('boom');
				return { numRows: 1, get: () => ({ a: 1 }) } as never;
			},
			async close() {}
		};
		const engine = new QueryEngine(conn);
		await engine.query(SQL, { callerId: 'mark-1' });

		fail = true;
		await expect(engine.query(SQL, { callerId: 'mark-2', cache: false })).rejects.toThrow('boom');
		fail = false;

		await engine.query(SQL, { callerId: 'mark-3' });
		// mark-1's and mark-2's; mark-3 read the cache.
		expect(sent).toEqual([SQL, SQL]);
	});

	it('on a sliced lane, with no other caller: cancelling stops the statement', async () => {
		const { conn, cancelled } = laneConnection();
		const engine = new QueryEngine(conn);

		const only = engine.query(SQL, read('mark-1'));
		only.catch(() => {});
		await new Promise((r) => setTimeout(r, 0));
		engine.cancel('mark-1');

		await expect(only).rejects.toMatchObject({ name: 'AbortError' });
		expect(cancelled).toEqual([SQL]);
		// And nothing rejected is left in the cache for the next caller.
		expect((await engine.query(SQL, read('mark-2'))).numRows).toBe(1);
	});
});
