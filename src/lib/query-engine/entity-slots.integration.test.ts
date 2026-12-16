/**
 * Integration test: a mark's query grouped by its entity (`by`), against
 * native DuckDB, as the lifecycle puts it together: the entity a hidden key
 * whose slot is joined to the groups, beside a category's id, on a table and
 * on a view, and read from a preagg table.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import duckdb from 'duckdb';
import { avg, count, first, sql, sum } from '@uwdata/mosaic-sql';
import { QueryEngine, type ColumnSchema, type DuckDBConnection } from './QueryEngine';
import { FilterGroup } from './FilterGroup.svelte';
import { TransformCompiler } from '$lib/transforms/TransformCompiler';
import {
	assembleMarkSQL,
	assembleQuery,
	buildQueryParts,
	ENTITY_CHANNEL,
	groupedByEntity,
	keysBesideEntity
} from '$lib/components/marks/lifecycle/query-builder';
import { bin } from '$lib/sql/bin';

type Row = Record<string, unknown>;
interface TestConn extends DuckDBConnection {
	all(sql: string): Promise<Row[]>;
	close(): Promise<void>;
}

function openConn(): TestConn {
	const db = new duckdb.Database(':memory:');
	const all = (sql: string) =>
		new Promise<Row[]>((res, rej) =>
			db.all(sql, (e: Error | null, rows: Row[]) => (e ? rej(e) : res(rows)))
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
		exec: (sql: string) =>
			new Promise<void>((res, rej) => db.exec(sql, (e: Error | null) => (e ? rej(e) : res()))),
		close: () =>
			new Promise<void>((res, rej) => db.close((e: Error | null) => (e ? rej(e) : res())))
	};
}

let conn: TestConn;
let engine: QueryEngine;

// Entities in an order that is not their values', one of them NULL; columns
// named as a dim's are.
beforeEach(async () => {
	conn = openConn();
	await conn.exec!(`
		CREATE TABLE long AS
		SELECT CASE WHEN e = 5 THEN NULL ELSE 'c' || ((e * 7) % 20) END AS country,
			CASE WHEN e = 5 THEN NULL ELSE 'r' || (((e * 7) % 20) % 3) END AS value,
			(2000 + p)::INTEGER AS year, e * 10 + p AS gdp, e AS id, p AS label
		FROM range(10) a(p), range(20) b(e) ORDER BY p, e;
		CREATE VIEW seen AS SELECT * FROM long;
	`);
	engine = new QueryEngine(conn);
});

afterEach(() => engine.destroy());

const schema = new Map<string, ColumnSchema>([
	['gdp', { sqlType: 'INTEGER', jsType: 'number' }],
	['year', { sqlType: 'INTEGER', jsType: 'number' }]
]);
const compiler = () => new TransformCompiler([], {} as never);
const rowsOf = (sql: string) => conn.all(sql);
const inOrder = (rows: Row[]) => [...rows].sort((a, b) => Number(a.__by) - Number(b.__by));

/** The mark's parts, as the lifecycle makes them. */
async function partsFor(
	table: string,
	select: Row,
	joins: { channel: string; dim: string }[] = [],
	below?: number
) {
	const parts = buildQueryParts(groupedByEntity(select, 'country'), null, false);
	const dim = await engine.entitySlots(table, '"country"');
	parts.idJoins = [
		...joins,
		{ channel: ENTITY_CHANNEL, dim, ...(below !== undefined && { below }) }
	];
	return parts;
}
const sqlFor = (
	table: string,
	parts: Awaited<ReturnType<typeof partsFor>>,
	filter: unknown[] = []
) =>
	assembleMarkSQL({
		table,
		parts,
		schema,
		transformCompiler: compiler(),
		filter,
		binWindow: null,
		limit: null,
		cast: true
	})!;

describe('the slot table', () => {
	it('numbers the entities as the slot column does, a NULL being one', async () => {
		const name = await engine.entitySlots('long', '"country"');
		const slots = await rowsOf(`SELECT value, label, id FROM "${name}" ORDER BY id`);
		expect(slots).toHaveLength(20);
		expect(slots.every((s) => s.label === null)).toBe(true);
		expect(slots.map((s) => s.value)).toEqual(
			(await rowsOf('SELECT country FROM long WHERE year = 2000 ORDER BY rowid')).map(
				(r) => r.country
			)
		);
	});

	it('its first values, read without a table, are the slots in order, a NULL being one', async () => {
		const name = await engine.entitySlots('long', '"country"');
		const values = (await rowsOf(`SELECT value FROM "${name}" ORDER BY id`)).map((s) => s.value);
		expect(await engine.entityLabels('long', '"country"', 4096)).toEqual(values);
		expect(values).toContain(null);
		const first = await engine.entityLabels('long', '"country"', 7);
		expect(first).toEqual(values.slice(0, 7));
		expect(engine.entityLabels('long', '"country"', 7)).toBe(
			engine.entityLabels('long', '"country"', 7)
		);
	});

	it('its first values from the table itself, as the joined slots are, of a view too', async () => {
		for (const table of ['long', 'seen']) {
			const name = await engine.entitySlots(table, '"country"');
			const values = (await rowsOf(`SELECT value FROM "${name}" ORDER BY id`)).map((s) => s.value);
			expect(await engine.slotLabels(table, '"country"', 4096)).toEqual(values);
			expect(await engine.slotLabels(table, '"country"', 7)).toEqual(values.slice(0, 7));
		}
	});

	it('of a view, which has no rowid, is numbered by value: the same each time', async () => {
		const read = async () =>
			(
				await rowsOf(
					`SELECT value FROM "${await engine.entitySlots('seen', '"country"')}" ORDER BY id`
				)
			).map((r) => r.value);
		const first = await read();
		expect(first).toHaveLength(20);
		expect(first.at(-1)).toBeNull();
		await engine.clearQueryCache();
		expect(await read()).toEqual(first);
	});

	it('is made once a table version, and another after a reload, the one before dropped', async () => {
		const first = engine.entitySlots('long', '"country"');
		expect(engine.entitySlots('long', '"country"')).toBe(first);
		const before = await first;
		await conn.exec!(`INSERT INTO long SELECT 'new', 'r0', 2000, 1, 1, 1`);
		await engine.clearQueryCache();
		const after = await engine.entitySlots('long', '"country"');
		expect(after).not.toBe(before);
		expect(await rowsOf(`SELECT count(*)::INT AS n FROM "${after}"`)).toEqual([{ n: 21 }]);
		const tables = (await rowsOf('SELECT table_name FROM duckdb_tables()')).map(
			(r) => r.table_name
		);
		expect(tables).not.toContain(before);
	});

	it('goes with its table when that is dropped', async () => {
		const name = await engine.entitySlots('long', '"country"');
		await conn.exec!('DROP VIEW seen');
		await engine.exec('DROP TABLE long');
		const tables = async () =>
			(await rowsOf('SELECT table_name FROM duckdb_tables()')).map((r) => r.table_name);
		await expect.poll(tables).not.toContain(name);
	});

	it('that could not be made is asked for again', async () => {
		await expect(engine.entitySlots('long', '"later"')).rejects.toThrow();
		await conn.exec!('ALTER TABLE long ADD COLUMN later INTEGER');
		await expect(engine.entitySlots('long', '"later"')).resolves.toBeTruthy();
	});
});

describe('a query grouped by its entity', () => {
	it.each(['long', 'seen'])('has a row an entity, with its slot, from %s', async (table) => {
		const parts = await partsFor(table, { x: avg('gdp'), r: sum('gdp') });
		const rows = inOrder(await rowsOf(sqlFor(table, parts, [sql`year >= 2004`])));
		expect(rows.map((r) => r.__by)).toEqual(Array.from({ length: 20 }, (_, i) => i));
		const slots = await rowsOf(
			`SELECT s.id, avg(gdp) AS x, sum(gdp)::DOUBLE AS r FROM long
			JOIN "${parts.idJoins![0].dim}" s ON country IS NOT DISTINCT FROM s.value
			WHERE year >= 2004 GROUP BY s.id ORDER BY s.id`
		);
		expect(rows.map((r) => [r.x, r.r])).toEqual(slots.map((s) => [s.x, s.r]));
	});

	it('beside a category of it, whose id is joined too: still one row each', async () => {
		await engine.ensureDims('long', { categorical: ['value'] });
		const parts = await partsFor('long', { x: avg('gdp'), fill: 'value' }, [
			{ channel: 'fill', dim: engine.dimTableFor('value') }
		]);
		const rows = await rowsOf(sqlFor('long', parts));
		expect(rows).toHaveLength(20);
		expect(new Set(rows.map((r) => r.__by)).size).toBe(20);
		expect(new Set(rows.map((r) => r.fill)).size).toBe(4);
		expect(rows.every((r) => Number(r.fill) >= 0 && Number(r.__by) >= 0)).toBe(true);
	});

	it('coloured by the entity itself, or with it in its tip, groups by it once', async () => {
		const parts = await partsFor('long', { x: avg('gdp'), fill: 'country', country: 'country' });
		expect(parts.nonAggregateGroupBy).toHaveLength(1);
		expect(await rowsOf(sqlFor('long', parts))).toHaveLength(20);
	});

	it("gives its axes an extent an entity's aggregate spans, not one over every row", async () => {
		const extent = async (select: Row) => {
			const query = assembleQuery({
				table: 'long',
				parts: buildQueryParts(select, null, false),
				transformCompiler: compiler()
			});
			return rowsOf(`SELECT min(x)::DOUBLE AS lo, max(x)::DOUBLE AS hi FROM (${query})`);
		};
		const select = { x: avg('gdp') };
		expect(await extent(groupedByEntity(select, 'country'))).toEqual([{ lo: 4.5, hi: 194.5 }]);
		// What it would be without: one value.
		expect(await extent(select)).toEqual([{ lo: 99.5, hi: 99.5 }]);
	});

	it('beside a window function groups by the entity with no slot, and does not fail', async () => {
		const mean = avg('gdp');
		const select = groupedByEntity(
			{ x: 'year', y: mean, r: avg('gdp').orderby('year') },
			'country'
		);
		const parts = buildQueryParts(select, null, false, new Map([['x', 'year']]));
		expect(parts.hasWindowAggregates).toBe(true);
		const rows = await rowsOf(sqlFor('long', parts as never));
		expect(rows).toHaveLength(200);
	});

	it('capped (labels): only the entities below the cap, NULL among them where its slot is', async () => {
		const parts = await partsFor('long', { x: avg('gdp') }, [], 7);
		const rows = inOrder(await rowsOf(sqlFor('long', parts)));
		expect(rows.map((r) => r.__by)).toEqual([0, 1, 2, 3, 4, 5, 6]);
		const uncapped = inOrder(
			await rowsOf(sqlFor('long', await partsFor('long', { x: avg('gdp') })))
		);
		expect(rows.map((r) => r.x)).toEqual(uncapped.slice(0, 7).map((r) => r.x));
	});

	it("of a query that does not aggregate: each row its entity's slot, capped too", async () => {
		// One year: one row an entity. The NULL entity (e = 5) is slot 5.
		const parts = await partsFor('long', { x: 'gdp', text: 'label' }, [], 7);
		expect(parts.hasAggregates).toBe(false);
		const rows = inOrder(await rowsOf(sqlFor('long', parts, [sql`year = 2003`])));
		expect(rows.map((r) => r.__by)).toEqual([0, 1, 2, 3, 4, 5, 6]);
		const want = await rowsOf(
			`SELECT gdp::REAL AS x FROM long WHERE year = 2003 ORDER BY id LIMIT 7`
		);
		expect(rows.map((r) => r.x)).toEqual(want.map((r) => r.x));
		const all = await rowsOf(
			sqlFor('long', await partsFor('long', { x: 'gdp' }), [sql`year = 2003`])
		);
		expect(all).toHaveLength(20);
	});

	it('capped, reads the same from a preagg table', async () => {
		await engine.exec(
			`CREATE TABLE dense AS SELECT 'c' || (i % 20) AS country, (2000 + (i // 20) % 10)::INTEGER AS year, i AS gdp FROM range(40000) r(i)`
		);
		const group = new FilterGroup();
		group.setEngine(engine);
		const parts = await partsFor('dense', { x: avg('gdp'), y: count() }, [], 7);
		const handle = engine.registerMark(
			'm',
			{ table: 'dense', baseTable: 'dense', parts, schema, transformCompiler: compiler() } as never,
			group
		);
		handle.updateParams({ sort: undefined, limit: undefined });
		await expect.poll(() => handle.dataVersion).toBeGreaterThan(0);
		const toggle = group.registerToggle('year');
		const sent: string[] = [];
		const query = conn.query.bind(conn);
		conn.query = (sql: string) => (sent.push(sql), query(sql));
		await engine.activate(group, {
			sourceId: 'toggle-year',
			categoricalKey: 'year',
			dims: [{ kind: 'value', field: 'year' }]
		} as never);
		toggle.set([[2003], [2004]]);
		await expect.poll(() => sent.some((s) => s.includes('__dplot_preagg_'))).toBe(true);
		await expect.poll(() => handle.dataVersion).toBeGreaterThan(1);
		const got = inOrder([...(handle.arrowTable as unknown as Row[])]);
		const want = inOrder(await rowsOf(sqlFor('dense', parts, [sql`year IN (2003, 2004)`])));
		expect(got).toHaveLength(7);
		expect(got.map((r) => [r.__by, r.x, r.y])).toEqual(want.map((r) => [r.__by, r.x, r.y]));
		// The table itself holds no entity past the cap.
		const name = /__dplot_preagg_[\w]+/.exec(sent.find((s) => s.includes('__dplot_preagg_'))!)![0];
		expect(
			await rowsOf(
				`SELECT max("__by")::INT AS top, count(DISTINCT "__by")::INT AS n FROM "${name}"`
			)
		).toEqual([{ top: 6, n: 7 }]);
	});

	it('reads the same from a preagg table', async () => {
		// Many rows an entity and a year, or no table is worth building.
		await engine.exec(
			`CREATE TABLE dense AS SELECT 'c' || (i % 20) AS country, (2000 + (i // 20) % 10)::INTEGER AS year, i AS gdp FROM range(40000) r(i)`
		);
		const group = new FilterGroup();
		group.setEngine(engine);
		const parts = await partsFor('dense', { x: avg('gdp'), y: count() });
		const handle = engine.registerMark(
			'm',
			{ table: 'dense', baseTable: 'dense', parts, schema, transformCompiler: compiler() } as never,
			group
		);
		handle.updateParams({ sort: undefined, limit: undefined });
		await expect.poll(() => handle.dataVersion).toBeGreaterThan(0);
		const toggle = group.registerToggle('year');
		const sent: string[] = [];
		const query = conn.query.bind(conn);
		conn.query = (sql: string) => (sent.push(sql), query(sql));
		await engine.activate(group, {
			sourceId: 'toggle-year',
			categoricalKey: 'year',
			dims: [{ kind: 'value', field: 'year' }]
		} as never);
		toggle.set([[2003], [2004]]);
		await expect.poll(() => sent.some((s) => s.includes('__dplot_preagg_'))).toBe(true);
		await expect.poll(() => handle.dataVersion).toBeGreaterThan(1);
		const got = inOrder([...(handle.arrowTable as unknown as Row[])]);
		const want = inOrder(await rowsOf(sqlFor('dense', parts, [sql`year IN (2003, 2004)`])));
		expect(got).toHaveLength(20);
		expect(got.map((r) => [r.__by, r.x, r.y])).toEqual(want.map((r) => [r.__by, r.x, r.y]));
	});
});

describe('the keys beside an entity', () => {
	it('are the channels that are a value of each row, the entity itself not', () => {
		expect(
			keysBesideEntity(
				{
					x: avg('gdp'),
					y: 'life',
					fill: 'region',
					r: 3,
					country: 'country',
					x1: bin('gdp'),
					stroke: first('region')
				},
				'country'
			)
		).toEqual([
			{ channel: 'y', sql: '"life"' },
			{ channel: 'fill', sql: '"region"' },
			{ channel: 'x1', sql: null }
		]);
	});

	it('are of the entity where it has one value of each, a NULL being one', async () => {
		const asked = engine.entityAttributes('long', '"country"', ['"value"', '"year"', '"id"']);
		expect(await asked).toEqual([true, false, true]);
		await conn.exec!(`INSERT INTO long SELECT NULL, 'r0', 2000, 1, 5, 1`);
		await engine.clearQueryCache();
		// The NULL country has a region now, beside none.
		expect(await engine.entityAttributes('long', '"country"', ['"value"'])).toEqual([false]);
		expect(await engine.entityAttributes('long', '"country"', [])).toEqual([]);
	});
});
