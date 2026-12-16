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

describe('a resident slot column', () => {
	const slots = (table: string, expr: string) =>
		values(tableColumnSql(table, { encoding: 'slot', expr }));

	/** Slots by first appearance, from the values in row order: what the SQL must give. */
	function expected(entities: unknown[]): number[] {
		const slotOf = new Map<unknown, number>();
		return entities.map((e) => {
			if (!slotOf.has(e)) slotOf.set(e, slotOf.size);
			return slotOf.get(e)!;
		});
	}

	// Entities in an order that is not their values', some in some periods only,
	// a NULL among them, and columns named as the statement's own might be.
	beforeEach(async () => {
		await conn.exec!(`
			CREATE TABLE long AS
			SELECT CASE WHEN e = 5 THEN NULL ELSE 'e' || ((e * 7) % 40) END AS name,
				CASE WHEN e = 5 THEN NULL ELSE ((e * 7) % 40)::INTEGER END AS num,
				CASE WHEN e = 5 THEN NULL ELSE 9007199254740993 + (e * 7) % 40 END AS big,
				CASE WHEN e = 5 THEN NULL ELSE 'e' || ((e * 7) % 40) END AS v,
				(2000 + p)::INTEGER AS year, p AS slot, e AS s
			FROM range(100) a(p), range(40) b(e)
			WHERE (e + p) % 9 <> 0
			ORDER BY p, e;
		`);
	});

	it.each(['name', 'num', 'big', 'v'])(
		'numbers the entities of %s by their first row, a NULL being one',
		async (column) => {
			const entities = (
				await conn.all(`SELECT "${column}"::VARCHAR AS e FROM long ORDER BY rowid`)
			).map((r) => r.e);
			const got = await slots('long', `"${column}"`);
			expect(got).toEqual(expected(entities));
			expect(new Set(got).size).toBe(40);
			expect((await engine.tableEntities('long', `"${column}"`)).count).toBe(40);
		}
	);

	it.each(['e', 's', 't', 'E'])(
		'reads a table named %s, as a short name in the statement might be',
		async (table) => {
			await conn.exec!(`CREATE OR REPLACE TABLE "${table}" AS SELECT * FROM long`);
			expect(await slots(table, '"name"')).toEqual(await slots('long', '"name"'));
			expect((await engine.tableEntities(table, '"name"')).count).toBe(40);
			expect(await engine.entitiesUniqueAt(table, '"name"', '"year"')).toBe(true);
		}
	);

	it('takes an expression over the row', async () => {
		const got = await slots('t', '"id" % 3');
		expect(got.slice(0, 5)).toEqual([0, 1, 2, 0, 1]);
	});

	it('is one REAL a row, never NULL', async () => {
		const [row] = await conn.all(
			`SELECT typeof(any_value(v)) AS type, count(*) - count(v) AS nulls, count(*) AS n ` +
				`FROM (${tableColumnSql('long', { encoding: 'slot', expr: '"name"' })})`
		);
		const [{ n }] = await conn.all('SELECT count(*) AS n FROM long');
		expect([row.type, Number(row.nulls), Number(row.n)]).toEqual(['FLOAT', 0, Number(n)]);
	});

	it('of an empty table is no rows', async () => {
		await conn.exec!('CREATE TABLE none AS SELECT * FROM long WHERE false');
		expect(await slots('none', '"name"')).toEqual([]);
		expect(await engine.tableEntities('none', '"name"')).toEqual({ count: 0, unique: true });
	});
});

describe('whether entities have one row', () => {
	const load = (rows: string) =>
		conn.exec!(`CREATE OR REPLACE TABLE p AS SELECT * FROM (VALUES ${rows}) v(e, year)`);

	it('with a row a period: unique at the period, not over the table', async () => {
		await load(`('a', 1), ('b', 1), ('a', 2), ('b', 2)`);
		expect(await engine.tableEntities('p', '"e"')).toEqual({ count: 2, unique: false });
		expect(await engine.entitiesUniqueAt('p', '"e"', '"year"')).toBe(true);
	});

	it('with a row an entity: unique whatever filters it', async () => {
		await load(`('a', 1), ('b', 1), (NULL, 2)`);
		expect(await engine.tableEntities('p', '"e"')).toEqual({ count: 3, unique: true });
	});

	it.each([
		['one duplicate', `('a', 1), ('b', 1), ('a', 2), ('a', 2)`],
		['two rows of no entity in a period', `('a', 1), (NULL, 1), (NULL, 1)`],
		['two rows of an entity with no period', `('a', 1), ('a', NULL), ('a', NULL)`]
	])('not with %s', async (_name, rows) => {
		await load(rows);
		expect(await engine.entitiesUniqueAt('p', '"e"', '"year"')).toBe(false);
	});

	it('a NULL on either side is a value of its own', async () => {
		await load(`('a', 1), ('a', NULL), (NULL, 1), (NULL, NULL)`);
		expect(await engine.entitiesUniqueAt('p', '"e"', '"year"')).toBe(true);
	});

	it('reads the columns asked for where they are named as its own aliases', async () => {
		// By "p" at "e": the aliases the other way round.
		await conn.exec!(
			`CREATE TABLE swapped AS SELECT * FROM (VALUES (1, 1, 1), (1, 2, 1), (2, 1, 1)) v(p, e, v)`
		);
		expect(await engine.entitiesUniqueAt('swapped', '"p"', '"e"')).toBe(true);
		expect(await engine.entitiesUniqueAt('swapped', '"p"', '"v"')).toBe(false);
		expect(await engine.tableEntities('swapped', '"v"')).toEqual({ count: 1, unique: false });
	});

	it('is asked once a table version, and again after a reload', async () => {
		await load(`('a', 1), ('a', 2)`);
		const first = engine.tableEntities('p', '"e"');
		expect(engine.tableEntities('p', '"e"')).toBe(first);
		expect(await engine.entitiesUniqueAt('p', '"e"', '"year"')).toBe(true);
		await load(`('a', 1), ('b', 1), ('a', 1)`);
		// Changed behind the engine: still the answers it has.
		expect((await engine.tableEntities('p', '"e"')).count).toBe(1);
		await engine.clearQueryCache();
		expect((await engine.tableEntities('p', '"e"')).count).toBe(2);
		expect(await engine.entitiesUniqueAt('p', '"e"', '"year"')).toBe(false);
	});

	it('forgets a statement that failed', async () => {
		await load(`('a', 1)`);
		await expect(engine.tableEntities('p', '"later"')).rejects.toThrow();
		await conn.exec!('ALTER TABLE p ADD COLUMN later INTEGER');
		expect(await engine.tableEntities('p', '"later"')).toEqual({ count: 1, unique: true });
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
		const spec = { encoding: 'time' as const, expr: '"t"', from };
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
