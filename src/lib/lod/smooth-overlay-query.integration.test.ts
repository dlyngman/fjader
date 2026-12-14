/**
 * Integration test: the query a smoothing overlay runs, assembled as the
 * mark's lifecycle assembles it and run in native DuckDB.
 *
 * A window's query is split in two: the inner level groups the rows by the
 * mark's channels, and the window runs over that, where the only columns are
 * the channels. So what the window orders and partitions by has to be a
 * channel there: a column that a channel carries is found by its name, but an
 * expression is not, and has to be named by its channel.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import duckdb from 'duckdb';
import {
	avg,
	column,
	count,
	isColumnParam,
	isColumnRef,
	isNode,
	max,
	sql,
	sum
} from '@uwdata/mosaic-sql';
import { assembleMarkSQL, buildQueryParts } from '$lib/components/marks/lifecycle/query-builder';
import { TransformCompiler } from '$lib/transforms/TransformCompiler';
import { SmoothRung } from './SmoothRung.svelte';

let db: duckdb.Database;
const all = (query: string) =>
	new Promise<Record<string, unknown>[]>((res, rej) =>
		db.all(query, (e: Error | null, rows: Record<string, unknown>[]) => (e ? rej(e) : res(rows)))
	);

beforeAll(async () => {
	db = new duckdb.Database(':memory:');
	await all(`
		CREATE TABLE t AS SELECT
			TIMESTAMP '2024-01-01' + INTERVAL (i * 7) HOUR AS at,
			CASE WHEN i % 2 = 0 THEN 'North' ELSE 'south' END AS region,
			(i % 11)::DOUBLE AS v
		FROM range(200) r(i)
	`);
});
afterAll(() => new Promise<void>((res) => db.close(() => res())));

/** The overlay's query for a line with these channels, as its lifecycle assembles it. */
function overlaySQL(fields: { x: unknown; y: unknown; stroke?: unknown }): string {
	const rung = new SmoothRung(
		() => 2,
		() => 'centered',
		{
			y: () => fields.y,
			x: () => fields.x,
			partition: () => fields.stroke ?? null,
			partitionChannel: () => (fields.stroke == null ? null : 'stroke')
		},
		() => {}
	);
	rung.sync();
	const select: Record<string, unknown> = { x: fields.x, y: rung.node!.resolve() };
	if (fields.stroke != null) select.stroke = fields.stroke;
	// As the lifecycle notes them: a name or a plain column reference.
	const passthrough = new Map<string, string>();
	for (const [channel, value] of Object.entries(select)) {
		if (typeof value === 'string') passthrough.set(channel, value);
		else if (isNode(value) && isColumnRef(value) && !isColumnParam(value)) {
			passthrough.set(channel, (value as { column: string }).column);
		}
	}
	const parts = buildQueryParts(
		select,
		{ seriesChannel: fields.stroke == null ? undefined : 'stroke', dimensionChannel: 'x' },
		false,
		passthrough
	);
	return assembleMarkSQL({
		table: 't',
		parts,
		schema: null,
		transformCompiler: new TransformCompiler([]),
		filter: [],
		binWindow: null,
		cast: false
	})!;
}

/** The same values, to the f32 a mark's channels are read as (the truth is in doubles). */
function expectSameValues(got: number[], truth: number[]): void {
	expect(got).toHaveLength(truth.length);
	for (let i = 0; i < truth.length; i++) expect(got[i]).toBeCloseTo(truth[i], 5);
}

describe('a smoothing overlay’s query', () => {
	it('orders and partitions by columns', async () => {
		const rows = await all(overlaySQL({ x: 'at', y: 'v', stroke: 'region' }));
		expect(rows).toHaveLength(200);
	});

	// The channels are numbers by the time a window's query is assembled, as
	// the lifecycle leaves them: a time axis's x is seconds from its origin,
	// a series its dim id. Each still an expression, and no column of the table.
	it('orders by an x that is an expression, through its channel', async () => {
		const day = sql`epoch(date_trunc('day', ${column('at')}))`;
		const rows = await all(overlaySQL({ x: day, y: 'v' }));
		// One row a day, each the average of its day and two days either side.
		const truth = await all(`
			SELECT x, avg(y) OVER (ORDER BY x ROWS BETWEEN 2 PRECEDING AND 2 FOLLOWING) AS y
			FROM (SELECT epoch(date_trunc('day', "at")) AS x, avg(v) AS y FROM t GROUP BY 1) ORDER BY x
		`);
		expect(rows.length).toBeGreaterThan(10);
		expectSameValues(
			rows.map((r) => Number(r.y)),
			truth.map((r) => Number(r.y))
		);
	});

	it('partitions by a series that is an expression, through its channel', async () => {
		const series = sql`CASE WHEN lower(${column('region')}) = 'north' THEN 0 ELSE 1 END`;
		const rows = await all(overlaySQL({ x: 'at', y: 'v', stroke: series }));
		const truth = await all(`
			SELECT stroke, x, avg(y) OVER (PARTITION BY stroke ORDER BY x ROWS BETWEEN 2 PRECEDING AND 2 FOLLOWING) AS y
			FROM (SELECT "at" AS x, CASE WHEN lower(region) = 'north' THEN 0 ELSE 1 END AS stroke, avg(v) AS y
				FROM t GROUP BY 1, 2) ORDER BY stroke, x
		`);
		expect(rows.map((r) => Number(r.stroke))).toEqual(truth.map((r) => Number(r.stroke)));
		expectSameValues(
			rows.map((r) => Number(r.y)),
			truth.map((r) => Number(r.y))
		);
		// Two series, each smoothed within itself.
		expect(new Set(rows.map((r) => Number(r.stroke))).size).toBe(2);
	});

	it('refuses an expression over aggregates, saying what a rolling average smooths', () => {
		expect(() => overlaySQL({ x: 'at', y: sql`${avg('v')} / ${avg('v')}` })).toThrow(
			/one aggregate/
		);
	});

	it('smooths a y that is an expression, and an aggregate', async () => {
		const gaps = sql`CASE WHEN ${column('v')} < 2 THEN NULL ELSE ${column('v')} END`;
		expect(await all(overlaySQL({ x: 'at', y: gaps }))).toHaveLength(200);
		expect(await all(overlaySQL({ x: 'at', y: avg('v'), stroke: 'region' }))).toHaveLength(200);
	});

	// A rolling AVERAGE of the groups' values, whatever the aggregate: the
	// split puts the aggregate per group inside and a window over the groups
	// outside, and a sum's outer function was a sum (rolling sums, three
	// times the line at a window of one).
	for (const [name, agg, inner] of [
		['sum', sum('v'), 'sum(v)'],
		['count', count(), 'count(*)'],
		['max', max('v'), 'max(v)']
	] as const) {
		it(`averages the groups' values for a ${name}, not ${name} over them`, async () => {
			const day = sql`epoch(date_trunc('day', ${column('at')}))`;
			const rows = await all(overlaySQL({ x: day, y: agg, stroke: 'region' }));
			const truth = await all(`
				SELECT stroke, x, avg(y) OVER (PARTITION BY stroke ORDER BY x ROWS BETWEEN 2 PRECEDING AND 2 FOLLOWING) AS y
				FROM (SELECT epoch(date_trunc('day', "at")) AS x, region AS stroke, ${inner} AS y FROM t GROUP BY 1, 2)
				ORDER BY stroke, x
			`);
			expect(rows.length).toBeGreaterThan(10);
			expect(rows.map((r) => r.stroke)).toEqual(truth.map((r) => r.stroke));
			expectSameValues(
				rows.map((r) => Number(r.y)),
				truth.map((r) => Number(r.y))
			);
		});
	}
});
