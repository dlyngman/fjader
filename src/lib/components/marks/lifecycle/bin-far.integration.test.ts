/**
 * Integration test: time bins far from the scale's origin. A bin's edges
 * reach the result as an f32 of seconds from the origin t0, which steps by
 * 32 s ten years out: one-second bins there share their edges' floats. The
 * bins themselves are exact (a bucket's timestamp), and a query must group,
 * pad and filter by THAT: each bucket one row, each padded slot one row with
 * its own count. Runs against native DuckDB.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import duckdb from 'duckdb';
import { count, sql } from '@uwdata/mosaic-sql';
import type { ExprNode } from '@uwdata/mosaic-sql';
import { bin } from '$lib/sql/bin';
import { dense, having } from '$lib/transforms';
import { TransformCompiler } from '$lib/transforms/TransformCompiler';
import { assembleQuery, buildQueryParts, castNumeric } from './query-builder';
import type { BinPadding, BinWindow, MarkConfig, Transform } from '$lib/types';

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

// The origin, and two minutes of rows ten years after it: one a second,
// every tenth second left out (an empty bin), every seventh second twice.
const T0 = Date.UTC(2024, 0, 1) / 1000;
const MIN_MS = Date.UTC(2034, 0, 1);
const SECONDS = 120;
const MAX_MS = MIN_MS + (SECONDS - 1) * 1000;
const present = (i: number) => i % 10 !== 3;
const twice = (i: number) => i % 7 === 0;
const SEED_SQL = `
CREATE TABLE far AS
SELECT TIMESTAMP '2034-01-01' + INTERVAL (i) SECOND AS t FROM range(${SECONDS}) r(i) WHERE i % 10 <> 3
UNION ALL
SELECT TIMESTAMP '2034-01-01' + INTERVAL (i) SECOND AS t FROM range(${SECONDS}) r(i) WHERE i % 10 <> 3 AND i % 7 = 0;
`;
const BUCKETS = Array.from({ length: SECONDS }, (_, i) => i).filter(present);
const ROWS = BUCKETS.reduce((n, i) => n + (twice(i) ? 2 : 1), 0);

let db: DB;
beforeAll(async () => {
	db = openDB();
	await db.run(SEED_SQL);
});
afterAll(async () => db.close());

const INFO = { t: { min: MIN_MS, max: MAX_MS, type: 'date' } };

function edge(offset: number): { expr: ExprNode; pad: BinPadding } {
	const node = bin('t', { interval: 'second' as never, offset });
	const bucket = node.resolve(INFO, 'time');
	return {
		// As #inlineTimeOffsets rewrites a time channel.
		expr: sql`CAST((epoch(${bucket}) - ${T0}) AS REAL)`,
		pad: node.padding(INFO, 'time', null, 1, T0)!
	};
}

async function rowsOf(
	edges: Record<string, number>,
	transforms: Transform[] = [],
	binWindow: BinWindow | null = null
): Promise<Record<string, unknown>[]> {
	const select: Record<string, unknown> = {};
	const bins: Record<string, BinPadding> = {};
	for (const [channel, offset] of Object.entries(edges)) {
		const { expr, pad } = edge(offset);
		select[channel] = expr;
		bins[channel] = pad;
	}
	select.y = count();
	const compiler = new TransformCompiler(transforms, {
		markType: 'rectY',
		table: 'far'
	} as MarkConfig);
	const parts = buildQueryParts(select, null, compiler.hasSQLTransforms());
	parts.bins = bins;
	const selectDef: Record<string, unknown> = {};
	for (const [channel, expr] of Object.entries(parts.selectDef)) {
		selectDef[channel] = castNumeric(expr, null);
	}
	const query = assembleQuery({
		table: 'far',
		parts: { ...parts, selectDef },
		filter: [],
		transformCompiler: compiler,
		binWindow
	});
	return db.all(query.toString());
}

const counts = (rows: Record<string, unknown>[]) =>
	rows.map((r) => Number(r.y)).sort((a, b) => a - b);
const expected = (padded: boolean) =>
	Array.from({ length: SECONDS }, (_, i) => i)
		.filter((i) => padded || present(i))
		.map((i) => (present(i) ? (twice(i) ? 2 : 1) : 0))
		.sort((a, b) => a - b);

describe('one-second bins ten years from the origin', () => {
	it('share their edges’ floats: what makes this a test', async () => {
		const rows = await rowsOf({ x1: 0, x2: 1 });
		expect(new Set(rows.map((r) => Number(r.x1))).size).toBeLessThan(8);
	});

	it('are a row a bucket for a histogram', async () => {
		const rows = await rowsOf({ x1: 0, x2: 1 });
		expect(rows.length).toBe(BUCKETS.length);
		expect(counts(rows)).toEqual(expected(false));
	});

	it('are a row a bucket for a mark with one edge of the bin', async () => {
		const rows = await rowsOf({ x: 0 });
		expect(rows.length).toBe(BUCKETS.length);
		expect(counts(rows)).toEqual(expected(false));
	});

	it('are a row a slot when padded, each with its own count', async () => {
		const rows = await rowsOf({ x1: 0, x2: 1 }, [dense()], [MIN_MS, MAX_MS + 1000]);
		expect(rows.reduce((n, r) => n + Number(r.y), 0)).toBe(ROWS);
		expect(rows.length).toBe(SECONDS);
		expect(counts(rows)).toEqual(expected(true));
	});

	it('are a row a bucket under having(), which keeps the one-level form', async () => {
		const rows = await rowsOf({ x1: 0, x2: 1 }, [having(sql`count(*) > 0`)]);
		expect(rows.length).toBe(BUCKETS.length);
		expect(counts(rows)).toEqual(expected(false));
		// And the condition is over a bucket's rows, not over a float's.
		const doubled = await rowsOf({ x1: 0, x2: 1 }, [having(sql`count(*) > 1`)]);
		expect(doubled.length).toBe(BUCKETS.filter(twice).length);
	});

	// Known, not fixed here: the bucket is carried to a padding only when the
	// padding is the first transform, so one that follows another (a having())
	// still joins rows to slots by the edge's f32. Fails until it does not.
	it.fails('are a row a slot when padded after another transform', async () => {
		const rows = await rowsOf(
			{ x1: 0, x2: 1 },
			[having(sql`count(*) > 0`), dense()],
			[MIN_MS, MAX_MS + 1000]
		);
		expect(rows.reduce((n, r) => n + Number(r.y), 0)).toBe(ROWS);
	});

	it('are a row a slot for a padded path: centre and edges', async () => {
		const rows = await rowsOf({ x: 0.5, x1: 0, x2: 1 }, [dense()], [MIN_MS, MAX_MS + 1000]);
		expect(rows.reduce((n, r) => n + Number(r.y), 0)).toBe(ROWS);
		expect(rows.length).toBe(SECONDS);
	});
});
