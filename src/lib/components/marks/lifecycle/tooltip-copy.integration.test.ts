/**
 * Integration test: a mark's tooltip copy (copyFromQuery) of a query that
 * carries a time channel's exact microseconds, against native DuckDB. The
 * channel is replaced by its exact value from them, and they themselves stay
 * out of the copy: a NULL instant's (the least BIGINT) would make reading the
 * row through the Arrow reader throw.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import duckdb from 'duckdb';
import { tableFromArrays } from '@uwdata/flechette';
import { copyFromQuery } from './tooltip-copy';
import { timeMicrosSql } from '$lib/sql/time-micros';

let db: duckdb.Database;
const all = (q: string) =>
	new Promise<Record<string, unknown>[]>((res, rej) =>
		db.all(q, (e: Error | null, rows: Record<string, unknown>[]) => (e ? rej(e) : res(rows)))
	);

// The scale's origin, in whole epoch seconds, and rows ten years after it.
const T0 = Date.UTC(2024, 0, 1) / 1000;
const FAR = Date.UTC(2034, 0, 1) / 1000;

beforeAll(async () => {
	db = new duckdb.Database(':memory:');
	await all(`
		CREATE TABLE ev AS SELECT * FROM (VALUES
			(make_timestamp(${FAR * 1e6}::BIGINT), 1.0),
			(make_timestamp(${(FAR + 1) * 1e6 + 250000}::BIGINT), 2.0),
			(NULL::TIMESTAMP, 3.0)
		) v(ts, y)
	`);
});

afterAll(() => new Promise<void>((res) => db.close(() => res())));

/** A raw-row mark's query shape: the f32 offset, the measure, the exact microseconds. */
const QUERY =
	`SELECT CAST(epoch(ts) - ${T0} AS REAL) AS "x", y AS "y", ` +
	`${timeMicrosSql('ts')} AS "__fj_us_x" FROM ev`;

describe('a tooltip copy of a query with exact time values', () => {
	it('takes x exactly from the microseconds, and leaves them out', async () => {
		await all(
			copyFromQuery({
				table: '_tt_ev',
				query: QUERY,
				select: { x: 'ts', y: 'y' },
				resolved: {},
				schema: null,
				sorted: false,
				gaps: false,
				timeOrigin: () => T0
			})
		);
		const columns = await all(`SELECT column_name FROM (DESCRIBE _tt_ev)`);
		expect(columns.map((c) => c.column_name)).toEqual(['x', 'y']);
		const rows = await all(`SELECT x, y FROM _tt_ev ORDER BY y`);
		const ten = FAR - T0;
		expect(rows.map((r) => r.x)).toEqual([ten, ten + 1.25, NaN]);
	});

	it('is left as it was without an origin: no microseconds, the f32 cast', async () => {
		await all(
			copyFromQuery({
				table: '_tt_ev2',
				query: QUERY,
				select: { x: 'ts', y: 'y' },
				resolved: {},
				schema: null,
				sorted: false,
				gaps: false
			})
		);
		const columns = await all(`SELECT column_name FROM (DESCRIBE _tt_ev2)`);
		expect(columns.map((c) => c.column_name)).toEqual(['x', 'y']);
	});
});

describe('the Arrow reader', () => {
	// Why the microseconds stay out: without BigInt, a row's int64 becomes a
	// number, and the least BIGINT is past what one holds exactly.
	it('throws reading a row whose int64 is the least BIGINT', () => {
		const table = tableFromArrays({
			us: BigInt64Array.from([1_800_000_000_000_000n, -(2n ** 63n)])
		});
		expect(table.at(0).us).toBe(1_800_000_000_000_000);
		expect(() => table.at(1)).toThrow(/exceeds/);
	});
});
