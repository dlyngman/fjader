/**
 * A raw line's count of its points in a view (DensityHost) from its lean
 * source (rawRowsInViewSource: x and y, no order, the base table when nothing
 * filtered is an id) counts what wrapping its whole query counts, in native
 * DuckDB: with a series read from an identity view, a `nulls="drop"`, a
 * selection on a base column and one on an id.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import duckdb from 'duckdb';
import { column, count, eq, gt, literal, sql } from '@uwdata/mosaic-sql';
import { TransformCompiler } from '$lib/transforms/TransformCompiler';
import { withDenseCategories } from '$lib/transforms';
import {
	assembleMarkSQL,
	buildQueryParts,
	rawRowsInViewSource
} from '$lib/query-engine/query-builder';
import type { MarkSQLOptions } from '$lib/query-engine/query-builder';
import type { ColumnSchema } from '$lib/query-engine/QueryEngine';
import type { MarkConfig } from '$lib/types';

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

// Three series over x in [0, 30), one row in 50 with no series; the identity
// view joins each row to its series' id, NULL's included.
const SEED_SQL = `
CREATE TABLE d AS
SELECT i * 0.01 AS x,
       sin(i * 0.05) + (i % 3) AS y,
       CASE WHEN i % 50 = 0 THEN NULL ELSE ['a', 'b', 'c'][i % 3 + 1] END AS series,
       TIMESTAMP '2024-01-01' + INTERVAL (i) HOUR AS ts
FROM range(3000) r(i);
CREATE TABLE dim AS
SELECT v, (row_number() OVER (ORDER BY v NULLS LAST) - 1)::INTEGER AS id
FROM (SELECT DISTINCT series AS v FROM d);
CREATE VIEW dv AS
SELECT d.*, dim.id AS __series_idx FROM d LEFT JOIN dim ON d.series IS NOT DISTINCT FROM dim.v;
`;
const NULL_ID = 3;
const TS: ColumnSchema = { sqlType: 'TIMESTAMP', jsType: 'date' };
/** Views in seconds from 2024-01-01: the whole range, a day, an hour, none of it. */
const TIME_VIEWS: [number, number, number, number][] = [
	[-1, 3000 * 3600, -2, 4],
	[86_400, 2 * 86_400, -2, 4],
	[36_000, 39_600, 0, 1.5],
	[1e9, 2e9, -2, 4]
];
const SCHEMA = new Map<string, ColumnSchema>([
	['x', { sqlType: 'DOUBLE', jsType: 'number' }],
	['y', { sqlType: 'DOUBLE', jsType: 'number' }],
	['series', { sqlType: 'VARCHAR', jsType: 'string' }]
]);

let db: DB;
beforeAll(async () => {
	db = openDB();
	await db.run(SEED_SQL);
});
afterAll(async () => db.close());

/** A line over the identity view, its series the id column, ordered series then x. */
function lineOpts(over: Partial<MarkSQLOptions> = {}, select: Record<string, unknown> = {}) {
	// As the lifecycle builds it: every mark is given a dense(), so its query
	// has SQL transforms however few its author wrote.
	const compiler = new TransformCompiler(withDenseCategories([], true), {
		markType: 'line',
		table: 'd'
	} as MarkConfig);
	const parts = buildQueryParts(
		{ x: 'x', y: 'y', stroke: '__series_idx', ...select },
		{ seriesChannel: 'stroke', dimensionChannel: 'x' },
		compiler.hasSQLTransforms()
	);
	return {
		table: 'dv',
		parts,
		schema: SCHEMA,
		transformCompiler: compiler,
		filter: [],
		binWindow: null,
		cast: false,
		...over
	} as MarkSQLOptions;
}

const VIEWS: [number, number, number, number][] = [
	[-1, 31, -2, 4],
	[3, 9, -2, 4],
	[12.5, 12.9, 0, 1.5],
	[40, 50, -2, 4]
];

async function counted(source: string, [xLo, xHi, yLo, yHi]: [number, number, number, number]) {
	const rows = await db.all(
		`SELECT COUNT(*)::INTEGER AS cnt FROM (${source}) AS _vp ` +
			`WHERE _vp.x BETWEEN ${xLo} AND ${xHi} AND _vp.y BETWEEN ${yLo} AND ${yHi}`
	);
	return rows[0].cnt as number;
}

async function expectSameCounts(opts: MarkSQLOptions) {
	const lean = rawRowsInViewSource(opts, 'd', false);
	const whole = assembleMarkSQL(opts);
	expect(lean).not.toBeNull();
	for (const view of VIEWS) expect(await counted(lean!, view)).toBe(await counted(whole!, view));
	return lean!;
}

describe('rawRowsInViewSource', () => {
	it('counts a series line as its whole query does, from the base table and in no order', async () => {
		expect(lineOpts().parts.hasSQLTransforms).toBe(true);
		const lean = await expectSameCounts(lineOpts());
		expect(lean).toMatch(/FROM "d"/);
		expect(lean).not.toMatch(/ORDER BY/i);
		expect(lean).not.toMatch(/__series_idx/);
	});

	it('keeps a nulls="drop" channel, and the view its id is read from', async () => {
		const parts = { ...lineOpts().parts, nullDrops: [{ channel: 'stroke', nullId: NULL_ID }] };
		const lean = await expectSameCounts(lineOpts({ parts }));
		expect(lean).toMatch(/FROM "dv"/);
	});

	it('reads the base table under a selection on a base column', async () => {
		const lean = await expectSameCounts(lineOpts({ filter: [gt(column('x'), literal(5))] }));
		expect(lean).toMatch(/FROM "d"/);
	});

	it('reads the view under a selection on an id', async () => {
		const lean = await expectSameCounts(
			lineOpts({ filter: [eq(column('__series_idx'), literal(1))] })
		);
		expect(lean).toMatch(/FROM "dv"/);
	});

	it('reads the view under verbatim SQL, whose columns it cannot read', async () => {
		const lean = await expectSameCounts(lineOpts({ filter: [sql`x > 5`] }));
		expect(lean).toMatch(/FROM "dv"/);
		const onId = await expectSameCounts(lineOpts({ filter: [sql`__series_idx = 1`] }));
		expect(onId).toMatch(/FROM "dv"/);
	});

	it("reads the base table for a time line, its offset template being fjader's own", async () => {
		// A time channel as the lifecycle writes it (#inlineTimeOffsets): seconds
		// from the axis's origin, the column's own value kept in timeChannels.
		const t0 = 1_704_067_200; // 2024-01-01
		const ts = column('ts');
		const opts = lineOpts({}, { x: sql`CAST((epoch(${ts}) - ${t0}) AS REAL)` });
		opts.parts.timeChannels = new Map([['x', ts]]);
		const timed = { ...opts, schema: new Map([...SCHEMA, ['ts', TS]]) };
		const lean = rawRowsInViewSource(timed, 'd', false);
		expect(lean).toMatch(/FROM "d"/);
		const whole = assembleMarkSQL(timed);
		for (const view of TIME_VIEWS) {
			expect(await counted(lean!, view)).toBe(await counted(whole!, view));
		}
		// Without timeChannels its template is verbatim SQL: the view.
		const unknown = { ...timed, parts: { ...timed.parts, timeChannels: undefined } };
		expect(rawRowsInViewSource(unknown, 'd', false)).toMatch(/FROM "dv"/);
	});

	it('leaves a mark that aggregates, is limited or has rows transformed to its query', () => {
		const compiler = new TransformCompiler([], { markType: 'line', table: 'd' } as MarkConfig);
		const aggregate = buildQueryParts({ x: 'x', y: count() }, null, false);
		expect(
			rawRowsInViewSource(lineOpts({ parts: aggregate, transformCompiler: compiler }), 'd', false)
		).toBe(null);
		expect(rawRowsInViewSource(lineOpts({ limit: 100 }), 'd', false)).toBe(null);
		// A filter() or a topN of the author's: the rows are its query's to make.
		expect(rawRowsInViewSource(lineOpts(), 'd', true)).toBe(null);
	});
});
