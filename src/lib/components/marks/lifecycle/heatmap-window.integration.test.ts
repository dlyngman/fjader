/**
 * Integration test: a mark binned on both axes (a heatmap) over a window of
 * its x bins. The window is a row filter on x's source: the cells inside it
 * are the unwindowed query's, with the same counts, and the cells far
 * outside are not read. The filter is on x even when y's bins come first.
 * Runs against native DuckDB.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import duckdb from 'duckdb';
import { count, sql } from '@uwdata/mosaic-sql';
import { bin } from '$lib/sql/bin';
import { TransformCompiler } from '$lib/transforms/TransformCompiler';
import { assembleMarkSQL, buildQueryParts } from '$lib/query-engine/query-builder';
import type { BinPadding, BinWindow, MarkConfig } from '$lib/types';

interface DB {
	run(sql: string): Promise<void>;
	all(sql: string): Promise<Record<string, unknown>[]>;
	close(): Promise<void>;
}

function openDB(): DB {
	const db = new duckdb.Database(':memory:');
	return {
		run: (q) => new Promise((res, rej) => db.run(q, (e: Error | null) => (e ? rej(e) : res()))),
		all: (q) =>
			new Promise((res, rej) =>
				db.all(q, (e: Error | null, rows: Record<string, unknown>[]) => (e ? rej(e) : res(rows)))
			),
		close: () => new Promise((res, rej) => db.close((e: Error | null) => (e ? rej(e) : res())))
	};
}

// A day of rows, one a minute; v cycles 0..49.
const T0 = Date.UTC(2030, 0, 1) / 1000;
const MIN_MS = Date.UTC(2030, 0, 1);
const MINUTES = 24 * 60;
const MAX_MS = MIN_MS + (MINUTES - 1) * 60_000;
const SEED_SQL = `
CREATE TABLE hm AS
SELECT TIMESTAMP '2030-01-01' + INTERVAL (i) MINUTE AS t, CAST(i % 50 AS DOUBLE) AS v
FROM range(${MINUTES}) r(i);
`;

let db: DB;
beforeAll(async () => {
	db = openDB();
	await db.run(SEED_SQL);
});
afterAll(async () => db.close());

const INFO = {
	t: { min: MIN_MS, max: MAX_MS, type: 'date' },
	v: { min: 0, max: 49, type: 'number' }
};

async function cells(binWindow: BinWindow | null): Promise<Record<string, unknown>[]> {
	const select: Record<string, unknown> = {};
	const bins: Record<string, BinPadding> = {};
	// y's bins first: the window must still be x's.
	for (const [channel, offset] of [
		['y1', 0],
		['y2', 1]
	] as const) {
		const node = bin('v', { step: 10, offset });
		select[channel] = node.resolve(INFO, 'linear');
		bins[channel] = node.padding(INFO, 'linear', null, 1, null)!;
	}
	for (const [channel, offset] of [
		['x1', 0],
		['x2', 1]
	] as const) {
		const node = bin('t', { interval: 'hour' as never, offset });
		const bucket = node.resolve(INFO, 'time');
		select[channel] = sql`CAST((epoch(${bucket}) - ${T0}) AS REAL)`;
		bins[channel] = node.padding(INFO, 'time', null, 1, T0)!;
	}
	select.fill = count();
	const compiler = new TransformCompiler([], { markType: 'rect', table: 'hm' } as MarkConfig);
	const parts = buildQueryParts(select, null, compiler.hasSQLTransforms());
	parts.bins = bins;
	// The one assembly the engine sends: it adds the window's source filter.
	lastSql = assembleMarkSQL({
		table: 'hm',
		parts,
		schema: null,
		transformCompiler: compiler,
		filter: [],
		binWindow,
		cast: true
	})!;
	return db.all(lastSql);
}
let lastSql = '';

const key = (r: Record<string, unknown>) => `${Number(r.x1)}|${Number(r.y1)}`;
const HOUR = 3600;

describe('a heatmap over a window of its x bins', () => {
	it('has the unwindowed query’s cells inside the window, and none far outside', async () => {
		const all = await cells(null);
		// Hours 10 to 13 of the day, in the bins' units (epoch ms).
		const window: BinWindow = [MIN_MS + 10 * HOUR * 1000, MIN_MS + 14 * HOUR * 1000];
		const windowed = await cells(window);
		expect(lastSql).toMatch(/"t" >=/);
		expect(lastSql).not.toMatch(/"v" >=/);

		const lo = MIN_MS / 1000 - T0 + 10 * HOUR;
		const hi = MIN_MS / 1000 - T0 + 14 * HOUR;
		const inside = (r: Record<string, unknown>) => Number(r.x1) >= lo && Number(r.x1) < hi;
		const byKey = new Map(windowed.map((r) => [key(r), Number(r.fill)]));
		const expectedInside = all.filter(inside);
		expect(expectedInside.length).toBe(4 * 5);
		for (const r of expectedInside) expect(byKey.get(key(r))).toBe(Number(r.fill));

		// A bin of margin each side at most (binWindowSourceFilter's: one before
		// the first bucket, one past the last): the rest of the day is not read.
		for (const r of windowed) {
			expect(Number(r.x1)).toBeGreaterThanOrEqual(lo - HOUR);
			expect(Number(r.x1)).toBeLessThanOrEqual(hi + HOUR);
		}
		expect(windowed.length).toBeLessThan(all.length / 3);
	});
});
