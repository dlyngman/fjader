/**
 * Integration test: does an interval evaluated on the GPU select the rows the
 * database selects? Against native DuckDB.
 *
 * The GPU holds a column as f32 (`COALESCE(CAST(col AS REAL), NaN)`) and
 * passes a row when `lo <= value <= hi` against bounds rounded inwards to f32
 * (mask-clauses.ts); a NaN never passes. That comparison is written here in
 * SQL, in REAL, and counted against the brush's own predicate, `col BETWEEN
 * lo AND hi` at the column's type.
 *
 * Exact for REAL and for integers below 2^24. For a DOUBLE and for a larger
 * integer it can differ, and only by rows within one f32 step of a bound:
 * counted here, so the size of it is a number and not a guess.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import duckdb from 'duckdb';
import { f32AtLeast, f32AtMost, f32IntervalSql, maskedClauseSql } from './mask-clauses';

let db: duckdb.Database;
const all = (sql: string) =>
	new Promise<Record<string, unknown>[]>((res, rej) =>
		db.all(sql, (e: Error | null, rows: Record<string, unknown>[]) => (e ? rej(e) : res(rows)))
	);
const one = async (sql: string) => Number((await all(sql))[0].n);

const ROWS = 50000;

beforeAll(async () => {
	db = new duckdb.Database(':memory:');
	// Every 13th row NULL. `d` and `big` hold values an f32 cannot: decimals
	// with more digits, integers past 2^24.
	await all(`
		CREATE TABLE t AS SELECT
			CASE WHEN i % 13 = 0 THEN NULL ELSE (i % 3000 - 1500)::SMALLINT END AS small,
			CASE WHEN i % 13 = 0 THEN NULL ELSE (hash(i) % 10000000)::INTEGER END AS medium,
			CASE WHEN i % 13 = 0 THEN NULL ELSE (random() * 2000 - 1000)::REAL END AS r,
			CASE WHEN i % 13 = 0 THEN NULL ELSE random() * 2000 - 1000 END AS d,
			CASE WHEN i % 13 = 0 THEN NULL ELSE 16777216 + (hash(i) % 1000000)::BIGINT END AS big
		FROM range(${ROWS}) r(i)
	`);
});

afterAll(() => new Promise<void>((res) => db.close(() => res())));

/** The brush's own predicate, at the column's type. */
const inSql = (column: string, lo: number, hi: number) =>
	one(`SELECT count(*)::DOUBLE AS n FROM t WHERE ${column} BETWEEN ${lo} AND ${hi}`);

/** What the mask kernel computes, in REAL. */
const onGpu = (column: string, lo: number, hi: number) => {
	const v = `COALESCE(CAST(${column} AS REAL), 'NaN'::REAL)`;
	return one(
		`SELECT count(*)::DOUBLE AS n FROM t WHERE NOT isnan(${v}) ` +
			`AND ${v} >= CAST(${f32AtLeast(lo)} AS REAL) AND ${v} <= CAST(${f32AtMost(hi)} AS REAL)`
	);
};

/** Bounds as a brush gives them: doubles from a pixel, rarely an f32. */
const BOUNDS: [number, number][] = [
	[-1000.1, 1000.1],
	[-250.37, 617.0000001],
	[0.1, 0.7],
	[12.37, 12.38],
	[-0.3333333333333333, 333.3333333333333],
	[100, 200],
	[-1500, 1499]
];

describe.each(['small', 'medium', 'r'])('an interval on %s (exact)', (column) => {
	it.each(BOUNDS)('agrees with the database for [%f, %f]', async (lo, hi) => {
		const scale = column === 'medium' ? 5000 : 1;
		const [a, b] = [lo * scale, hi * scale];
		expect(await onGpu(column, a, b)).toBe(await inSql(column, a, b));
	});

	it('agrees at a bound that is a value of the column', async () => {
		const [{ lo, hi }] = (await all(
			`SELECT quantile_disc(${column}, 0.2)::DOUBLE AS lo, quantile_disc(${column}, 0.8)::DOUBLE AS hi FROM t`
		)) as { lo: number; hi: number }[];
		const n = await inSql(column, lo, hi);
		expect(n).toBeGreaterThan(0);
		expect(await onGpu(column, lo, hi)).toBe(n);
	});

	it('never passes a NULL', async () => {
		const nulls = await one(`SELECT count(*)::DOUBLE AS n FROM t WHERE ${column} IS NULL`);
		expect(nulls).toBeGreaterThan(0);
		expect(await onGpu(column, -1e30, 1e30)).toBe(ROWS - nulls);
	});
});

describe('an interval on a DOUBLE or a large integer (within one f32 step)', () => {
	it('differs for a row between a bound and the f32 it rounds to', async () => {
		// 0.1 as a double is below the f32 nearest it; a lower bound just above
		// 0.1 excludes the row in SQL, while its f32 is at the rounded bound.
		await all(`CREATE OR REPLACE TABLE edge AS SELECT 0.1::DOUBLE AS d`);
		const lo = 0.1 + 1e-12;
		const sql = await one(`SELECT count(*)::DOUBLE AS n FROM edge WHERE d BETWEEN ${lo} AND 1`);
		const gpu = await one(
			`SELECT count(*)::DOUBLE AS n FROM edge WHERE CAST(d AS REAL) >= CAST(${f32AtLeast(lo)} AS REAL)`
		);
		expect([sql, gpu]).toEqual([0, 1]);
	});

	it.each(['d', 'big'])('on %s, only by rows within a step of a bound', async (column) => {
		const scale = column === 'big' ? 17000 : 1;
		let differing = 0;
		for (const [lo, hi] of BOUNDS) {
			const [a, b] =
				column === 'big' ? [16777216 + Math.abs(lo) * scale, 16777216 + 1e6] : [lo, hi];
			const v = `COALESCE(CAST(${column} AS REAL), 'NaN'::REAL)`;
			const gpu = `(NOT isnan(${v}) AND ${v} >= CAST(${f32AtLeast(a)} AS REAL) AND ${v} <= CAST(${f32AtMost(b)} AS REAL))`;
			const sql = `(${column} BETWEEN ${a} AND ${b})`;
			// A step of f32 at these magnitudes is at most 2^-13 for |d| < 1024
			// and 2 for the integers just past 2^24.
			const step = column === 'big' ? 2 : 2 ** -13;
			const rows = await all(
				`SELECT count(*)::DOUBLE AS n, ` +
					`count(*) FILTER (WHERE least(abs(${column} - ${a}), abs(${column} - ${b})) > ${step})::DOUBLE AS far ` +
					`FROM t WHERE ${column} IS NOT NULL AND ${gpu} IS DISTINCT FROM ${sql}`
			);
			differing += Number(rows[0].n);
			expect(Number(rows[0].far)).toBe(0);
		}
		// Said, not hidden: how many of the rows × bounds differed.
		console.info(
			`mask agreement, ${column}: ${differing} of ${ROWS * BOUNDS.length} row tests differ`
		);
		expect(differing).toBeLessThan(ROWS * BOUNDS.length * 0.001);
	});
});

describe("an interval as a lookup's SQL (f32IntervalSql)", () => {
	/** The rows the GPU passes against the rows the SQL passes: how many differ, either way. */
	const disagreeing = (column: string, lo: number, hi: number) => {
		const v = `COALESCE(CAST(${column} AS REAL), 'NaN'::REAL)`;
		const gpu = `(NOT isnan(${v}) AND ${v} >= CAST(${f32AtLeast(lo)} AS REAL) AND ${v} <= CAST(${f32AtMost(hi)} AS REAL))`;
		const lookup = `COALESCE((${f32IntervalSql({ id: '', column, lo: f32AtLeast(lo), hi: f32AtMost(hi) })}), false)`;
		return one(`SELECT count(*)::DOUBLE AS n FROM t WHERE ${gpu} IS DISTINCT FROM ${lookup}`);
	};

	it.each(['small', 'medium', 'r', 'd', 'big'])(
		'passes exactly the rows the GPU passes on %s, at every bound',
		async (column) => {
			for (const [lo, hi] of BOUNDS) {
				const [a, b] =
					column === 'big'
						? [16777216 + Math.abs(lo) * 17000, 16777216 + 1e6]
						: column === 'medium'
							? [lo * 5000, hi * 5000]
							: [lo, hi];
				expect(await disagreeing(column, a, b)).toBe(0);
			}
		}
	);

	it('is a 2D brush as both axes, and a category set as its own predicate', () => {
		const brush = {
			predicate: 'x',
			value: null,
			categorical: null,
			schema: { kind: 'range', xColumn: 'd', yColumn: 'r', xValues: [0.1, 0.7], yValues: [-1, 1] }
		};
		const sql = maskedClauseSql(brush as never, () => true);
		expect(sql).toContain('CAST("d" AS REAL) >= CAST(');
		expect(sql).toContain('CAST("r" AS REAL) <= CAST(1 AS REAL)');
		const toggle = {
			predicate: `"cat" IN ('a')`,
			value: null,
			categorical: { key: 'cat', values: new Set(['a']) },
			schema: null
		};
		expect(
			maskedClauseSql(
				toggle as never,
				() => true,
				() => true
			)
		).toBe(`"cat" IN ('a')`);
	});
});
