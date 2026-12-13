/**
 * Integration test: a mark's tooltip copy (copyFromQuery) of a query that
 * counts a time channel from an origin near the view (QueryParts.timeOrigins),
 * against native DuckDB. The copy holds the scale's own seconds: the origin
 * added back to the channel, in DOUBLE.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import duckdb from 'duckdb';
import { copyFromQuery } from './tooltip-copy';

let db: duckdb.Database;
const all = (q: string) =>
	new Promise<Record<string, unknown>[]>((res, rej) =>
		db.all(q, (e: Error | null, rows: Record<string, unknown>[]) => (e ? rej(e) : res(rows)))
	);

// The scale's origin t0, in whole epoch seconds; rows ten years after it,
// and an origin near them (seconds from t0).
const T0 = Date.UTC(2024, 0, 1) / 1000;
const FAR = Date.UTC(2034, 0, 1) / 1000;
const ORIGIN = FAR - T0 - 30;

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

/** A raw-row mark's query shape, its time channel counted from ORIGIN. */
const QUERY = `SELECT CAST(epoch(ts) - ${T0 + ORIGIN} AS REAL) AS "x", y AS "y" FROM ev`;

const copy = (table: string, timeOrigins?: { x?: number }) =>
	copyFromQuery({
		table,
		query: QUERY,
		select: { x: 'ts', y: 'y' },
		resolved: {},
		schema: null,
		sorted: false,
		gaps: false,
		timeOrigins
	});

describe('a tooltip copy of a query counted from a time origin', () => {
	it('holds x as the scale’s own seconds, exact near the origin', async () => {
		await all(copy('_tt_ev', { x: ORIGIN }));
		const rows = await all(`SELECT x, y FROM _tt_ev ORDER BY y`);
		const ten = FAR - T0;
		expect(rows.map((r) => r.x)).toEqual([ten, ten + 1.25, null]);
	});

	it('holds the offsets as they are without one', async () => {
		await all(copy('_tt_ev2'));
		const rows = await all(`SELECT x FROM _tt_ev2 ORDER BY y`);
		expect(rows.slice(0, 2).map((r) => r.x)).toEqual([30, 31.25]);
	});
});
