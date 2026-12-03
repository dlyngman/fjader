/**
 * A time axis's origin, on both sides of the query: SQL draws a row at
 * `epoch(col) - originSeconds`, JS turns that offset back into a date for
 * ticks, tooltips, pins and brushes. The two agree only when the origin is a
 * whole second, since DuckDB's epoch() keeps the fraction.
 */
import { describe, it, expect, afterAll } from 'vitest';
import duckdb from 'duckdb';
import { column } from '@uwdata/mosaic-sql';
import { TimeScaleState } from './TimeScaleState.svelte';
import { buildColumnRef } from '$lib/interactors/brush-utils';

const db = new duckdb.Database(':memory:');
const all = (sql: string) =>
	new Promise<Record<string, unknown>[]>((res, rej) =>
		db.all(sql, (e: Error | null, rows: Record<string, unknown>[]) => (e ? rej(e) : res(rows)))
	);
afterAll(() => new Promise<void>((res) => db.close(() => res())));

// The earliest row 750 ms into a second: the origin's fraction, before.
const rows = ['2024-03-01T00:00:00.750Z', '2024-03-01T12:00:30.250Z', '2024-03-02T06:15:00.000Z'];

describe('a time origin with a sub-second earliest row', () => {
	it('is a whole second', () => {
		const scale = new TimeScaleState('t', [0, 1], 'time', [10, 100], {}, null);
		scale.addDatetimeExtent([new Date(rows[0]), new Date(rows[2])], 'm', { instant: true });
		expect(scale.t0!.toISOString()).toBe('2024-03-01T00:00:00.000Z');
		expect(scale.originSeconds).toBe(Date.parse('2024-03-01T00:00:00Z') / 1000);
	});

	it("SQL's offsets name the rows' own instants in JS", async () => {
		const scale = new TimeScaleState('t', [0, 1], 'time', [10, 100], {}, null);
		scale.addDatetimeExtent([new Date(rows[0]), new Date(rows[2])], 'm', { instant: true });
		await all(
			`CREATE OR REPLACE TABLE times AS SELECT * FROM (VALUES ${rows
				.map((r) => `(TIMESTAMP '${r.replace('T', ' ').replace('Z', '')}')`)
				.join(', ')}) t(ts)`
		);
		const offset = buildColumnRef(column('ts'), scale)!;
		const result = await all(`SELECT epoch(ts) AS s, ${offset} AS o FROM times ORDER BY ts`);

		// DuckDB keeps the fraction: what an origin with one would have shifted.
		expect(Number(result[0].s) % 1).toBeCloseTo(0.75, 6);
		result.forEach((row, i) => {
			expect(scale.offsetToDate(Number(row.o))!.getTime()).toBe(Date.parse(rows[i]));
			expect(scale.dateToOffset(new Date(rows[i]))).toBe(Number(row.o));
		});
	});
});
