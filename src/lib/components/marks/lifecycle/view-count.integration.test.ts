/**
 * Integration test: a mark's count of its points in a view reads the source
 * rows in the view's x-range (view-count.ts), not every row of the table,
 * and counts what it counted by wrapping the mark's whole query. Run in
 * native DuckDB on one-second rows ten years from the origin.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import duckdb from 'duckdb';
import { avg, column, count, following, frameRows, preceding, sql } from '@uwdata/mosaic-sql';
import type { ExprNode } from '@uwdata/mosaic-sql';
import { TransformCompiler } from '$lib/transforms/TransformCompiler';
import { buildSchemaMap } from '$lib/query-engine/QueryEngine';
import {
	assembleMarkSQL,
	buildQueryParts,
	rawRowsInViewSource,
	type QueryParts
} from '$lib/query-engine/query-builder';
import { viewXPredicate } from './view-count';

const T0 = Date.UTC(2024, 0, 1) / 1000;
const SECONDS = 600;
const FIRST = Date.UTC(2034, 0, 1) / 1000 - T0;

let db: duckdb.Database;
const all = (q: string) =>
	new Promise<Record<string, unknown>[]>((res, rej) =>
		db.all(q, (e: Error | null, rows: Record<string, unknown>[]) => (e ? rej(e) : res(rows)))
	);

beforeAll(async () => {
	db = new duckdb.Database(':memory:');
	await all(`CREATE TABLE far AS
		SELECT TIMESTAMP '2034-01-01' + INTERVAL (i) SECOND AS t, g, CAST((i % 37) + g * 50 AS DOUBLE) AS v
		FROM range(${SECONDS}) r(i), (VALUES (0), (1)) s(g)
		UNION ALL
		SELECT TIMESTAMP '2024-01-01' + INTERVAL (i) DAY AS t, 0 AS g, 1.0 AS v FROM range(50) r(i)`);
});
afterAll(() => new Promise<void>((res) => db.close(() => res())));

const compiler = new TransformCompiler([]);
const schema = buildSchemaMap([
	{ name: 't', type: 'TIMESTAMP', nullable: false },
	{ name: 'g', type: 'INTEGER', nullable: false },
	{ name: 'v', type: 'DOUBLE', nullable: false }
]);

/**
 * The query origin near the view, in seconds from t0: x is counted from it,
 * as a mark at depth counts it (QueryParts.timeOrigins), so the count's own
 * x condition is exact there.
 */
const ORIGIN = FIRST;

/** A line of `y` over `t`, as the lifecycle hands it over: x counted from the query origin. */
function line(y: unknown, stroke = true): QueryParts {
	const select: Record<string, unknown> = {
		x: sql`CAST((epoch(${column('t')}) - ${T0 + ORIGIN}) AS REAL)`,
		y
	};
	if (stroke) select.stroke = column('g');
	const parts = buildQueryParts(
		select,
		{ seriesChannel: stroke ? 'stroke' : undefined, dimensionChannel: 'x' },
		false,
		new Map([['x', 't'], ...(stroke ? ([['stroke', 'g']] as [string, string][]) : [])])
	);
	parts.timeChannels = new Map([['x', column('t') as ExprNode]]);
	parts.timeOrigins = { x: ORIGIN };
	return parts;
}

const opts = (parts: QueryParts) => ({
	table: 'far',
	parts,
	schema,
	transformCompiler: compiler,
	filter: [] as unknown[],
	binWindow: null,
	cast: false
});

/**
 * The count a DensityHost reads, over `inner` (the lifecycle's wrapper): the
 * view in seconds from t0, less the origin the rows count from.
 */
async function countOver(inner: string, xLo: number, xHi: number, yLo = -Infinity, yHi = Infinity) {
	const y = Number.isFinite(yLo) ? ` AND _vp.y BETWEEN ${yLo} AND ${yHi}` : '';
	const rows = await all(
		`SELECT COUNT(*) AS cnt FROM (${inner}) AS _vp WHERE _vp.x BETWEEN ${xLo - ORIGIN} AND ${xHi - ORIGIN}${y}`
	);
	return Number(rows[0].cnt);
}

/** The count read the pushed way: the mark's query over the view's rows, unordered. */
function pushed(parts: QueryParts, xLo: number, xHi: number): string {
	const view = viewXPredicate(parts, xLo, xHi, {
		originSeconds: T0,
		limit: null,
		rowsTransformed: false
	});
	expect(view).not.toBeNull();
	return assembleMarkSQL({
		...opts(parts),
		parts: { ...parts, orderChannels: null },
		filter: [view]
	})!;
}

const [LO, HI] = [FIRST + 100, FIRST + 340];

describe('a count in a view, read from the rows of the view', () => {
	it('an aggregated line: the count it had by wrapping, from the view’s rows alone', async () => {
		const parts = line(avg('v'));
		const wrapped = assembleMarkSQL(opts(parts))!;
		const sqlText = pushed(parts, LO, HI);
		expect(sqlText).toContain('make_timestamp');
		expect(sqlText).not.toMatch(/ORDER BY/);
		const want = await countOver(wrapped, LO, HI);
		expect(want).toBe(2 * 241);
		expect(await countOver(sqlText, LO, HI)).toBe(want);
		expect(await countOver(sqlText, LO, HI, 20, 60)).toBe(await countOver(wrapped, LO, HI, 20, 60));
	});

	it('a rolling average: the same rows in the view; a y-range differs by edge rows at most', async () => {
		const rolling = avg('v')
			.partitionby('g')
			.orderby('t')
			.frame(frameRows([preceding(30), following(30)]));
		const parts = line(rolling);
		const wrapped = assembleMarkSQL(opts(parts))!;
		const sqlText = pushed(parts, LO, HI);
		expect(sqlText).not.toMatch(/ORDER BY "stroke"/);
		expect(await countOver(sqlText, LO, HI)).toBe(await countOver(wrapped, LO, HI));
		// The window's 30 rows each side, per series, are where its values differ.
		const a = await countOver(sqlText, LO, HI, 30, 60);
		const b = await countOver(wrapped, LO, HI, 30, 60);
		expect(Math.abs(a - b)).toBeLessThanOrEqual(2 * 2 * 30);
	});

	it('is not pushed down where which rows survive depends on all of them, or x is no row’s', () => {
		const parts = line(avg('v'));
		const base = { originSeconds: T0, limit: null, rowsTransformed: false };
		expect(viewXPredicate(parts, LO, HI, { ...base, limit: 100 })).toBeNull();
		expect(viewXPredicate(parts, LO, HI, { ...base, rowsTransformed: true })).toBeNull();
		expect(viewXPredicate(parts, -Infinity, HI, base)).toBeNull();
		const aggX = buildQueryParts({ x: count(), y: column('v') }, null, false);
		expect(viewXPredicate(aggX, 0, 10, base)).toBeNull();
	});

	it('a raw-row mark keeps its base table: the view filter is not what picks it', async () => {
		const parts = line(column('v'), false);
		const view = viewXPredicate(parts, LO, HI, {
			originSeconds: T0,
			limit: null,
			rowsTransformed: false
		})!;
		// Read through an identity view otherwise: the base table is chosen by
		// the selection's filter alone.
		const sqlText = rawRowsInViewSource({ ...opts(parts), table: 'far_view' }, 'far', false, [
			view
		]);
		expect(sqlText).toMatch(/FROM "far"/);
		expect(sqlText).toContain('make_timestamp');
		// No series column: both series' rows.
		expect(await countOver(sqlText!, LO, HI)).toBe(2 * 241);
	});
});
