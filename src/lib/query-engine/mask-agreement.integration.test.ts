/**
 * Integration test: does an interval evaluated on the GPU select the rows the
 * database selects? Against native DuckDB.
 *
 * The GPU holds a column as f32 (`COALESCE(CAST(col AS REAL), NaN)`) and
 * passes a row when `lo <= value <= hi` against bounds rounded inwards to f32
 * (mask-clauses.ts); a NaN never passes. That comparison is written here in
 * SQL, in REAL, and counted against the brush's own predicate
 * (`intervalPredicate`, interactors/brush-utils.ts).
 *
 * Exact for REAL and for integers below 2^24. For a DOUBLE and for a larger
 * integer it can differ, and only by rows within one f32 step of a bound:
 * counted here, so the size of it is a number and not a guess.
 *
 * Exact for REAL because the brush rounds its bounds inwards for a REAL
 * column, as the mask does. A plain `col BETWEEN lo AND hi` is not: the
 * database rounds each bound to the NEAREST f32, and a row holding exactly
 * that value passes when the f32 lies outside the bound. Worse, DuckDB 1.4
 * converts a many-digit decimal literal to an f32 a step off the nearest about
 * one time in twelve, so every REAL constant here is `realLiteral`, read from
 * text. The data is seeded, and a row is planted at each f32 around each bound
 * (`edges`), so those cases are in every run and no run fails by chance.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import duckdb from 'duckdb';
import { column as columnRef } from '@uwdata/mosaic-sql';
import {
	f32AtLeast,
	f32AtMost,
	f32IntervalSql,
	maskedClauseSql,
	pointOf,
	realLiteral
} from './mask-clauses';
import { buildColumnRef, intervalPredicate } from '$lib/interactors/brush-utils';

let db: duckdb.Database;
const all = (sql: string) =>
	new Promise<Record<string, unknown>[]>((res, rej) =>
		db.all(sql, (e: Error | null, rows: Record<string, unknown>[]) => (e ? rej(e) : res(rows)))
	);
const one = async (sql: string) => Number((await all(sql))[0].n);

const ROWS = 50000;

beforeAll(async () => {
	db = new duckdb.Database(':memory:');
	// The same rows every run: `r` and `d` are random().
	await all(`SELECT setseed(0.42)`);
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

/** The brush's own predicate, as an interval control writes it. */
const brush = (column: string, lo: number, hi: number) =>
	String(intervalPredicate(columnRef(column), lo, hi));
const inSql = (column: string, lo: number, hi: number, table = 't') =>
	one(`SELECT count(*)::DOUBLE AS n FROM ${table} WHERE ${brush(column, lo, hi)}`);

/** What the mask kernel computes, in REAL. */
const onGpu = (column: string, lo: number, hi: number) => {
	const v = `COALESCE(CAST(${column} AS REAL), 'NaN'::REAL)`;
	return one(
		`SELECT count(*)::DOUBLE AS n FROM t WHERE NOT isnan(${v}) ` +
			`AND ${v} >= ${realLiteral(f32AtLeast(lo))} AND ${v} <= ${realLiteral(f32AtMost(hi))}`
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

describe('one value of an integer column, as a toggle selects it', () => {
	it('is the rows its own predicate selects, as an interval from the value to itself', async () => {
		for (const [column, values] of [
			['small', [-1500, -1, 0, 1, 1499, 9999]],
			['medium', [0, 61850, 9999999]],
			// Integers past 2^24 round onto it: none may pass for one below.
			['big', [2 ** 24 - 1]]
		] as const) {
			for (const value of values) {
				const predicate = `${column} IN (${value})`;
				const clause = {
					predicate,
					value: [[value]],
					categorical: { key: column, values: new Set([value]) }
				};
				const point = pointOf(clause, () => true);
				expect(point).toBe(value);
				const n = await one(`SELECT count(*)::DOUBLE AS n FROM t WHERE ${predicate}`);
				expect([column, value, await onGpu(column, point!, point!)]).toEqual([column, value, n]);
			}
		}
	});
});

describe("a brush's predicate at the f32 values around its bounds", () => {
	// For each bound: the f32 nearest it, the nearest not below and the nearest
	// not above. One of the last two is the nearest, and lies OUTSIDE the bound
	// whenever the bound is not itself an f32.
	const around = (b: number) => [Math.fround(b), f32AtLeast(b), f32AtMost(b)];
	const ORIGIN = 1_600_000_000;
	/** What the bounds mean: the comparison in DOUBLE, where both sides are exact. */
	const exact = (expr: string, lo: number, hi: number, table: string) =>
		one(
			`SELECT count(*)::DOUBLE AS n FROM ${table} ` +
				`WHERE CAST(${expr} AS DOUBLE) BETWEEN CAST(${lo} AS DOUBLE) AND CAST(${hi} AS DOUBLE)`
		);

	beforeAll(async () => {
		const values = [...new Set(BOUNDS.flat().flatMap(around))];
		const rows = values.map((v) => `(${realLiteral(v)}, CAST('${v}' AS DOUBLE))`).join(', ');
		await all(`CREATE TABLE edges AS SELECT * FROM (VALUES ${rows}) AS v(r, d)`);
		// A time axis's column: timestamps at those offsets from the scale's origin.
		await all(
			`CREATE TABLE times AS SELECT to_timestamp(${ORIGIN} + d) AS ts FROM edges ` +
				`UNION ALL SELECT to_timestamp(${ORIGIN} + r * 1000) FROM t WHERE r IS NOT NULL`
		);
		// The same instants as a plain TIMESTAMP (UTC wall time).
		await all(`SET TimeZone = 'UTC'`);
		await all(
			`CREATE TABLE times_plain AS SELECT CAST(ts AT TIME ZONE 'UTC' AS TIMESTAMP) AS ts FROM times`
		);
	});

	it.each(BOUNDS)('a REAL column: exactly the rows in [%f, %f]', async (lo, hi) => {
		for (const table of ['edges', 't']) {
			const n = await inSql('r', lo, hi, table);
			expect(n).toBe(await exact('r', lo, hi, table));
			// And so the rows the GPU's mask passes.
			const v = `COALESCE(CAST(r AS REAL), 'NaN'::REAL)`;
			expect(n).toBe(
				await one(
					`SELECT count(*)::DOUBLE AS n FROM ${table} WHERE NOT isnan(${v}) ` +
						`AND ${v} >= ${realLiteral(f32AtLeast(lo))} AND ${v} <= ${realLiteral(f32AtMost(hi))}`
				)
			);
		}
	});

	it('where a plain BETWEEN differs: a row at an f32 next to a bound, on the wrong side', async () => {
		// What made this a brush's own predicate. Counted over the planted rows
		// and every pair of bounds: at least one pair passes a row it should not,
		// or drops one it should pass.
		let differing = 0;
		for (const [lo, hi] of BOUNDS) {
			const plain = await one(
				`SELECT count(*)::DOUBLE AS n FROM edges WHERE r BETWEEN ${lo} AND ${hi}`
			);
			if (plain !== (await exact('r', lo, hi, 'edges'))) differing++;
		}
		expect(differing).toBeGreaterThan(0);
	});

	it('writes an f32 into SQL exactly, where a decimal literal cast to REAL does not', async () => {
		// 0.699999988079071 is an f32. Kept as a statement of why realLiteral
		// reads text: if the cast is ever exact, this says so by failing. That
		// is THIS engine, the `duckdb` package the tests run. The browser runs
		// DuckDB-WASM's own (v1.3.2 at 1.30.0, with the same inexact cast), and
		// the two are upgraded apart: before dropping realLiteral, check the
		// browser's too (`/test/query-load?bounds=1` logs its version and this
		// very cast as `facts`).
		const [row] = await all(
			`SELECT ${realLiteral(0.699999988079071)}::DOUBLE AS text, CAST(0.699999988079071 AS REAL)::DOUBLE AS literal`
		);
		expect(row.text).toBe(0.699999988079071);
		expect(row.literal).not.toBe(0.699999988079071);
		const exactly = await all(
			`SELECT count(*)::DOUBLE AS n FROM edges WHERE CAST(r AS DOUBLE) <> d`
		);
		expect(Number(exactly[0].n)).toBe(0);
	});

	it.each(['d', 'small', 'medium', 'big'])(
		'selects the rows the plain comparison does on a %s column',
		async (column) => {
			for (const [lo, hi] of BOUNDS) {
				const scale = column === 'medium' ? 5000 : column === 'big' ? 17000 : 1;
				const [a, b] = [lo * scale, hi * scale];
				const table = column === 'd' ? 'edges' : 't';
				const plain = await one(
					`SELECT count(*)::DOUBLE AS n FROM ${table} WHERE ${column} BETWEEN ${a} AND ${b}`
				);
				expect(await inSql(column, a, b, table)).toBe(plain);
				if (column === 'd') expect(await inSql('d', a, b, 't')).toBe(await exact('d', a, b, 't'));
			}
		}
	);

	it.each(BOUNDS)(
		'a time axis: exactly the rows in [%f, %f], asked of the column',
		async (lo, hi) => {
			// Its offsets are exact (a DOUBLE from the instant's microseconds), and
			// the range is asked of the column against timestamp bounds: for a
			// TIMESTAMP, and for one WITH TIME ZONE (what to_timestamp makes) by its
			// microseconds, whatever the session's zone. No mask on the GPU holds a
			// time column today; when one does, it has this to agree with.
			const offsets = buildColumnRef('ts', { originSeconds: ORIGIN })!;
			const predicate = String(intervalPredicate(offsets, lo, hi));
			expect(predicate).toContain('make_timestamp');
			for (const table of ['times', 'times_plain']) {
				for (const zone of ['UTC', 'Asia/Tokyo']) {
					await all(`SET TimeZone = '${zone}'`);
					const n = await one(`SELECT count(*)::DOUBLE AS n FROM ${table} WHERE ${predicate}`);
					expect(n, `${table} in ${zone}`).toBe(await exact(String(offsets), lo, hi, table));
				}
			}
			await all(`SET TimeZone = 'UTC'`);
		}
	);

	it('a time axis ten years from its origin: the rows inside, where an f32 of the offset steps by 32 s', async () => {
		const TEN_YEARS = 10 * 365 * 86400;
		await all(
			`CREATE OR REPLACE TABLE far AS SELECT to_timestamp(${ORIGIN + TEN_YEARS} + i) AS ts, i FROM range(60) r(i)`
		);
		const offsets = buildColumnRef('ts', { originSeconds: ORIGIN })!;
		// Between rows: seconds 11 to 20 are inside.
		const predicate = String(intervalPredicate(offsets, TEN_YEARS + 10.2, TEN_YEARS + 20.7));
		const inside = await all(`SELECT i FROM far WHERE ${predicate} ORDER BY i`);
		expect(inside.map((r) => Number(r.i))).toEqual([11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
		// A brush narrower than a second, on one row.
		const one = String(intervalPredicate(offsets, TEN_YEARS + 29.9999, TEN_YEARS + 30.0001));
		expect((await all(`SELECT i FROM far WHERE ${one}`)).map((r) => Number(r.i))).toEqual([30]);
		// By the f32 offset, as it was: every row of the minute shares two or three values.
		const floats = await all(
			`SELECT count(DISTINCT CAST((epoch(ts) - ${ORIGIN}) AS REAL)) AS n FROM far`
		);
		expect(Number(floats[0].n)).toBeLessThan(4);
	});

	it('is planned as the plain comparison: the choice by type is made once, not per row', async () => {
		const plan = (await all(`EXPLAIN SELECT count(*) FROM t WHERE ${brush('r', 0.1, 0.7)}`))
			.map((row) => Object.values(row).join('\n'))
			.join('\n');
		expect(brush('r', 0.1, 0.7)).toContain('CASE');
		expect(plan).not.toContain('CASE');
		expect(plan).not.toContain('typeof');
		expect(plan).not.toMatch(/CAST\(r AS/);
		expect(plan).toMatch(/r\s*>=\s*0\.1/);
		const plans = async (where: string, table = 't') =>
			(await all(`EXPLAIN SELECT count(*) FROM ${table} WHERE ${where}`))
				.map((row) => Object.values(row).join('\n'))
				.join('\n');
		// A DOUBLE column runs the comparison it ran before.
		expect(await plans(brush('d', 12.37, 40.9))).toBe(await plans(`d BETWEEN 12.37 AND 40.9`));
		// An integer column is compared as it is, against the integers inside
		// the bounds: the plain comparison casts it to a DECIMAL on every row.
		expect(await plans(`small BETWEEN 12.37 AND 40.9`)).toContain('CAST(');
		// Bounds inside each column's values: outside them the planner answers
		// from the column's statistics, with no filter to look at.
		for (const [column, lo, hi, first] of [
			['small', 12.37, 40.9, 13],
			['medium', 61850.5, 204500.25, 61851]
		] as const) {
			const plan = await plans(brush(column, lo, hi));
			expect(plan).not.toContain('CASE');
			expect(plan).not.toContain('typeof');
			expect(plan).not.toContain('CAST(');
			expect(plan).toMatch(new RegExp(`${column}\\s*>=\\s*${first}`));
		}
	});
});

describe("a brush's predicate on integer columns of every width", () => {
	const SIGNED = ['ti', 'si', 'ii', 'bi', 'hi'];
	const UNSIGNED = ['uti', 'usi', 'uii', 'ubi', 'uhi'];
	// On integers, between them, below zero, wholly below zero, holding none,
	// and past what a BIGINT holds.
	const INT_BOUNDS: [number, number][] = [
		[12.37, 40.9],
		[13, 40],
		[-5.5, 40.9],
		[-0.5, 3.2],
		[-9.5, -2.5],
		[0.2, 0.8],
		// Below zero and holding no integer: its lower bound rounds to -0.
		[-0.5, -0.2],
		[5, 1e20]
	];

	beforeAll(async () => {
		await all(`
			CREATE TABLE ints AS SELECT
				(i % 200 - 100)::TINYINT AS ti, (i % 3000 - 1500)::SMALLINT AS si, (i - 5000)::INTEGER AS ii,
				(i - 5000)::BIGINT AS bi, (i - 5000)::HUGEINT AS hi,
				(i % 200)::UTINYINT AS uti, (i % 3000)::USMALLINT AS usi, i::UINTEGER AS uii,
				i::UBIGINT AS ubi, i::UHUGEINT AS uhi
			FROM range(10000) r(i)
		`);
		// Values past what the next signed type holds: an unsigned column cast to
		// one, as a negative literal makes DuckDB do, fails on these.
		await all(
			`INSERT INTO ints (ubi, uhi) VALUES (18446744073709551615::UBIGINT, 18446744073709551615::UHUGEINT * 4)`
		);
	});

	it.each([...SIGNED, ...UNSIGNED])('%s: the rows the plain comparison selects', async (column) => {
		for (const [lo, hi] of INT_BOUNDS) {
			const plain = await one(
				`SELECT count(*)::DOUBLE AS n FROM ints WHERE ${column} BETWEEN ${lo} AND ${hi}`
			);
			expect([lo, hi, await inSql(column, lo, hi, 'ints')]).toEqual([lo, hi, plain]);
		}
	});

	it.each([...SIGNED, ...UNSIGNED])(
		'%s: the same rows where the predicate is evaluated per row, not folded',
		async (column) => {
			// A bare WHERE lets the planner answer an empty interval without
			// looking at a row. Beside an OR (a padded preagg table's `__pad OR
			// (...)`) or as a value (a mask the database computes) every row is
			// compared, and a literal the column cannot be compared with fails.
			for (const [lo, hi] of INT_BOUNDS) {
				const plain = await one(
					`SELECT count(*)::DOUBLE AS n FROM ints WHERE ${column} BETWEEN ${lo} AND ${hi}`
				);
				const predicate = brush(column, lo, hi);
				const asValue = await one(
					`SELECT COALESCE(sum(CASE WHEN ${predicate} THEN 1 ELSE 0 END), 0)::DOUBLE AS n FROM ints`
				);
				const besideOr = await one(
					`SELECT count(*)::DOUBLE AS n FROM ints WHERE (${predicate}) OR ${column} IS NULL`
				);
				const nulls = await one(`SELECT count(*)::DOUBLE AS n FROM ints WHERE ${column} IS NULL`);
				expect([lo, hi, asValue, besideOr]).toEqual([lo, hi, plain, plain + nulls]);
			}
		}
	);

	it.each([...SIGNED, ...UNSIGNED])(
		'%s: compared as it is, no cast of the column',
		async (column) => {
			for (const [lo, hi] of [
				[12.37, 40.9],
				[-5.5, 40.9]
			]) {
				const plan = (await all(`EXPLAIN SELECT count(*) FROM ints WHERE ${brush(column, lo, hi)}`))
					.map((row) => Object.values(row).join('\n'))
					.join('\n');
				expect(plan).not.toContain('CASE');
				expect(plan).not.toContain('CAST(');
				expect(plan).toMatch(new RegExp(`${column}\\s*<=\\s*40`));
			}
		}
	);

	it('an unsigned column under a bound below zero: what a negative literal would do to it', async () => {
		// Why the unsigned branch starts at 0. UHUGEINT past 2^63 does not
		// convert to the signed type DuckDB picks; if it ever does, this fails.
		await expect(all(`SELECT count(*) FROM ints WHERE uhi BETWEEN -5 AND 40`)).rejects.toThrow(
			/Conversion Error/
		);
		expect(await inSql('uhi', -5.5, 40.9, 'ints')).toBe(41);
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
			`SELECT count(*)::DOUBLE AS n FROM edge WHERE CAST(d AS REAL) >= ${realLiteral(f32AtLeast(lo))}`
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
			const gpu = `(NOT isnan(${v}) AND ${v} >= ${realLiteral(f32AtLeast(a))} AND ${v} <= ${realLiteral(f32AtMost(b))})`;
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
		const gpu = `(NOT isnan(${v}) AND ${v} >= ${realLiteral(f32AtLeast(lo))} AND ${v} <= ${realLiteral(f32AtMost(hi))})`;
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
		expect(sql).toContain(`CAST("r" AS REAL) <= CAST('1' AS REAL)`);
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
