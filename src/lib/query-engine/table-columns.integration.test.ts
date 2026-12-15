/**
 * Integration test: a table's resident columns, against native DuckDB.
 *
 * A resident column is one f32 a row in rowid order, read once and bound by
 * every mark on the table, so two columns read by two statements must agree
 * row for row: a plain expression, and a category's id joined from its dim.
 * And a table whose rows cannot be addressed by rowid (a view, a table
 * deleted from) must be refused with its reason, not read wrongly.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import duckdb from 'duckdb';
import { QueryEngine, type DuckDBConnection } from './QueryEngine';
import { tableColumnSql, tableMaskSql } from './table-columns';

interface TestConn extends DuckDBConnection {
	all(sql: string): Promise<Record<string, unknown>[]>;
	close(): Promise<void>;
}

function openConn(): TestConn {
	const db = new duckdb.Database(':memory:');
	const all = (sql: string) =>
		new Promise<Record<string, unknown>[]>((res, rej) =>
			db.all(sql, (e: Error | null, rows: Record<string, unknown>[]) => (e ? rej(e) : res(rows)))
		);
	return {
		all,
		async query(sql: string) {
			const rows = (await all(sql)).map((r) =>
				Object.fromEntries(
					Object.entries(r).map(([k, v]) => [k, typeof v === 'bigint' ? Number(v) : v])
				)
			);
			return Object.assign(rows, { numRows: rows.length, get: (i: number) => rows[i] }) as never;
		},
		async exec(sql: string) {
			await new Promise<void>((res, rej) =>
				db.exec(sql, (e: Error | null) => (e ? rej(e) : res()))
			);
		},
		close: () =>
			new Promise<void>((res, rej) => db.close((e: Error | null) => (e ? rej(e) : res())))
	};
}

const ROWS = 5000;
let conn: TestConn;
let engine: QueryEngine;

beforeEach(async () => {
	conn = openConn();
	// `id` is the row's place; `cat` has a NULL every 7th row and four values;
	// `x` a NULL every 11th. A column named `value` and one named `id`: the
	// names the dim has too.
	await conn.exec!(`
		CREATE TABLE t AS
		SELECT i AS id,
			CASE WHEN i % 11 = 0 THEN NULL ELSE i * 0.5 END AS x,
			CASE WHEN i % 7 = 0 THEN NULL ELSE 'c' || (i % 4) END AS cat,
			i AS value
		FROM range(${ROWS}) r(i);
	`);
	engine = new QueryEngine(conn);
});

afterEach(async () => {
	await engine.destroy();
});

const values = async (sql: string) => (await conn.all(sql)).map((r) => r.v as number);

describe('a resident f32 column', () => {
	it('is one value a row, in rowid order, NaN for NULL', async () => {
		const got = await values(tableColumnSql('t', { encoding: 'f32', expr: '"x"' }));
		expect(got).toHaveLength(ROWS);
		for (let i = 0; i < ROWS; i++) {
			if (i % 11 === 0) expect(got[i]).toBeNaN();
			else expect(got[i]).toBe(Math.fround(i * 0.5));
		}
	});

	it('takes an expression over the row', async () => {
		const got = await values(tableColumnSql('t', { encoding: 'f32', expr: '"id" * 2 + 1' }));
		expect(got.slice(0, 4)).toEqual([1, 3, 5, 7]);
		expect(got[ROWS - 1]).toBe((ROWS - 1) * 2 + 1);
	});
});

describe('a resident id column', () => {
	it('agrees with the identity view, row for row', async () => {
		await engine.ensureColumns('t', { categorical: ['cat'] });
		const sql = tableColumnSql('t', {
			encoding: 'id',
			field: 'cat',
			keySql: engine.identitySqlFor('cat')!,
			dim: engine.dimTableFor('cat')
		});
		const got = await values(sql);
		expect(got).toHaveLength(ROWS);
		// The view has no rowid; `id` is the row's place in this table.
		const view = await conn.all(
			`SELECT "${engine.identityColumn('cat')}" AS v FROM "${engine.identitySourceFor('t', ['cat'])}" ORDER BY id`
		);
		expect(got).toEqual(view.map((r) => Number(r.v)));
		// A NULL category has an id of its own, not -1: it joins the NULL row.
		expect(new Set(got).size).toBe(5);
		expect(got.every((v) => v >= 0)).toBe(true);
	});

	it('is -1 for a value the dim does not hold', async () => {
		await engine.ensureColumns('t', { categorical: ['cat'] });
		await conn.exec!(`CREATE TABLE u AS SELECT 'zz' AS cat FROM range(3)`);
		const got = await values(
			tableColumnSql('u', {
				encoding: 'id',
				field: 'cat',
				keySql: engine.identitySqlFor('cat')!,
				dim: engine.dimTableFor('cat')
			})
		);
		expect(got).toEqual([-1, -1, -1]);
	});
});

describe('whether a table can be resident', () => {
	it('a table made with CREATE TABLE AS can, with its row count', async () => {
		expect(await engine.tableRows('t')).toEqual({ ok: true, rows: ROWS });
	});

	it('an empty table can', async () => {
		await conn.exec!(`CREATE TABLE e AS SELECT 1 AS x WHERE false`);
		expect(await engine.tableRows('e')).toEqual({ ok: true, rows: 0 });
	});

	it('a view cannot: it has no rowid', async () => {
		await conn.exec!(`CREATE VIEW v AS SELECT * FROM t`);
		const rows = await engine.tableRows('v');
		expect(rows.ok).toBe(false);
		expect(rows.ok === false && rows.why).toMatch(/no rowid/);
	});

	it('a table deleted from cannot: its rowids have gaps', async () => {
		await conn.exec!(`DELETE FROM t WHERE id % 2 = 0`);
		const rows = await engine.tableRows('t');
		expect(rows.ok).toBe(false);
		expect(rows.ok === false && rows.why).toMatch(/deleted/);
	});

	it('a table that is not there cannot, and says so', async () => {
		const rows = await engine.tableRows('nope');
		expect(rows.ok).toBe(false);
		expect(rows.ok === false && rows.why).toMatch(/could not be read/);
	});

	it('is asked once a table version', async () => {
		const first = engine.tableRows('t');
		expect(engine.tableRows('t')).toBe(first);
		await first;
		await conn.exec!(`DELETE FROM t WHERE id = 3`);
		// Changed behind the engine: still the answer it has.
		expect(await engine.tableRows('t')).toEqual({ ok: true, rows: ROWS });
		// A reload is said with clearQueryCache: asked again.
		await engine.clearQueryCache();
		expect((await engine.tableRows('t')).ok).toBe(false);
	});
});

describe('a table version', () => {
	it('moves on a reload, for every table', async () => {
		const t = engine.tableVersion('t');
		const other = engine.tableVersion('other');
		await engine.clearQueryCache();
		expect(engine.tableVersion('t')).toBeGreaterThan(t);
		expect(engine.tableVersion('other')).toBeGreaterThan(other);
	});

	it('moves for a table made again through the engine, and only for it', async () => {
		const t = engine.tableVersion('t');
		const u = engine.tableVersion('u');
		await engine.exec(`CREATE OR REPLACE TABLE t AS SELECT 1 AS id`);
		expect(engine.tableVersion('t')).toBeGreaterThan(t);
		expect(engine.tableVersion('u')).toBe(u);
		expect(await engine.tableRows('t')).toEqual({ ok: true, rows: 1 });
	});
});

describe('a predicate read as a mask', () => {
	/** The words as numbers, and the predicate row by row, from the database. */
	async function wordsAndRows(table: string, predicate: string) {
		const words = (await conn.all(tableMaskSql(table, predicate))).map((r) => Number(r.w));
		const rows = (
			await conn.all(`SELECT COALESCE((${predicate}), false) AS b FROM "${table}" ORDER BY rowid`)
		).map((r) => !!r.b);
		return { words, rows };
	}
	const bitOf = (words: number[], row: number) => ((words[row >> 5] >>> (row & 31)) & 1) === 1;

	it.each([
		['a comparison', '"x" > 1200'],
		['a string test', `"cat" LIKE '%2'`],
		['an equality over NULLs', `"cat" = 'c1'`],
		['a compound predicate', `"id" % 3 = 0 AND ("x" < 100 OR "cat" IS NULL)`],
		['nothing', 'false'],
		['everything', 'true']
	])('has a bit a row, set where it holds: %s', async (_name, predicate) => {
		const { words, rows } = await wordsAndRows('t', predicate);
		// 5 000 rows: 157 words, the last of 8 rows.
		expect(words).toHaveLength(Math.ceil(ROWS / 32));
		for (let row = 0; row < ROWS; row++) {
			if (bitOf(words, row) !== rows[row]) throw new Error(`row ${row} differs for ${predicate}`);
		}
		// The bits past the table's last row are 0.
		expect(words.at(-1)! >>> ROWS % 32).toBe(0);
		// Every word fits 32 bits, unsigned.
		expect(words.every((w) => Number.isInteger(w) && w >= 0 && w <= 0xffffffff)).toBe(true);
	});

	it('is UINTEGER words, not widened', async () => {
		const [{ type }] = (await conn.all(
			`SELECT typeof(w) AS type FROM (${tableMaskSql('t', '"x" > 0')}) LIMIT 1`
		)) as { type: string }[];
		expect(type).toBe('UINTEGER');
	});

	it('of an empty table is no words', async () => {
		await conn.exec!(`CREATE TABLE none AS SELECT 1 AS x WHERE false`);
		expect((await wordsAndRows('none', 'x > 0')).words).toEqual([]);
	});
});

describe('a resident time column', () => {
	// Rows a second, ten years from the axis's origin t0: an f32 of seconds from
	// t0 steps 32 s there. Counted from an origin near the view, as the mark's
	// query counts them (resident-channels.ts), each second is its own value.
	const T0 = Date.UTC(2024, 0, 1) / 1000;
	const FIRST = Date.UTC(2034, 0, 1) / 1000;

	it('holds what the mark’s query draws, a second apart ten years out', async () => {
		const db = openConn();
		await db.exec(`CREATE TABLE far AS
			SELECT TIMESTAMP '2034-01-01' + INTERVAL (i) SECOND AS t FROM range(600) r(i)`);
		const from = T0 + (FIRST - T0 + 256);
		const spec = {
			encoding: 'f32' as const,
			expr: `CAST((epoch("t") - ${from}) AS REAL)`,
			source: '"t"',
			from
		};
		const resident = (await db.all(tableColumnSql('far', spec))).map((r) => Number(r.v));
		const query = (
			await db.all(`SELECT CAST((epoch("t") - ${from}) AS REAL) AS x FROM far ORDER BY rowid`)
		).map((r) => Number(r.x));
		expect(resident).toEqual(query);
		// Every second its own value, the exact seconds from the origin.
		expect(new Set(resident).size).toBe(600);
		expect(resident[0]).toBe(FIRST - from);
		expect(resident[599]).toBe(FIRST + 599 - from);
		await db.close();
	});
});
