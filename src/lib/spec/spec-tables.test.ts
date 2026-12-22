import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import duckdb from 'duckdb';
import { QueryEngine } from '$lib/query-engine/QueryEngine';
import { loadTables } from './spec-tables';
import type { DataSpec } from './types';

/** Charts naming tables in their specs, on engines over a real DuckDB. */

function open() {
	const db = new duckdb.Database(':memory:');
	const sent: string[] = [];
	const all = (sql: string) =>
		new Promise<Record<string, unknown>[]>((res, rej) =>
			db.all(sql, (e: Error | null, rows: Record<string, unknown>[]) => (e ? rej(e) : res(rows)))
		);
	const engine = new QueryEngine({
		query: async (sql: string) => (await all(sql)) as never,
		exec: async (sql: string) => {
			sent.push(sql);
			await all(sql);
		},
		close: async () => {}
	});
	const value = async (table = 't') => Number((await all(`SELECT v FROM ${table}`))[0].v);
	return { engine, all, value, creates: () => sent.filter((s) => s.startsWith('CREATE')).length };
}

const inline = (v: number): DataSpec => ({ type: 'inline', values: [{ v }] });
const page = () => ({ isConnected: true });

let one: ReturnType<typeof open>;
beforeEach(() => {
	one = open();
});
afterEach(() => vi.restoreAllMocks());

describe('two charts naming one table', () => {
	it('share it when the data is the same, loaded once, also when both ask at once', async () => {
		await Promise.all([
			loadTables(one.engine, { t: inline(1) }, page()),
			loadTables(one.engine, { t: inline(1) }, page())
		]);
		await loadTables(one.engine, { t: inline(1) }, page());
		expect(one.creates()).toBe(1);
		expect(await one.value()).toBe(1);
	});

	it('with other data are an error, which says what the name holds and what to do', async () => {
		await loadTables(one.engine, { t: inline(1) }, page());
		const second = loadTables(
			one.engine,
			{ other: inline(3), t: { type: 'csv', url: 'b.csv' } },
			page(),
			'https://x.test'
		);
		await expect(second).rejects.toThrow(
			/^Table "t" already holds other data \(1 inline rows\)\. Use another name.*destroy the chart/
		);
		// Nothing of the refused chart was loaded, and the first one's data stays.
		expect(one.creates()).toBe(1);
		expect(await one.value()).toBe(1);
	});

	it('with other data are an error also when both ask at once', async () => {
		const results = await Promise.allSettled([
			loadTables(one.engine, { t: inline(1) }, page()),
			loadTables(one.engine, { t: inline(2) }, page())
		]);
		expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
		expect(await one.value()).toBe(1);
	});

	it('with a relative and an absolute URL to one file share it', async () => {
		const exec = vi.spyOn(one.engine, 'exec').mockResolvedValue(undefined);
		await loadTables(one.engine, { t: { type: 'csv', url: 'a.csv' } }, page(), 'https://x.test');
		await loadTables(
			one.engine,
			{ t: { type: 'csv', url: 'https://x.test/a.csv' } },
			page(),
			'https://y.test'
		);
		expect(exec).toHaveBeenCalledTimes(1);
	});
});

describe('new data under a name', () => {
	it('replaces the table once the chart that read it is destroyed', async () => {
		const release = await loadTables(one.engine, { t: inline(1) }, page());
		const clear = vi.spyOn(one.engine, 'clearQueryCache');
		release();
		await loadTables(one.engine, { t: inline(2) }, page());
		expect(await one.value()).toBe(2);
		expect(clear).toHaveBeenCalledTimes(1);
	});

	it('waits for every chart that reads it', async () => {
		const first = await loadTables(one.engine, { t: inline(1) }, page());
		const second = await loadTables(one.engine, { t: inline(1) }, page());
		first();
		first();
		await expect(loadTables(one.engine, { t: inline(2) }, page())).rejects.toThrow('already');
		second();
		await loadTables(one.engine, { t: inline(2) }, page());
		expect(await one.value()).toBe(2);
	});

	it('replaces one read by a chart no longer on the page, not one not on it yet', async () => {
		const chart = { isConnected: false };
		await loadTables(one.engine, { t: inline(1) }, chart);
		await expect(loadTables(one.engine, { t: inline(2) }, page())).rejects.toThrow('already');
		chart.isConnected = true;
		await expect(loadTables(one.engine, { t: inline(2) }, page())).rejects.toThrow('already');
		chart.isConnected = false;
		await loadTables(one.engine, { t: inline(2) }, page());
		expect(await one.value()).toBe(2);
	});

	it('is ready for every chart that asked for it once what was read before is dropped', async () => {
		const old = await loadTables(one.engine, { t: inline(1), u: inline(1) }, page());
		old();
		let cleared = false;
		const clear = vi.spyOn(one.engine, 'clearQueryCache').mockImplementation(async () => {
			await new Promise((r) => setTimeout(r, 20));
			cleared = true;
		});
		const next = { t: inline(2), u: inline(2) };
		const ready = await Promise.all(
			[0, 1].map(() => loadTables(one.engine, next, page()).then(() => cleared))
		);
		expect(ready).toEqual([true, true]);
		// Once for both tables.
		expect(clear).toHaveBeenCalledTimes(1);
		expect([await one.value('t'), await one.value('u')]).toEqual([2, 2]);
	});

	it('drops what was read from the old rows also when the new ones fail to load', async () => {
		const release = await loadTables(one.engine, { t: inline(1) }, page());
		release();
		const clear = vi.spyOn(one.engine, 'clearQueryCache');
		const bad: DataSpec = { type: 'sql', sql: 'CREATE TABLE t AS SELECT nope' };
		await expect(loadTables(one.engine, { t: bad }, page())).rejects.toThrow('nope');
		expect(clear).toHaveBeenCalledTimes(1);
	});

	it('replaces a table and a view that `sql` made', async () => {
		for (const kind of ['TABLE', 'VIEW', 'TABLE']) {
			for (const v of [1, 2]) {
				const sql = `CREATE ${kind} t AS SELECT ${v} AS v`;
				const release = await loadTables(one.engine, { t: { type: 'sql', sql } }, page());
				expect(await one.value()).toBe(v);
				release();
			}
		}
	});
});

describe('a table', () => {
	it('is loaded into each engine', async () => {
		const two = open();
		await loadTables(one.engine, { t: inline(1) }, page());
		await loadTables(two.engine, { t: inline(2) }, page());
		expect([await one.value(), await two.value()]).toEqual([1, 2]);
	});

	it('that failed to load is tried again, and holds no name', async () => {
		const bad: DataSpec = { type: 'sql', sql: 'CREATE TABLE t AS SELECT nope' };
		await expect(loadTables(one.engine, { t: bad }, page())).rejects.toThrow('nope');
		await expect(loadTables(one.engine, { t: bad }, page())).rejects.toThrow('nope');
		await loadTables(one.engine, { t: inline(1) }, page());
		expect(await one.value()).toBe(1);
	});

	it('the app made itself is left as it is', async () => {
		await one.all('CREATE TABLE t AS SELECT 7 AS v');
		await loadTables(one.engine, { t: inline(1) }, page());
		expect(await one.value()).toBe(7);
	});
});
