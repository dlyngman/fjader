/**
 * A time value's two words from SQL: whole seconds and nanoseconds from an
 * origin, exact to the microsecond a TIMESTAMP holds, before the origin as
 * after it, a NULL as its sentinel. Run in the tests' DuckDB; the browser's
 * is checked on /test/time-precision (SQL split).
 */
import { describe, it, expect, afterAll } from 'vitest';
import duckdb from 'duckdb';
import { timeWordsSql, timeWordsOf } from './time-words';
import { deriveReference, TIME_NULL_NS } from '$lib/gpu/time-derive';

const db = new duckdb.Database(':memory:');
const all = (sql: string) =>
	new Promise<Record<string, unknown>[]>((res, rej) =>
		db.all(sql, (e: Error | null, rows: Record<string, unknown>[]) => (e ? rej(e) : res(rows)))
	);
afterAll(() => new Promise<void>((res) => db.close(() => res())));

const ORIGIN = Date.parse('2015-01-01T00:00:00Z') / 1000;
/** Microseconds from the origin: around it, across seconds, far either side. */
const CASES = [
	0n,
	1n,
	999_999n,
	1_000_000n,
	1_000_001n,
	-1n,
	-999_999n,
	-1_000_000n,
	-1_000_001n,
	-2_000_000n,
	123_456_789_012n,
	-123_456_789_012n,
	// Sixty years either side, at a microsecond.
	60n * 365n * 86400n * 1_000_000n + 250_001n,
	-(60n * 365n * 86400n * 1_000_000n) - 250_001n
];

describe('a time value’s two words from SQL', () => {
	it('are whole seconds and nanoseconds from the origin, exact, either side of it', async () => {
		const values = CASES.map(
			(us) => `(make_timestamp(${BigInt(ORIGIN) * 1_000_000n + us}), ${us}::BIGINT)`
		).join(', ');
		await all(`CREATE OR REPLACE TABLE t AS SELECT * FROM (VALUES ${values}) v(ts, us)`);
		const w = timeWordsSql('ts', ORIGIN);
		const rows = await all(
			`SELECT us, ${w.seconds} AS s, ${w.nanos} AS n, typeof(${w.seconds}) AS ts, typeof(${w.nanos}) AS tn FROM t`
		);
		expect(rows.length).toBe(CASES.length);
		for (const r of rows) {
			const us = BigInt(r.us as bigint | number);
			const want = timeWordsOf(us);
			expect([Number(r.s), Number(r.n)], `at ${us} µs`).toEqual([want.seconds, want.nanos]);
			expect(Number(r.n)).toBeGreaterThanOrEqual(0);
			expect(Number(r.n)).toBeLessThan(1e9);
			// The instant again, exactly.
			expect(BigInt(Number(r.s)) * 1_000_000n + BigInt(Number(r.n)) / 1000n).toBe(us);
			expect([r.ts, r.tn]).toEqual(['INTEGER', 'INTEGER']);
		}
	});

	it('are a NULL’s sentinel, never NULL', async () => {
		const w = timeWordsSql('ts', ORIGIN);
		const [r] = await all(
			`SELECT ${w.seconds} AS s, ${w.nanos} AS n FROM (SELECT CAST(NULL AS TIMESTAMP) AS ts)`
		);
		expect([Number(r.s), Number(r.n)]).toEqual([0, TIME_NULL_NS]);
		expect(deriveReference(Number(r.s), Number(r.n), 0, 0)).toBeNaN();
	});

	it('take a DATE, and an expression', async () => {
		const w = timeWordsSql(`DATE '2015-01-02' + INTERVAL 1 HOUR`, ORIGIN);
		const [r] = await all(`SELECT ${w.seconds} AS s, ${w.nanos} AS n`);
		expect([Number(r.s), Number(r.n)]).toEqual([86400 + 3600, 0]);
	});

	it('refuse an origin that is not whole seconds', () => {
		expect(() => timeWordsSql('ts', 0.5)).toThrow();
	});
});
