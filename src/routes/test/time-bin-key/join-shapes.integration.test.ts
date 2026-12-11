/**
 * A padded time histogram's rows are joined to their slots on the bin's exact
 * edge (`__dplot_edge_x1`, which the query selects anyway). Until 2026-12-11
 * they were joined on the bucket's instant, a `__dplot_bucket0` column the
 * grouped query carried for it alone. join-shapes.json holds both forms as
 * /test/time-bin-key's "Run join" timed them: `bucket`, the library's query
 * then, and `edge`, the same query with only the join changed and the bucket
 * column dropped (equal on DuckDB 1.3.2 within the runs' spread).
 *
 * Checks, on native DuckDB, that the query `assembleQuery` writes now joins
 * on the edge and returns the same rows as the bucket form did (ten years of
 * data, a year's window, bins a day and an hour wide).
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import duckdb from 'duckdb';
import { count, sql } from '@uwdata/mosaic-sql';
import { bin } from '$lib/sql/bin';
import { dense } from '$lib/transforms';
import { TransformCompiler } from '$lib/transforms/TransformCompiler';
import {
	assembleQuery,
	buildQueryParts,
	castNumeric
} from '$lib/components/marks/lifecycle/query-builder';
import type { BinPadding, BinWindow, MarkConfig } from '$lib/types';
import snapshot from './join-shapes.json';

// As the page's table: ten years from 2015, the origin its first second.
const T0 = Date.UTC(2015, 0, 1) / 1000;
const MAX_MS = (T0 + 315360000) * 1000;
const WINDOW: BinWindow = [Date.UTC(2023, 2, 20), Date.UTC(2024, 2, 19)];
const INFO = { t: { min: T0 * 1000, max: MAX_MS, type: 'date' } };

let db: duckdb.Database;
const all = (q: string) =>
	new Promise<Record<string, unknown>[]>((res, rej) =>
		db.all(q, (e: Error | null, rows: Record<string, unknown>[]) => (e ? rej(e) : res(rows)))
	);

beforeAll(async () => {
	db = new duckdb.Database(':memory:');
	await all(`
		CREATE TABLE big AS
		SELECT TIMESTAMP '2015-01-01' + INTERVAL (CAST(hash(i) % 315360000 AS BIGINT)) SECOND AS t
		FROM range(200000) r(i)
	`);
});

afterAll(() => new Promise<void>((res) => db.close(() => res())));

/** A histogram of `t` in bins `interval` wide, padded over the window, as assembleQuery writes it. */
function today(interval: 'day' | 'hour'): string {
	const select: Record<string, unknown> = {};
	const bins: Record<string, BinPadding> = {};
	for (const [channel, offset] of [
		['x1', 0],
		['x2', 1]
	] as const) {
		const node = bin('t', { interval: interval as never, offset });
		const bucket = node.resolve(INFO, 'time');
		select[channel] = sql`CAST((epoch(${bucket}) - ${T0}) AS REAL)`;
		bins[channel] = node.padding(INFO, 'time', null, 1, T0)!;
	}
	select.y = count();
	const compiler = new TransformCompiler([dense()], {
		markType: 'recty',
		table: 'big',
		x: 'x1',
		y: 'y'
	} as MarkConfig);
	const parts = buildQueryParts(select, null, compiler.hasSQLTransforms());
	parts.bins = bins;
	const selectDef: Record<string, unknown> = {};
	for (const [channel, expr] of Object.entries(parts.selectDef)) {
		selectDef[channel] = castNumeric(expr, null);
	}
	const query = assembleQuery({
		table: 'big',
		parts: { ...parts, selectDef },
		filter: [],
		transformCompiler: compiler,
		binWindow: WINDOW
	});
	return query.toString();
}

const SHAPES = { paddedDay: 'day', paddedHour: 'hour' } as const;

describe('a padded time histogram joined on the exact edge', () => {
	it('returns the same rows as the bucket join did', async () => {
		for (const [shape, interval] of Object.entries(SHAPES)) {
			const sql = today(interval);
			expect(sql).toContain('ON a."__dplot_edge_x1" = ');
			expect(sql).not.toContain('__dplot_bucket');
			const now = await all(sql);
			const before = await all(snapshot.bucket[shape as keyof typeof SHAPES]);
			expect(now.length).toBeGreaterThan(300);
			expect(now.reduce((n, r) => n + Number(r.y), 0)).toBeGreaterThan(0);
			expect(now).toEqual(before);
		}
	});
});
