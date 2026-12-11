/**
 * A time value's exact form from SQL: the instant's microseconds since the
 * epoch, one BIGINT, for a TIMESTAMP, a TIMESTAMPTZ (whatever the session's
 * zone) and a DATE, a NULL as its sentinel. Run in the tests' DuckDB; the
 * browser's is checked on /test/time-precision (SQL split).
 */
import { describe, it, expect, afterAll } from 'vitest';
import duckdb from 'duckdb';
import { timeMicrosSql } from './time-micros';
import { deriveReference, TIME_NULL_MICROS } from '$lib/gpu/time-derive';

const db = new duckdb.Database(':memory:');
const all = (sql: string) =>
	new Promise<Record<string, unknown>[]>((res, rej) =>
		db.all(sql, (e: Error | null, rows: Record<string, unknown>[]) => (e ? rej(e) : res(rows)))
	);
afterAll(() => new Promise<void>((res) => db.close(() => res())));

const ORIGIN = BigInt(Date.parse('2015-01-01T00:00:00Z')) * 1000n;
/** Microseconds since the epoch: around an instant, across seconds, far either side, before 1970. */
const CASES = [
	0n,
	1n,
	-1n,
	ORIGIN,
	ORIGIN + 1n,
	ORIGIN + 999_999n,
	ORIGIN + 1_000_001n,
	ORIGIN - 1n,
	ORIGIN - 1_000_001n,
	ORIGIN + 123_456_789_012n,
	// A hundred and fifty years either side of it, at a microsecond: past what 32 bits of seconds hold.
	ORIGIN + 150n * 365n * 86400n * 1_000_000n + 250_001n,
	ORIGIN - 150n * 365n * 86400n * 1_000_000n - 250_001n
];

describe('a time value’s exact form from SQL', () => {
	it('is the instant’s microseconds since the epoch, a BIGINT, exact', async () => {
		const values = CASES.map((us) => `(make_timestamp(${us}), CAST(${us} AS BIGINT))`).join(', ');
		await all(`CREATE OR REPLACE TABLE t AS SELECT * FROM (VALUES ${values}) v(ts, us)`);
		const m = timeMicrosSql('ts');
		const rows = await all(`SELECT us, ${m} AS m, typeof(${m}) AS tm FROM t`);
		expect(rows.length).toBe(CASES.length);
		for (const r of rows) {
			expect(BigInt(r.m as bigint | number), `at ${r.us} µs`).toBe(BigInt(r.us as bigint | number));
			expect(r.tm).toBe('BIGINT');
		}
	});

	it('is a NULL’s sentinel, never NULL', async () => {
		const m = timeMicrosSql('ts');
		const [r] = await all(
			`SELECT CAST(${m} AS VARCHAR) AS m FROM (SELECT CAST(NULL AS TIMESTAMP) AS ts)`
		);
		expect(BigInt(r.m as string)).toBe(TIME_NULL_MICROS);
		expect(deriveReference(BigInt(r.m as string), 0n)).toBeNaN();
	});

	it('takes a DATE, and an expression', async () => {
		const m = timeMicrosSql(`DATE '2015-01-02' + INTERVAL 1 HOUR`);
		const [r] = await all(`SELECT ${m} AS m`);
		expect(BigInt(r.m as bigint | number)).toBe(ORIGIN + (86400n + 3600n) * 1_000_000n);
	});

	it('is a TIMESTAMPTZ’s own instant, whatever the session’s time zone', async () => {
		const m = timeMicrosSql('ts');
		const out: bigint[] = [];
		for (const zone of ['UTC', 'America/New_York', 'Asia/Tokyo']) {
			await all(`SET TimeZone = '${zone}'`);
			const [r] = await all(
				`SELECT ${m} AS m FROM (SELECT TIMESTAMPTZ '2015-01-01 00:00:00.000001+00' AS ts)`
			);
			out.push(BigInt(r.m as bigint | number));
		}
		await all(`SET TimeZone = 'UTC'`);
		expect(out).toEqual([ORIGIN + 1n, ORIGIN + 1n, ORIGIN + 1n]);
	});
});
