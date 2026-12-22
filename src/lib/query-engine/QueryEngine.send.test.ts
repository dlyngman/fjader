import { describe, it, expect, onTestFinished, vi } from 'vitest';
import { QueryEngine, markReadOptions } from './QueryEngine';
import type { DuckDBConnection, StatementRecord } from './QueryEngine';

/**
 * Every statement reaches the connection through one funnel (#send), which
 * statement observers see, with the class its caller gave it.
 */
function fakeConnection(failOn?: string) {
	const sent: string[] = [];
	const conn: DuckDBConnection = {
		async query(sql: string) {
			sent.push(sql);
			if (failOn && sql.includes(failOn)) throw new Error('boom');
			const rows = sql.startsWith('DESCRIBE')
				? [{ column_name: 'a', column_type: 'INTEGER', null: 'YES' }]
				: [];
			return { numRows: rows.length, get: (i: number) => rows[i] } as never;
		},
		async exec(sql: string) {
			sent.push(sql);
			if (failOn && sql.includes(failOn)) throw new Error('boom');
		},
		async insertArrowFromIPCStream() {
			sent.push('insert');
		},
		async close() {}
	};
	return { conn, sent };
}

function observe(engine: QueryEngine) {
	const records: StatementRecord[] = [];
	const off = engine.observeStatements((r) => records.push(r));
	return { records, off };
}

describe('QueryEngine #send funnel', () => {
	it('sends nothing to a connection it has closed', async () => {
		// A page loading several tables is left after the first: the rest of
		// its statements must not reach a connection DuckDB has freed.
		const events: string[] = [];
		let releaseFirst!: () => void;
		const first = new Promise<void>((resolve) => (releaseFirst = resolve));
		const conn: DuckDBConnection = {
			async query() {
				return { numRows: 0, get: () => undefined } as never;
			},
			async exec(sql: string) {
				events.push(sql);
				if (sql === 'LOAD 1') await first;
			},
			async close() {
				events.push('close');
			}
		};
		const engine = new QueryEngine(conn);

		const loading = engine.exec(['LOAD 1', 'LOAD 2', 'LOAD 3']);
		await vi.waitFor(() => expect(events).toContain('LOAD 1'));
		await engine.destroy();
		releaseFirst();

		await expect(loading).rejects.toMatchObject({ name: 'AbortError' });
		expect(events.slice(events.indexOf('close') + 1)).toEqual([]);
	});

	it('rejects every call after destroy() with the same AbortError', async () => {
		// A page loading with one call per table is left during the first: the
		// next call arrives after the destroy, and reads like the one cut short.
		const { conn, sent } = fakeConnection();
		const engine = new QueryEngine(conn);
		await engine.destroy();
		sent.length = 0;

		const aborted = { name: 'AbortError', message: 'Engine destroyed' };
		await expect(engine.exec('CREATE TABLE t (a INT)')).rejects.toMatchObject(aborted);
		await expect(engine.query('SELECT 1')).rejects.toMatchObject(aborted);
		await expect(engine.execBatch(['SELECT 1'])).rejects.toMatchObject(aborted);
		await expect(engine.describe('t')).rejects.toMatchObject(aborted);
		await expect(engine.ensureColumns('t', { categorical: ['a'] })).rejects.toMatchObject(aborted);
		expect(sent).toEqual([]);
	});

	it('sends queries, statements, DESCRIBE and Arrow inserts through the observer', async () => {
		const { conn } = fakeConnection();
		const engine = new QueryEngine(conn);
		const { records } = observe(engine);

		await engine.query('SELECT 1', { cache: false });
		await engine.exec(['CREATE TABLE t (a INT)', 'DROP TABLE t']);
		await engine.describe('t');
		await engine.insertArrowFromIPCStream(new Uint8Array(8), { name: 't', create: true });

		expect(records.map((r) => [r.kind, r.sql])).toEqual([
			['query', 'SELECT 1'],
			['exec', 'CREATE TABLE t (a INT)'],
			['exec', 'DROP TABLE t'],
			['describe', 'DESCRIBE "t"'],
			['insert', 'INSERT ARROW INTO "t" (8 bytes)']
		]);
		for (const r of records) expect(r.end).toBeGreaterThanOrEqual(r.start);
	});

	it("defaults to 'interaction' and carries a caller's class", async () => {
		const { conn } = fakeConnection();
		const engine = new QueryEngine(conn);
		const { records } = observe(engine);

		await engine.query('SELECT 1', { cache: false });
		await engine.query('SELECT 2', { cache: false, class: 'background' });
		await engine.query('SELECT 3', { callerId: 'mark-1', cache: false, class: 'background' });
		await engine.exec('CREATE TABLE b (a INT)', { class: 'background' });

		expect(records.map((r) => r.class)).toEqual([
			'interaction',
			'background',
			'background',
			'background'
		]);
	});

	it('records a failed statement and still rejects', async () => {
		const { conn } = fakeConnection('broken');
		const engine = new QueryEngine(conn);
		const { records } = observe(engine);

		await expect(engine.exec('SELECT broken')).rejects.toThrow('boom');
		expect(records).toHaveLength(1);
		expect(String(records[0].error)).toContain('boom');
	});

	it('stops calling an observer once it unsubscribes', async () => {
		const { conn } = fakeConnection();
		const engine = new QueryEngine(conn);
		const { records, off } = observe(engine);

		await engine.exec('SELECT 1');
		off();
		await engine.exec('SELECT 2');
		expect(records).toHaveLength(1);
	});

	it('waits for a connection given as a promise', async () => {
		const { conn, sent } = fakeConnection();
		let resolve!: (c: DuckDBConnection) => void;
		const engine = new QueryEngine(new Promise<DuckDBConnection>((r) => (resolve = r)));
		const done = engine.exec('CREATE TABLE late (a INT)');
		resolve(conn);
		await done;
		expect(sent).toEqual(['CREATE TABLE late (a INT)']);
	});
});

describe('QueryEngine ad-hoc query caching', () => {
	it('shares a running identical query and caches it when asked', async () => {
		const { conn, sent } = fakeConnection();
		const engine = new QueryEngine(conn);
		const q = 'SELECT min(x), max(x) FROM t';
		await Promise.all([engine.query(q, { cache: true }), engine.query(q, { cache: true })]);
		await engine.query(q, { cache: true });
		expect(sent).toEqual([q]);
	});

	it('sends an ad-hoc query every time by default, so an app sees its own writes', async () => {
		const { conn, sent } = fakeConnection();
		const engine = new QueryEngine(conn);
		await engine.query('SELECT count(*) FROM t');
		await engine.query('SELECT count(*) FROM t');
		expect(sent).toEqual(['SELECT count(*) FROM t', 'SELECT count(*) FROM t']);
	});

	it('does not cache a failed shared query', async () => {
		const { conn, sent } = fakeConnection('broken');
		const engine = new QueryEngine(conn);
		await expect(engine.query('SELECT broken', { cache: true })).rejects.toThrow('boom');
		await expect(engine.query('SELECT broken', { cache: true })).rejects.toThrow('boom');
		expect(sent).toEqual(['SELECT broken', 'SELECT broken']);
	});

	it('serves nothing stale across clearQueryCache()', async () => {
		const { conn, sent } = fakeConnection();
		const engine = new QueryEngine(conn);
		await engine.query('SELECT 1', { cache: true });
		await engine.clearQueryCache();
		await engine.query('SELECT 1', { cache: true });
		expect(sent.filter((s) => s === 'SELECT 1')).toHaveLength(2);
	});
});

describe('QueryEngine #send robustness', () => {
	it('a throwing observer neither fails the statement nor stops the others', async () => {
		const { conn } = fakeConnection();
		const engine = new QueryEngine(conn);
		const seen: string[] = [];
		const quiet = console.error;
		console.error = () => {};
		try {
			engine.observeStatements(() => {
				throw new Error('listener bug');
			});
			engine.observeStatements((r) => seen.push(r.sql));
			await expect(engine.exec('SELECT 1')).resolves.toBeUndefined();
			await expect(engine.query('SELECT 2', { cache: false })).resolves.toBeDefined();
		} finally {
			console.error = quiet;
		}
		expect(seen).toEqual(['SELECT 1', 'SELECT 2']);
	});

	it('cache: true honours an already aborted signal', async () => {
		const { conn, sent } = fakeConnection();
		const engine = new QueryEngine(conn);
		const controller = new AbortController();
		controller.abort();
		await expect(
			engine.query('SELECT 1', { cache: true, signal: controller.signal })
		).rejects.toThrow('aborted');
		expect(sent).toEqual([]);
	});
});

describe('QueryEngine.describe', () => {
	it('does not remember a failed DESCRIBE: the table may exist by the next call', async () => {
		let exists = false;
		const conn: DuckDBConnection = {
			async query(sql: string) {
				if (sql.startsWith('DESCRIBE') && !exists) throw new Error('Table does not exist');
				const rows = [{ column_name: 'a', column_type: 'INTEGER', null: 'YES' }];
				return { numRows: rows.length, get: (i: number) => rows[i] } as never;
			},
			async close() {}
		};
		const engine = new QueryEngine(conn);
		await expect(engine.describe('late')).rejects.toThrow('does not exist');
		exists = true;
		await expect(engine.describe('late')).resolves.toEqual([
			{ name: 'a', type: 'INTEGER', nullable: true }
		]);
	});
});

describe('QueryEngine background lane', () => {
	/** A fake lane: records what it ran, in order, into `log`. */
	function fakeLane(log: string[]) {
		return {
			async query(sql: string) {
				log.push(`lane ${sql}`);
				const { tableToIPC, tableFromArrays } = await import('@uwdata/flechette');
				return { ipc: [tableToIPC(tableFromArrays({ a: [1] }), { format: 'stream' })!], polls: 0 };
			},
			async exec(sql: string) {
				log.push(`lane ${sql}`);
				return { polls: 0 };
			},
			async close() {
				log.push('lane close');
			}
		};
	}

	function withLane(open?: () => Promise<unknown>) {
		const log: string[] = [];
		const { conn } = fakeConnection();
		const exec = conn.exec!;
		conn.exec = async (sql) => {
			log.push(`main ${sql}`);
			return exec(sql);
		};
		conn.close = async () => {
			log.push('main close');
		};
		conn.openSlicedLane = (open ?? (async () => fakeLane(log))) as never;
		return { conn, log };
	}

	it('runs background statements on the lane, and everything else on the main connection', async () => {
		const { conn, log } = withLane();
		const engine = new QueryEngine(conn);
		const { records } = observe(engine);

		await engine.exec('CREATE TABLE built AS SELECT 1', { class: 'background' });
		await engine.exec('CREATE TEMP TABLE tt (a INT)', {
			class: 'background',
			connectionLocal: true
		});
		await engine.exec('CREATE TABLE dim (a INT)');
		const t = await engine.query('SELECT count(*) FROM built', { class: 'background' });

		expect(log).toEqual([
			'lane CREATE TABLE built AS SELECT 1',
			'main CREATE TEMP TABLE tt (a INT)',
			'main CREATE TABLE dim (a INT)',
			'lane SELECT count(*) FROM built'
		]);
		expect(t.numRows).toBe(1);
		expect(records.map((r) => r.connection)).toEqual(['lane', 'main', 'main', 'lane']);
	});

	it('keeps everything on the main connection without the capability', async () => {
		const { conn, sent } = fakeConnection();
		const engine = new QueryEngine(conn);
		const { records } = observe(engine);
		await engine.exec('CREATE TABLE built AS SELECT 1', { class: 'background' });
		expect(sent).toEqual(['CREATE TABLE built AS SELECT 1']);
		expect(records[0].connection).toBe('main');
	});

	it('without a lane, keeps the order of statements sent in the same tick', async () => {
		const { conn, sent } = fakeConnection();
		const engine = new QueryEngine(conn);
		// Learn there is no lane.
		await engine.exec('SELECT 0', { class: 'background' });
		sent.length = 0;
		await Promise.all([
			engine.exec('background first', { class: 'background' }),
			engine.exec('interaction second')
		]);
		expect(sent).toEqual(['background first', 'interaction second']);
	});

	it('falls back to the main connection when the lane fails to open', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const { conn, log } = withLane(async () => {
			throw new Error('no connect');
		});
		const engine = new QueryEngine(conn);
		await engine.exec('CREATE TABLE built AS SELECT 1', { class: 'background' });
		expect(log).toEqual(['main CREATE TABLE built AS SELECT 1']);
		expect(warn).toHaveBeenCalledTimes(1);
		warn.mockRestore();
	});

	it('does not send a statement whose signal is already aborted', async () => {
		const { conn, sent } = fakeConnection();
		const engine = new QueryEngine(conn);
		const ctl = new AbortController();
		ctl.abort();
		await expect(engine.exec('DROP TABLE x', { signal: ctl.signal })).rejects.toThrow();
		expect(sent).toEqual([]);
	});

	it('closes its lanes on destroy: the lane first, then the connection', async () => {
		const { conn, log } = withLane();
		const engine = new QueryEngine(conn);
		await engine.exec('CREATE TABLE built AS SELECT 1', { class: 'background' });
		await engine.destroy();
		expect(log.slice(-2)).toEqual(['lane close', 'main close']);
	});
});

describe('QueryEngine source lanes', () => {
	async function ipc() {
		const { tableToIPC, tableFromArrays } = await import('@uwdata/flechette');
		return tableToIPC(tableFromArrays({ a: [1] }), { format: 'stream' })!;
	}

	/** Lanes that report `polls` per read; `opened` counts connections. */
	function laneConnection(polls: () => number) {
		const log: string[] = [];
		let opened = 0;
		const conn: DuckDBConnection = {
			async query() {
				return { numRows: 0, get: () => undefined } as never;
			},
			async queryIPC(sql: string) {
				log.push(`main ${sql}`);
				return ipc();
			},
			async exec() {},
			async close() {},
			openSlicedLane: async () => {
				const id = opened++;
				return {
					async query(sql: string) {
						log.push(`lane${id} ${sql}`);
						return { ipc: [await ipc()], polls: polls(), execMs: 1 };
					},
					async exec() {
						return { polls: 0 };
					},
					async close() {}
				};
			}
		};
		return { conn, log, opened: () => opened };
	}

	it('reads an unknown source on its lane, then on the main connection once a quick read made it fast', async () => {
		const { conn, log } = laneConnection(() => 0);
		const engine = new QueryEngine(conn);
		await engine.query('SELECT 1', { source: 'flights', data: true });
		await engine.query('SELECT 2', { source: 'flights', data: true });
		expect(log[0]).toMatch(/^lane\d SELECT 1$/);
		expect(log[1]).toBe('main SELECT 2');
	});

	it('keeps a slow source on its lane', async () => {
		const { conn, log } = laneConnection(() => 30);
		const engine = new QueryEngine(conn);
		await engine.query('SELECT 1', { source: 'slow_view', data: true });
		await engine.query('SELECT 2', { source: 'slow_view', data: true });
		expect(log.every((l) => l.startsWith('lane'))).toBe(true);
	});

	/** A main connection that serves its reads one at a time, `ms` each, on a fake clock. */
	function queuedConnection(ms: number) {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
		onTestFinished(() => void vi.useRealTimers());
		vi.advanceTimersByTime(1000);
		const made = laneConnection(() => 30);
		const read = made.conn.queryIPC!;
		let queue: Promise<unknown> = Promise.resolve();
		const wait = () => {
			const turn = queue.then(() => new Promise<void>((r) => setTimeout(r, ms)));
			queue = turn;
			return turn;
		};
		made.conn.queryIPC = async (sql) => {
			await wait();
			return read(sql);
		};
		made.conn.exec = async () => {
			await wait();
		};
		return made;
	}
	/** `n` reads of `source` asked for at once, as `n` marks do under a brush, and their answers. */
	async function burst(engine: QueryEngine, source: string, n: number, name: string) {
		const reads = Promise.all(
			Array.from({ length: n }, (_, i) =>
				engine.query(`SELECT ${name}${i}`, { source, data: true })
			)
		);
		await vi.advanceTimersByTimeAsync(5000);
		await reads;
	}

	it('keeps a fast source on the main connection when its reads queue behind one another', async () => {
		const { conn, log } = queuedConnection(9);
		const engine = new QueryEngine(conn);
		engine.sourceCost('flights', 'fast');
		// The last of ten waits 81 ms for its 9.
		for (const name of ['a', 'b', 'c']) await burst(engine, 'flights', 10, name);
		expect(log.filter((l) => !l.startsWith('main'))).toEqual([]);
		expect(log).toHaveLength(30);
	});

	it('does not count the wait behind a statement that is no read either', async () => {
		const { conn, log } = queuedConnection(40);
		const engine = new QueryEngine(conn);
		engine.sourceCost('flights', 'fast');
		for (const name of ['a', 'b', 'c']) {
			const other = engine.exec('CREATE TABLE x (a INT)');
			await burst(engine, 'flights', 1, name);
			await other;
		}
		expect(log).toEqual(['main SELECT a0', 'main SELECT b0', 'main SELECT c0']);
	});

	it('still moves a source to its lane once its own reads are slow, queued or not', async () => {
		const { conn, log } = queuedConnection(60);
		const engine = new QueryEngine(conn);
		engine.sourceCost('flights', 'fast');
		await burst(engine, 'flights', 3, 'a');
		await burst(engine, 'flights', 1, 'b');
		expect(log.at(-1)).toMatch(/^lane\d SELECT b0$/);
	});

	it('does not let a setup read (no data flag) mark a source fast', async () => {
		const { conn, log } = laneConnection(() => 0);
		const engine = new QueryEngine(conn);
		await engine.query('SELECT min(v)', { source: 'slow_view' });
		await engine.query('SELECT v', { source: 'slow_view', data: true });
		expect(log.map((l) => l.split(' ')[0].replace(/\d/, ''))).toEqual(['lane', 'lane']);
	});

	it('keeps a read without a source, and a connection-local one, on the main connection', async () => {
		const { conn, log } = laneConnection(() => 0);
		const engine = new QueryEngine(conn);
		await engine.query('SELECT 1');
		await engine.query('SELECT 2', { source: 't', connectionLocal: true });
		expect(log).toEqual(['main SELECT 1', 'main SELECT 2']);
	});

	it('closes the source lanes on destroy', async () => {
		const { conn, opened } = laneConnection(() => 30);
		const engine = new QueryEngine(conn);
		await engine.query('SELECT 1', { source: 'a', data: true });
		await engine.query('SELECT 1', { source: 'b', data: true });
		expect(opened()).toBe(2);
		await engine.destroy();
	});

	it('reads a table created through the engine on the main connection from its first read', async () => {
		const { conn, log } = laneConnection(() => 30);
		const engine = new QueryEngine(conn);
		await engine.exec('CREATE TABLE flights AS SELECT 1 AS a');
		await engine.query('SELECT min(a)', { source: 'flights' });
		await engine.query('SELECT a', { source: 'flights', data: true });
		expect(log).toEqual(['main SELECT min(a)', 'main SELECT a']);
	});

	it('reads a view created through the engine sliced, and forgets a dropped table', async () => {
		const { conn, log } = laneConnection(() => 30);
		const engine = new QueryEngine(conn);
		await engine.exec('CREATE VIEW v AS SELECT 1 AS a');
		await engine.exec('CREATE TABLE t AS SELECT 1 AS a');
		await engine.exec('DROP TABLE t');
		await engine.query('SELECT a', { source: 'v', data: true });
		await engine.query('SELECT a', { source: 't', data: true });
		expect(log.map((l) => l.replace(/\d/, ''))).toEqual(['lane SELECT a', 'lane SELECT a']);
	});

	it('looks up a table made elsewhere in the catalog, off the critical path', async () => {
		const { tableToIPC, tableFromArrays } = await import('@uwdata/flechette');
		const { conn, log } = laneConnection(() => 30);
		const ipcOf = conn.queryIPC!;
		conn.queryIPC = async (sql: string) => {
			if (sql.includes('duckdb_tables()')) {
				const t = tableFromArrays({ name: ['flights'], path: [':memory:'] });
				return tableToIPC(t, { format: 'stream' })!;
			}
			if (sql.startsWith('DESCRIBE')) {
				const t = tableFromArrays({ column_name: ['a'], column_type: ['INTEGER'], null: ['YES'] });
				return tableToIPC(t, { format: 'stream' })!;
			}
			return ipcOf(sql);
		};
		const engine = new QueryEngine(conn);
		await engine.describe('flights');
		// The catalog answer lands after describe; once it has, reads go main.
		await new Promise((r) => setTimeout(r, 0));
		log.length = 0;
		await engine.query('SELECT a', { source: 'flights', data: true });
		expect(log).toEqual(['main SELECT a']);
	});

	it('records an Arrow insert that creates a table as a table', async () => {
		const { conn, log } = laneConnection(() => 30);
		conn.insertArrowFromIPCStream = async () => {};
		const engine = new QueryEngine(conn);
		await engine.insertArrowFromIPCStream(new Uint8Array(8), { name: 'widget_t', create: true });
		await engine.query('SELECT a', { source: 'widget_t', data: true });
		expect(log).toEqual(['main SELECT a']);
	});

	it('reads a source the app calls slow on a lane', async () => {
		const { conn, log } = laneConnection(() => 30);
		const engine = new QueryEngine(conn);
		engine.sourceCost('big', 'slow');
		await engine.query('SELECT a', { source: 'big', data: true });
		expect(log[0]).toMatch(/^lane/);
	});

	it('shares slices while the main connection is busy, and frees them once it is quiet', async () => {
		// The engine's clock: a real 5 ms wait can outlast the 10 ms share on a busy machine.
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
		onTestFinished(() => void vi.useRealTimers());
		// Off 0, where the engine would read as busy a moment ago.
		vi.advanceTimersByTime(1000);
		let hold: (() => Promise<void> | null) | undefined;
		let release!: () => void;
		const conn: DuckDBConnection = {
			async query() {
				return { numRows: 0, get: () => undefined } as never;
			},
			async exec() {
				await new Promise<void>((r) => (release = r));
			},
			async close() {},
			openSlicedLane: async (options) => {
				hold = options?.hold;
				return {
					query: async () => ({ ipc: [await ipc()], polls: 0, execMs: 1 }),
					exec: async () => ({ polls: 0 }),
					close: async () => {}
				};
			}
		};
		const engine = new QueryEngine(conn);
		await engine.query('SELECT 1', { source: 'a', data: true });
		expect(hold!()).toBeNull();

		const main = engine.exec('CREATE TABLE x (a INT)');
		await vi.advanceTimersByTimeAsync(0);
		// Busy: the first ask takes the share's slice, the next waits for the next one.
		expect(hold!()).toBeNull();
		let granted = false;
		hold!()!.then(() => (granted = true));
		await vi.advanceTimersByTimeAsync(9);
		expect(granted).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		expect(granted).toBe(true);

		// Quiet again: free.
		release();
		await main;
		await vi.advanceTimersByTimeAsync(5);
		expect(hold!()).toBeNull();
		expect(hold!()).toBeNull();
	});

	it("does not count a lane's own reads as the main connection being busy", async () => {
		let hold: (() => Promise<void> | null) | undefined;
		let finish!: () => void;
		const { conn } = laneConnection(() => 30);
		const open = conn.openSlicedLane!;
		conn.openSlicedLane = async (options) => {
			hold = options?.hold;
			const lane = await open(options);
			return {
				...lane,
				query: async (sql: string) => {
					await new Promise<void>((r) => (finish = r));
					return lane.query(sql);
				}
			};
		};
		const engine = new QueryEngine(conn);
		const slow = engine.query('SELECT v', { source: 'slow', data: true });
		await new Promise((r) => setTimeout(r, 5));
		expect(hold!()).toBeNull();
		expect(hold!()).toBeNull();
		finish();
		await slow;
	});

	it('keeps a TEMP view created through the engine on the main connection', async () => {
		const { conn, log } = laneConnection(() => 30);
		const engine = new QueryEngine(conn);
		await engine.exec('CREATE TEMP VIEW tv AS SELECT 1 AS a');
		await engine.query('SELECT a', { source: 'tv', data: true });
		await engine.query('SELECT a', { source: 'tv', data: true });
		expect(log).toEqual(['main SELECT a', 'main SELECT a']);
	});

	it('retries a read on the main connection when a lane cannot see its source, and keeps it there', async () => {
		const { conn, log } = laneConnection(() => 30);
		const open = conn.openSlicedLane!;
		conn.openSlicedLane = async (options) => {
			const lane = await open(options);
			return {
				...lane,
				query: async (sql: string) => {
					log.push(`lane ${sql}`);
					throw new Error('Catalog Error: Table with name app_temp does not exist!');
				}
			};
		};
		const engine = new QueryEngine(conn);
		// Made on the app's own connection: the engine never saw it.
		const t = await engine.query('SELECT a', { source: 'app_temp', data: true });
		expect(t.numRows).toBe(1);
		await engine.query('SELECT b', { source: 'app_temp', data: true });
		expect(log).toEqual(['lane SELECT a', 'main SELECT a', 'main SELECT b']);
	});

	it('passes other lane errors through without a retry', async () => {
		const { conn } = laneConnection(() => 30);
		const open = conn.openSlicedLane!;
		conn.openSlicedLane = async (options) => {
			const lane = await open(options);
			return {
				...lane,
				query: async () => {
					throw new Error('Binder Error: column x not found');
				}
			};
		};
		const engine = new QueryEngine(conn);
		await expect(engine.query('SELECT x', { source: 'v', data: true })).rejects.toThrow(
			'Binder Error'
		);
	});

	it('keeps the prior of a table learned from DDL across clearQueryCache()', async () => {
		const { conn, log } = laneConnection(() => 30);
		const engine = new QueryEngine(conn);
		await engine.exec('CREATE TABLE t AS SELECT 1 AS a');
		await engine.clearQueryCache();
		log.length = 0;
		await engine.query('SELECT a', { source: 't', data: true });
		expect(log).toEqual(['main SELECT a']);
	});
});

describe('QueryEngine slow marks', () => {
	async function ipcBytes() {
		const { tableToIPC, tableFromArrays } = await import('@uwdata/flechette');
		return tableToIPC(tableFromArrays({ a: [1] }), { format: 'stream' })!;
	}

	/** A lane whose reads finish only when released, or reject when aborted. */
	function heldLane() {
		const log: string[] = [];
		const releases: (() => void)[] = [];
		const conn: DuckDBConnection = {
			async query() {
				return { numRows: 0, get: () => undefined } as never;
			},
			async queryIPC(sql: string) {
				log.push(`main ${sql}`);
				return ipcBytes();
			},
			async exec() {},
			async close() {},
			openSlicedLane: async () => ({
				query: (sql: string, signal?: AbortSignal) =>
					new Promise((resolve, reject) => {
						log.push(`lane ${sql}`);
						signal?.addEventListener('abort', () => {
							log.push(`cancel ${sql}`);
							reject(new DOMException('aborted', 'AbortError'));
						});
						releases.push(async () => resolve({ ipc: [await ipcBytes()], polls: 30, execMs: 200 }));
					}),
				exec: async () => ({ polls: 0 }),
				close: async () => {}
			})
		};
		return { conn, log, releases };
	}

	const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

	it('reads a slow mark sliced even on a fast source', async () => {
		const { conn, log } = heldLane();
		const engine = new QueryEngine(conn);
		await engine.exec('CREATE TABLE fast_t AS SELECT 1 AS a');
		void engine.query('SELECT a', { source: 'fast_t', data: true, slow: true }).catch(() => {});
		await engine.query('SELECT b', { source: 'fast_t', data: true });
		await wait(0);
		// The mark's read sliced, the other read of the same fast table on main.
		expect(log.sort()).toEqual(['lane SELECT a', 'main SELECT b']);
	});

	it("does not let a slow mark's slow read turn its fast source slow", async () => {
		const { conn, log, releases } = heldLane();
		const engine = new QueryEngine(conn);
		await engine.exec('CREATE TABLE fast_t AS SELECT 1 AS a');
		// The slow mark's read takes 30 polls on its lane.
		const slow = engine.query('SELECT heavy', { source: 'fast_t', data: true, slow: true });
		await wait(0);
		releases[0]();
		await slow;
		// Another mark on the same table: still the main connection.
		await engine.query('SELECT light', { source: 'fast_t', data: true });
		expect(log).toEqual(['lane SELECT heavy', 'main SELECT light']);
	});

	it('reads a slow mark on the main connection while a preagg table answers it', async () => {
		const descriptor = { baseTable: 'flights', slow: true };
		// A preagg read: the preagg table, not forced slow.
		expect(markReadOptions('m', descriptor, '__dplot_preagg_1')).toEqual({
			callerId: 'm',
			source: '__dplot_preagg_1',
			data: true,
			slow: false
		});
		// Its base query (and the fallback after a failed preagg read): slow.
		expect(markReadOptions('m', descriptor, null)).toMatchObject({
			source: 'flights',
			slow: true
		});

		const { conn, log } = heldLane();
		const engine = new QueryEngine(conn);
		engine.sourceCost('__dplot_preagg_1', 'fast');
		await engine.query('SELECT n', markReadOptions('m', descriptor, '__dplot_preagg_1'));
		expect(log).toEqual(['main SELECT n']);
	});
});

describe('QueryEngine execBatch', () => {
	async function ipcRows(n: number) {
		const { tableToIPC, tableFromArrays } = await import('@uwdata/flechette');
		return tableToIPC(tableFromArrays({ n: [n] }), { format: 'stream' })!;
	}

	function ipcConnection() {
		const sent: string[] = [];
		const conn: DuckDBConnection = {
			async query() {
				return { numRows: 0, get: () => undefined } as never;
			},
			async queryIPC(sql: string) {
				sent.push(sql);
				return ipcRows(7);
			},
			async exec(sql: string) {
				sent.push(sql);
			},
			async close() {}
		};
		return { conn, sent };
	}

	it('sends the statements as one message, logged as one batch record', async () => {
		const { conn, sent } = ipcConnection();
		const engine = new QueryEngine(conn);
		const { records } = observe(engine);
		const t = await engine.execBatch(['CREATE TABLE d AS SELECT 1', 'SELECT 7 AS n']);
		expect(sent).toEqual(['CREATE TABLE d AS SELECT 1;\nSELECT 7 AS n']);
		expect((t.get(0) as { n: number }).n).toBe(7);
		expect(records).toHaveLength(1);
		expect(records[0]).toMatchObject({
			kind: 'batch',
			count: 2,
			class: 'interaction',
			connection: 'main'
		});
	});

	it('sends them one by one under unbatch (for per-statement timing)', async () => {
		const { conn, sent } = ipcConnection();
		const engine = new QueryEngine(conn, { unbatch: true });
		const { records } = observe(engine);
		await engine.execBatch(['CREATE TABLE d AS SELECT 1', 'SELECT 7 AS n']);
		expect(sent).toEqual(['CREATE TABLE d AS SELECT 1', 'SELECT 7 AS n']);
		expect(records.map((r) => r.kind)).toEqual(['exec', 'query']);
	});
});

describe("a mark's query answered from the cache", () => {
	it('supersedes the query pending for the mark: its result would be dropped, so it is not sent', async () => {
		// A brush moved back to a place it has been: the mark's query there is
		// in the cache. One query is in flight and the one before it waits;
		// the waiting one's answer lands after the cached one's, older, and the
		// handle drops it (handle._nextQuery), so DuckDB need not run it.
		const sent: string[] = [];
		let releaseA!: () => void;
		const gateA = new Promise<void>((resolve) => (releaseA = resolve));
		const conn: DuckDBConnection = {
			async query(sql: string) {
				sent.push(sql);
				if (sql === 'SELECT A') await gateA;
				return { numRows: 0, get: () => undefined } as never;
			},
			async exec() {},
			async close() {}
		};
		const engine = new QueryEngine(conn);
		const opts = { callerId: 'mark-1' };

		await engine.query('SELECT C', opts); // cached
		const a = engine.query('SELECT A', opts); // in flight
		await vi.waitFor(() => expect(sent).toContain('SELECT A'));
		const b = engine.query('SELECT B', opts); // pending
		const c = engine.query('SELECT C', opts); // a cache hit
		await expect(c).resolves.toBeDefined();
		const bSettled = b.then(
			() => 'resolved',
			(e: Error) => e.name
		);

		releaseA();
		await a;
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(sent).not.toContain('SELECT B');
		expect(await bSettled).toBe('AbortError');
		// The in-flight one ran to its end: shown while brushing, by design.
		expect(sent.filter((s) => s === 'SELECT A')).toHaveLength(1);
	});
});
