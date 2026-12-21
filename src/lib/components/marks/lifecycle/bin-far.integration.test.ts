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
import { bin, binEdgeAlias } from '$lib/sql/bin';
import { dense, having, normalize, stackY } from '$lib/transforms';
import { TransformCompiler } from '$lib/transforms/TransformCompiler';
import { assembleQuery, buildQueryParts, castNumeric } from '$lib/query-engine/query-builder';
import { binLayout } from './bin-layout';
import { copyFromQuery } from './tooltip-copy';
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
	binWindow: BinWindow | null = null,
	table = 'far',
	/** The table already holds a row a bin (a padded preagg table's read). */
	padded = false,
	/** More of the mark's config a transform reads (a stack's band and value). */
	config: Partial<MarkConfig> = {}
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
		table,
		...config
	} as MarkConfig);
	const parts = buildQueryParts(select, null, compiler.hasSQLTransforms());
	parts.bins = bins;
	if (padded) parts.padded = true;
	const selectDef: Record<string, unknown> = {};
	for (const [channel, expr] of Object.entries(parts.selectDef)) {
		selectDef[channel] = castNumeric(expr, null);
	}
	const query = assembleQuery({
		table,
		parts: { ...parts, selectDef },
		filter: [],
		transformCompiler: compiler,
		binWindow
	});
	lastSql = query.toString();
	return db.all(lastSql);
}
/** The SQL of the last `rowsOf`. */
let lastSql = '';

const counts = (rows: Record<string, unknown>[]) =>
	rows.map((r) => Number(r.y)).sort((a, b) => a - b);
const expected = (padded: boolean) =>
	Array.from({ length: SECONDS }, (_, i) => i)
		.filter((i) => padded || present(i))
		.map((i) => (present(i) ? (twice(i) ? 2 : 1) : 0))
		.sort((a, b) => a - b);

/** The exact lower edge of second `i`, in seconds from the origin: a whole number, held exactly by a double. */
const FIRST = MIN_MS / 1000 - T0;
const exactOf = (rows: Record<string, unknown>[], channel: string) =>
	rows.map((r) => Number(r[binEdgeAlias(channel)])).sort((a, b) => a - b);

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

	it('carry their edges exactly beside the floats: a double of seconds from the origin', async () => {
		const rows = await rowsOf({ x1: 0, x2: 1 });
		expect(exactOf(rows, 'x1')).toEqual(BUCKETS.map((i) => FIRST + i));
		expect(exactOf(rows, 'x2')).toEqual(BUCKETS.map((i) => FIRST + i + 1));
		// A bin's upper edge is the next bin's lower, to the bit.
		const lower = new Set(exactOf(rows, 'x1'));
		expect(exactOf(rows, 'x2').filter((e) => lower.has(e)).length).toBeGreaterThan(90);
		// And each is its own float's exact value: the float is its rounding.
		for (const r of rows) {
			expect(Math.fround(Number(r[binEdgeAlias('x1')]))).toBe(Number(r.x1));
		}
	});

	it('carry them with one edge, under having(), and for a centre', async () => {
		expect(exactOf(await rowsOf({ x: 0 }), 'x')).toEqual(BUCKETS.map((i) => FIRST + i));
		const filtered = await rowsOf({ x1: 0, x2: 1 }, [having(sql`count(*) > 0`)]);
		expect(exactOf(filtered, 'x1')).toEqual(BUCKETS.map((i) => FIRST + i));
		const path = await rowsOf({ x: 0.5, x1: 0, x2: 1 });
		expect(exactOf(path, 'x')).toEqual(BUCKETS.map((i) => FIRST + i + 0.5));
	});

	it('carry them for every slot when padded, real row and padded alike', async () => {
		const rows = await rowsOf({ x1: 0, x2: 1 }, [dense()], [MIN_MS, MAX_MS + 1000]);
		const all = Array.from({ length: SECONDS }, (_, i) => i);
		expect(exactOf(rows, 'x1')).toEqual(all.map((i) => FIRST + i));
		expect(exactOf(rows, 'x2')).toEqual(all.map((i) => FIRST + i + 1));
	});

	it('are exact for a DATE column and for one WITH TIME ZONE, whatever the session’s zone', async () => {
		await db.run(`CREATE OR REPLACE TABLE dated AS
			SELECT CAST(t AS DATE) + CAST(i AS INTEGER) AS t FROM (SELECT TIMESTAMP '2034-01-01' AS t), range(5) r(i)`);
		await db.run(`CREATE OR REPLACE TABLE zoned AS SELECT t AT TIME ZONE 'UTC' AS t FROM far`);
		const day = async (table: string) => {
			const node = bin('t', { interval: 'day' as never, offset: 0 });
			const info = { t: { min: MIN_MS, max: MIN_MS + 4 * 86_400_000, type: 'date' } };
			const pad = node.padding(info, 'time', null, 1, T0)!;
			const select = {
				x: sql`CAST((epoch(${node.resolve(info, 'time')}) - ${T0}) AS REAL)`,
				y: count()
			};
			const compiler = new TransformCompiler([], { markType: 'rectY', table } as MarkConfig);
			const parts = buildQueryParts(select, null, false);
			parts.bins = { x: pad };
			const selectDef: Record<string, unknown> = {};
			for (const [channel, expr] of Object.entries(parts.selectDef)) {
				selectDef[channel] = castNumeric(expr, null);
			}
			const query = assembleQuery({
				table,
				parts: { ...parts, selectDef },
				filter: [],
				transformCompiler: compiler,
				binWindow: null
			});
			return db.all(query.toString());
		};
		expect(exactOf(await day('dated'), 'x')).toEqual([0, 1, 2, 3, 4].map((d) => FIRST + d * 86400));
		for (const zone of ['UTC', 'Asia/Tokyo']) {
			await db.run(`SET TimeZone = '${zone}'`);
			const rows = await rowsOf({ x1: 0, x2: 1 }, [], null, 'zoned');
			expect(exactOf(rows, 'x1'), zone).toEqual(BUCKETS.map((i) => FIRST + i));
		}
		await db.run(`SET TimeZone = 'UTC'`);
	});

	it('are kept to a window by their exact edges when the rows are already padded', async () => {
		// A table that holds every bin (a padded preagg table's read): a window
		// of twenty seconds keeps its twenty, not those that share its ends' floats.
		await db.run(`CREATE OR REPLACE TABLE every AS
			SELECT TIMESTAMP '2034-01-01' + INTERVAL (i) SECOND AS t FROM range(${SECONDS}) r(i)`);
		const window: BinWindow = [MIN_MS + 40_000, MIN_MS + 59_000];
		const rows = await rowsOf({ x1: 0, x2: 1 }, [dense()], window, 'every', true);
		expect(exactOf(rows, 'x1')).toEqual(Array.from({ length: 20 }, (_, i) => FIRST + 40 + i));
	});

	it('are each their own stack: a bar stands on zero, not on the bins that share its float', async () => {
		// A histogram stacks by default. With no series a bin's stack is its
		// own count from zero.
		const config = { x: 'x1', y: 'y' } as never;
		const rows = await rowsOf(
			{ x1: 0, x2: 1 },
			[dense(), stackY()],
			[MIN_MS, MAX_MS + 1000],
			'far',
			false,
			config
		);
		expect(rows.length).toBe(SECONDS);
		for (const r of rows) {
			expect(Number(r.y0)).toBe(0);
			expect(Number(r.y1)).toBe(Number(r.y));
		}
		// And normalized, each bin with rows is the whole of itself.
		const shares = await rowsOf({ x1: 0, x2: 1 }, [normalize()], null, 'far', false, config);
		expect(shares.map((r) => Number(r.y))).toEqual(shares.map(() => 100));
	});

	it('come back bin after bin, though their floats tie: the rows read at stride are a layout', async () => {
		const config = { x: 'x1', y: 'y' } as never;
		const window: BinWindow = [MIN_MS, MAX_MS + 1000];
		for (const transforms of [[dense()], [dense(), stackY()]]) {
			const rows = await rowsOf({ x1: 0, x2: 1 }, transforms, window, 'far', false, config);
			const lower = Float64Array.from(rows, (r) => Number(r[binEdgeAlias('x1')]));
			// In the result's own order, not sorted here.
			expect(Array.from(lower)).toEqual(Array.from({ length: SECONDS }, (_, i) => FIRST + i));
			expect(binLayout(lower, rows.length)).toEqual({ series: 1, bins: SECONDS, facets: 1 });
			// By the f32 edges the same rows are no layout at all.
			expect(new Set(rows.map((r) => Number(r.x1))).size).toBeLessThan(8);
		}
	});

	it('are what a hover looks up and shows: the tooltip’s copy holds the exact edges', async () => {
		await rowsOf({ x1: 0, x2: 1 }, [dense()], [MIN_MS, MAX_MS + 1000]);
		await db.run(
			copyFromQuery({
				table: '_tt_far',
				query: lastSql,
				select: { x1: 't', x2: 't', y: count() },
				resolved: {},
				schema: null,
				sorted: false,
				gaps: false
			})
		);
		const copied = await db.all(`SELECT x1, x2, typeof(x1) AS t FROM _tt_far ORDER BY x1`);
		expect(copied.map((r) => Number(r.x1))).toEqual(
			Array.from({ length: SECONDS }, (_, i) => FIRST + i)
		);
		expect(copied.map((r) => Number(r.x2) - Number(r.x1))).toEqual(copied.map(() => 1));
		expect(copied[0].t).toBe('DOUBLE');
		// The second a pointer is over: one bin, not the sixteen that share its float.
		const at = FIRST + 42.5;
		const hit = await db.all(`SELECT x1 FROM _tt_far WHERE x1 <= ${at} AND x2 > ${at}`);
		expect(hit.map((r) => Number(r.x1))).toEqual([FIRST + 42]);
	});

	it('are NaN for a NULL bucket: one row for every NULL', async () => {
		await db.run(
			`CREATE OR REPLACE TABLE gaps AS SELECT t FROM far UNION ALL SELECT NULL UNION ALL SELECT NULL`
		);
		const rows = await rowsOf({ x1: 0, x2: 1 }, [], null, 'gaps');
		const nulls = rows.filter((r) => Number.isNaN(Number(r[binEdgeAlias('x1')])));
		expect(nulls.length).toBe(1);
		expect(Number(nulls[0].y)).toBe(2);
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

	// The padding joins on the exact edge, which every grouped form selects: so
	// also when it follows another transform (a having()), not only first.
	it('are a row a slot when padded after another transform', async () => {
		const rows = await rowsOf(
			{ x1: 0, x2: 1 },
			[having(sql`count(*) > 0`), dense()],
			[MIN_MS, MAX_MS + 1000]
		);
		expect(rows.reduce((n, r) => n + Number(r.y), 0)).toBe(ROWS);
		expect(rows.length).toBe(SECONDS);
		expect(counts(rows)).toEqual(expected(true));
	});

	it('are a row a slot for a padded path: centre and edges', async () => {
		const rows = await rowsOf({ x: 0.5, x1: 0, x2: 1 }, [dense()], [MIN_MS, MAX_MS + 1000]);
		expect(rows.reduce((n, r) => n + Number(r.y), 0)).toBe(ROWS);
		expect(rows.length).toBe(SECONDS);
	});
});
