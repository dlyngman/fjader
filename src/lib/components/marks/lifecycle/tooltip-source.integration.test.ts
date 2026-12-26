/**
 * Integration test: a raw-row mark's hover lookup over its table itself
 * (tableLookupSql), against native DuckDB. It finds exactly the rows its
 * predicates and box pass, reads a colour as the column's value, names each
 * row by the rowid the resident order draws it at, and runs inside the
 * nearest-row search TooltipManager wraps it in.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import duckdb from 'duckdb';
import { sql } from '@uwdata/mosaic-sql';
import { tableColumnSql } from '$lib/query-engine/table-columns';
import { tableLookupSql, tableRowSql } from './tooltip-source';

let db: duckdb.Database;
const all = (q: string) =>
	new Promise<Record<string, unknown>[]>((res, rej) =>
		db.all(q, (e: Error | null, rows: Record<string, unknown>[]) => (e ? rej(e) : res(rows)))
	);

const ROWS = 20000;

beforeAll(async () => {
	db = new duckdb.Database(':memory:');
	// `i` is the row's place; every 13th distance NULL, every 7th carrier NULL.
	await all(`
		CREATE TABLE flights AS SELECT
			i,
			CASE WHEN i % 13 = 0 THEN NULL ELSE (i % 3000)::INTEGER END AS distance,
			(hash(i) % 200)::DOUBLE - 50 AS delay,
			CASE WHEN i % 7 = 0 THEN NULL ELSE ['AA', 'DL', 'UA'][1 + i % 3] END AS carrier,
			'o' || (i % 11)::VARCHAR AS origin
		FROM range(${ROWS}) r(i)
	`);
});

afterAll(() => db.close());

const lookup = (where: string[], box: { x: [number, number]; y: [number, number] }) =>
	tableLookupSql({
		table: 'flights',
		select: { x: 'distance', y: 'delay', fill: 'carrier', origin: 'origin' },
		where,
		box
	});

describe('a lookup over the table itself', () => {
	const where = ['"distance" IS NOT NULL', `"carrier" IN ('AA', 'UA')`];
	const box = { x: [100, 400] as [number, number], y: [-10, 20] as [number, number] };

	it('finds exactly the rows its predicates and box pass', async () => {
		const rows = await all(lookup(where, box));
		const reference = await all(`
			SELECT count(*)::INTEGER AS n FROM flights
			WHERE distance IS NOT NULL AND carrier IN ('AA', 'UA')
				AND distance BETWEEN 100 AND 400 AND delay BETWEEN -10 AND 20
		`);
		expect(rows.length).toBe(Number(reference[0].n));
		expect(rows.length).toBeGreaterThan(0);
	});

	it("reads the colour as the column's value and names the row by its rowid", async () => {
		const rows = await all(`${lookup(where, box)} LIMIT 50`);
		const ids = rows.map((r) => Number(r.__dplot_rowid));
		const places = await all(
			`SELECT rowid AS id, i, carrier FROM flights WHERE rowid IN (${ids.join(', ')})`
		);
		const byId = new Map(places.map((p) => [Number(p.id), p]));
		for (const row of rows) {
			const place = byId.get(Number(row.__dplot_rowid))!;
			// The rowid is the row's place in the table: the resident order's instance.
			expect(Number(place.i)).toBe(Number(row.__dplot_rowid));
			expect(row.fill).toBe(place.carrier);
			expect(['AA', 'UA']).toContain(row.fill);
			expect(typeof row.x).toBe('number');
		}
	});

	it('runs inside the nearest-row search, as TooltipManager wraps it', async () => {
		const at = { x: 250, y: 5 };
		const dist = `("x" - ${at.x}) * ("x" - ${at.x}) + ("y" - ${at.y}) * ("y" - ${at.y})`;
		const inner = `SELECT *, ${dist} AS _distance, MIN(${dist}) OVER () AS _min_distance FROM (${lookup(where, box)}) WHERE x BETWEEN 100 AND 400`;
		const rows = await all(`SELECT * FROM (${inner}) ORDER BY _distance LIMIT 20`);
		expect(rows.length).toBeGreaterThan(0);
		expect(Number(rows[0]._distance)).toBe(Number(rows[0]._min_distance));
	});

	it("with whole edges on an integer column, then the exact box outside, finds the exact box's rows", async () => {
		const exact = { x: [100.5, 399.5] as [number, number], y: [-10.25, 20.75] as [number, number] };
		const rounded = tableLookupSql({
			table: 'flights',
			select: { x: 'distance', y: 'delay' },
			where: ['"distance" IS NOT NULL'],
			box: exact,
			isInteger: (column) => column === 'distance'
		});
		const rows = await all(
			`SELECT count(*)::INTEGER AS n FROM (${rounded}) WHERE x BETWEEN 100.5 AND 399.5 AND y BETWEEN -10.25 AND 20.75`
		);
		const reference = await all(
			`SELECT count(*)::INTEGER AS n FROM flights WHERE distance BETWEEN 100.5 AND 399.5 AND delay BETWEEN -10.25 AND 20.75`
		);
		expect(Number(rows[0].n)).toBe(Number(reference[0].n));
		expect(Number(rows[0].n)).toBeGreaterThan(0);
	});
});

describe('a lookup on a time axis', () => {
	// The axis's origin, as the scale's: 2024-01-01T00:00:00Z.
	const t0 = Date.UTC(2024, 0, 1) / 1000;
	const DAY = 86400;

	beforeAll(async () => {
		await all(`
			CREATE TABLE days AS SELECT
				DATE '2024-01-01' + i::INTEGER AS day,
				TIMESTAMP '2024-01-01' + to_seconds(i * 3600) AS at,
				i::DOUBLE AS v
			FROM range(365) r(i)
		`);
	});

	const lookupOn = (x: string, box: [number, number]) =>
		tableLookupSql({
			table: 'days',
			select: { x, y: 'v' },
			where: [],
			box: { x: box, y: null },
			timeOrigins: { x: t0 }
		});

	it('reads a DATE as seconds from the origin, and finds the days in the box', async () => {
		// Days 99 to 101, as seconds from the origin.
		const rows = await all(lookupOn('day', [99 * DAY, 101 * DAY]));
		expect(rows.map((r) => Number(r.y)).sort((a, b) => a - b)).toEqual([99, 100, 101]);
		for (const row of rows) expect(Number(row.x)).toBe(Number(row.y) * DAY);
	});

	it('reads a TIMESTAMP the same way', async () => {
		const rows = await all(lookupOn('at', [10 * 3600, 12 * 3600]));
		expect(rows.map((r) => Number(r.y)).sort((a, b) => a - b)).toEqual([10, 11, 12]);
		for (const row of rows) expect(Number(row.x)).toBe(Number(row.y) * 3600);
	});
});

describe('one row of the table, by the number it is drawn at', () => {
	const dim = (name: string, field: string) =>
		all(`
			CREATE OR REPLACE TABLE ${name} AS
			SELECT value, NULL::VARCHAR AS label, (row_number() OVER (ORDER BY value NULLS LAST) - 1)::INT AS id
			FROM (SELECT DISTINCT ${field} AS value FROM flights)
			UNION ALL SELECT NULL, 'Other', 99
		`);
	beforeAll(async () => {
		await dim('dim_carrier', 'carrier');
		await dim('dim_origin', 'origin');
	});
	const ids = {
		x: { keySql: '"origin"', dim: 'dim_origin' },
		fill: { keySql: '"carrier"', dim: 'dim_carrier' }
	};
	const select = { x: 'origin', y: 'delay', fill: 'carrier', far: sql`"distance" * 2` };
	const fetch = (row: number, more = {}) =>
		all(tableRowSql({ table: 'flights', select, ids, row, ...more }));

	it('is what the GPU has at that place, its categories as ids and its tips as they are', async () => {
		const drawn = {
			x: await all(tableColumnSql('flights', { encoding: 'id', field: 'origin', ...ids.x })),
			y: await all(tableColumnSql('flights', { encoding: 'f32', expr: '"delay"' })),
			fill: await all(tableColumnSql('flights', { encoding: 'id', field: 'carrier', ...ids.fill }))
		};
		// Row 7: a NULL carrier, which has an id of its own; 13: a NULL distance.
		for (const row of [0, 7, 13, 4242, ROWS - 1]) {
			const found = await fetch(row);
			expect(found).toHaveLength(1);
			const [at] = found;
			expect(Number(at.__dplot_rowid)).toBe(row);
			for (const channel of ['x', 'y', 'fill'] as const) {
				expect(at[channel], `${channel} of ${row}`).toBe(drawn[channel][row].v);
			}
			const distance = row % 13 === 0 ? null : (row % 3000) * 2;
			expect(at.far === null ? null : Number(at.far)).toBe(distance);
			expect(Object.keys(at).sort()).toEqual(['__dplot_rowid', 'far', 'fill', 'x', 'y']);
		}
	});

	it('never takes a NULL for the Other bucket, whose value is NULL too', async () => {
		const [{ id }] = await all('SELECT id FROM dim_carrier WHERE value IS NULL AND label IS NULL');
		expect((await fetch(7))[0].fill).toBe(id);
	});

	it('is none past the table’s end', async () => {
		expect(await fetch(ROWS)).toEqual([]);
	});

	it('with no categories, and a time counted from its axis’s origin', async () => {
		await all(`CREATE OR REPLACE TABLE times AS
			SELECT TIMESTAMP '2024-01-01' + INTERVAL 1 HOUR * i AS at, i::DOUBLE AS v FROM range(50) r(i)`);
		const [row] = await all(
			tableRowSql({
				table: 'times',
				select: { x: 'at', y: 'v' },
				ids: {},
				row: 5,
				timeOrigins: { x: Date.UTC(2024, 0, 1) / 1000 }
			})
		);
		expect(row).toMatchObject({ x: 5 * 3600, y: 5 });
	});
});
