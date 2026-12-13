/**
 * A mark that says the origins of its positions counts a time channel from
 * the scale's query origin, near the view, and its f32 is exact there. Runs
 * the mark's assembled query in native DuckDB. Also the exact microseconds
 * out of an Arrow result (ArrowDataAccessor.timeMicros).
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import duckdb from 'duckdb';
import { avg } from '@uwdata/mosaic-sql';
import { stack } from '$lib/transforms';
import { tableFromArrays } from '@uwdata/flechette';
import { MarkLifecycleV2 } from './MarkLifecycleV2.svelte';
import { TimeScaleState } from '$lib/scales/TimeScaleState.svelte';
import { LinearScaleState } from '$lib/scales/LinearScaleState.svelte';
import { SCALE_PRIORITIES } from '$lib/scales/ScalePriorities';
import { ArrowDataAccessor } from '$lib/data/DataAccessor';
import { timeMicrosAlias } from '$lib/sql/time-micros';
import { TIME_NULL_MICROS } from '$lib/gpu/time-derive';

interface DB {
	run(sql: string): Promise<void>;
	all(sql: string): Promise<Record<string, unknown>[]>;
	close(): Promise<void>;
}

function openDB(): DB {
	const db = new duckdb.Database(':memory:');
	return {
		run: (sql: string) =>
			new Promise((res, rej) => db.run(sql, (e: Error | null) => (e ? rej(e) : res()))),
		all: (sql: string) =>
			new Promise((res, rej) =>
				db.all(sql, (e: Error | null, rows: Record<string, unknown>[]) => (e ? rej(e) : res(rows)))
			),
		close: () => new Promise((res, rej) => db.close((e: Error | null) => (e ? rej(e) : res())))
	};
}

// Starts at a microsecond's precision, far enough apart that an f32 of
// seconds cannot hold the fraction; one event has no end.
const ROWS = [
	{ started: '2024-01-01 00:00:00.000001', ended: '2024-01-02 01:00:00.5', v: 1 },
	{ started: '2024-06-01 12:30:15.250001', ended: '2024-06-03 00:00:00', v: 2 },
	{ started: '2024-12-31 23:59:59.999999', ended: null, v: 3 }
];
const T0 = new Date('2024-01-01T00:00:00Z');
const micros = (iso: string) => {
	const [whole, fraction = ''] = iso.replace(' ', 'T').split('.');
	return BigInt(Date.parse(`${whole}Z`) - T0.getTime()) * 1000n + BigInt(fraction.padEnd(6, '0'));
};

let db: DB;

beforeAll(async () => {
	db = openDB();
	await db.run(`SET TimeZone = 'UTC'`);
	await db.run(`CREATE TABLE events (started TIMESTAMP, ended TIMESTAMP, v DOUBLE)`);
	for (const r of ROWS) {
		await db.run(
			`INSERT INTO events VALUES ('${r.started}', ${r.ended ? `'${r.ended}'` : 'NULL'}, ${r.v})`
		);
	}
});

afterAll(async () => {
	await db?.close();
});

/** Ten years on from T0: where an f32 of seconds from T0 steps by 32 s. */
const LATER = Date.parse('2034-01-01T00:00:00Z');
const LATER_S = (LATER - T0.getTime()) / 1000;

/**
 * A chart over ten years from T0, its x view `view` (seconds from T0): by
 * default the minute at LATER, deep enough for the scale's query origin to
 * move near it.
 */
function timeChart(view: [number, number] | null = [LATER_S, LATER_S + 60]) {
	const x = new TimeScaleState('started', [0, 1], 'time', [1e-6, 1e6], {}, null);
	x.addDatetimeExtent([T0, new Date('2035-01-01T00:00:00Z')], 'extent', { instant: true });
	if (view) x.domain.set(view, { instant: true });
	return {
		chartId: 'chart-1',
		xScaleState: x,
		yScaleState: new LinearScaleState('v'),
		facetBandScale: null,
		scaleTypes: { x: 'time', y: 'linear' },
		config: {},
		registerScaleType: () => {},
		unregisterScaleType: () => {},
		placeExtent: () => true,
		placeColumnExtent: () => true
	};
}

/** The rows a mark's query returns (by v unless `asReturned`), and the scale's query origin. */
async function rowsOf(
	select: Record<string, unknown>,
	exactTime: boolean,
	view: [number, number] | null = [LATER_S, LATER_S + 60],
	table = 'events',
	transforms: unknown[] = [],
	/** More of the mark's config; `asReturned` keeps the rows in the query's own order. */
	extra: Record<string, unknown> = {},
	asReturned = false
) {
	const chart = timeChart(view);
	const lifecycle = new MarkLifecycleV2(
		{
			markType: 'dot',
			supportedScaleTypes: { x: ['time'], y: ['linear'] },
			scaleRequirements: {
				x: { type: 'time', priority: SCALE_PRIORITIES.MANDATE },
				y: { type: 'linear', priority: SCALE_PRIORITIES.PREFER }
			},
			table,
			transforms,
			select,
			exactTime,
			...extra
		} as never,
		{} as never,
		{ onIdentityReset: () => () => {} } as never,
		chart as never,
		'dot-1',
		{ selection: { predicate: () => null } } as never
	);
	lifecycle.setupComplete = true;
	const query = lifecycle.buildQuery();
	lifecycle.destroy();
	expect(query).not.toBeNull();
	const rows = await db.all(query!);
	return {
		rows: asReturned ? rows : rows.sort((a, b) => Number(a.y) - Number(b.y)),
		origin: chart.xScaleState.queryOrigin
	};
}

/** Rows a second apart from LATER, `k` seconds each, with v and a series s. */
async function laterTable(name: string, rows: [k: number, v: number, s: number][]) {
	const base = BigInt(LATER) * 1000n;
	await db.run(`CREATE OR REPLACE TABLE ${name} AS SELECT * FROM (VALUES
		${rows.map(([k, v, s]) => `(make_timestamp(${base + BigInt(k) * 1_000_000n}), ${v}.0, ${s}.0)`).join(', ')}
		) v(started, v, s)`);
}

describe('a row mark’s time channel, counted from an origin near the view', () => {
	it('is counted from the scale’s query origin once the view is deep: exact near it', async () => {
		await laterTable('later', [
			[0, 1, 1],
			[1, 2, 1],
			[45, 3, 1]
		]);
		const { rows, origin } = await rowsOf({ x: 'started', y: 'v' }, true, undefined, 'later');
		// Near the view: within a view of its middle, a whole second.
		expect(Math.abs(origin - (LATER_S + 30))).toBeLessThanOrEqual(60);
		expect(Number.isInteger(origin)).toBe(true);
		expect(rows.map((r) => Number(r.x) + origin)).toEqual([LATER_S, LATER_S + 1, LATER_S + 45]);
		// One f32 a row, as ever: no exact value beside it.
		expect(Object.keys(rows[0]).sort()).toEqual(['x', 'y']);
	});

	it('is counted from t0 while the view is not deep: the query is the one it always was', async () => {
		const { rows, origin } = await rowsOf({ x: 'started', y: 'v' }, true, [0, 366 * 86400]);
		expect(origin).toBe(0);
		expect(Number(rows[1].x)).toBe(Math.fround(Number(micros(ROWS[1].started)) / 1e6));
	});

	it('is counted from t0 by a mark that does not say its origins', async () => {
		await laterTable('later', [[1, 1, 1]]);
		const { rows } = await rowsOf({ x: 'started', y: 'v' }, false, undefined, 'later');
		expect(Number(rows[0].x)).toBe(Math.fround(LATER_S + 1));
	});

	it('keeps a stack to its own instant: two series a second apart are not stacked', async () => {
		await laterTable('apart', [
			[0, 1, 1],
			[1, 2, 2],
			[1, 4, 3]
		]);
		const { rows } = await rowsOf({ x: 'started', y: 'v', fill: 's' }, true, undefined, 'apart', [
			stack()
		]);
		expect(rows.map((r) => [Number(r.y0), Number(r.y1)])).toEqual([
			[0, 1],
			[0, 2],
			[2, 6]
		]);
	});

	it('orders a connected mark’s rows in time: stored out of order', async () => {
		const order = Array.from({ length: 40 }, (_, i) => (i * 17) % 40);
		await laterTable(
			'shuffled',
			order.map((k) => [k, k, 1])
		);
		const connected = { _orderConfig: { seriesChannel: null, dimensionChannel: 'x' } };
		const { rows } = await rowsOf(
			{ x: 'started', y: 'v' },
			true,
			undefined,
			'shuffled',
			[],
			connected,
			true
		);
		expect(rows.map((r) => Number(r.y))).toEqual(Array.from({ length: 40 }, (_, i) => i));
	});

	it('counts the rows in a view in the scale’s own seconds', async () => {
		await laterTable('later', [
			[0, 1, 1],
			[10, 2, 1],
			[50, 3, 1]
		]);
		const lifecycle = new MarkLifecycleV2(
			{
				markType: 'line',
				supportedScaleTypes: { x: ['time'], y: ['linear'] },
				scaleRequirements: {
					x: { type: 'time', priority: SCALE_PRIORITIES.MANDATE },
					y: { type: 'linear', priority: SCALE_PRIORITIES.PREFER }
				},
				table: 'later',
				transforms: [],
				select: { x: 'started', y: 'v' },
				exactTime: true
			} as never,
			{} as never,
			{ onIdentityReset: () => () => {} } as never,
			timeChart() as never,
			'line-1',
			{ selection: { predicate: () => null } } as never
		);
		lifecycle.setupComplete = true;
		// The view's first 20 seconds: two of the three rows.
		const query = lifecycle.buildViewportCountQuery(LATER_S, LATER_S + 20, -Infinity, Infinity);
		lifecycle.destroy();
		const [row] = await db.all(query!);
		expect(Number(row.cnt)).toBe(2);
	});

	it('is counted from the same origin by a query that aggregates', async () => {
		await laterTable('later', [
			[2, 1, 1],
			[2, 3, 1]
		]);
		const { rows, origin } = await rowsOf({ x: 'started', y: avg('v') }, true, undefined, 'later');
		expect(rows.map((r) => [Number(r.x) + origin, Number(r.y)])).toEqual([[LATER_S + 2, 2]]);
	});
});

describe('the exact values out of a result', () => {
	const alias = timeMicrosAlias('x');
	const table = (micros: unknown) =>
		tableFromArrays({ x: Float32Array.of(0, 1, 2), [alias]: micros } as never);

	it('are the result’s own BigInt64Arrays, a batch each, not converted', () => {
		const t = table(BigInt64Array.of(0n, 1_420_070_400_000_001n, TIME_NULL_MICROS));
		const exact = new ArrowDataAccessor(t).timeMicros('x')!;
		expect(exact.rows).toBe(3);
		expect(exact.micros.length).toBe(1);
		expect(exact.micros[0]).toBeInstanceOf(BigInt64Array);
		expect(Array.from(exact.micros[0])).toEqual([0n, 1_420_070_400_000_001n, TIME_NULL_MICROS]);
		// The channel itself is read as before.
		expect(new ArrowDataAccessor(t).getColumn('x')).toBeInstanceOf(Float32Array);
	});

	it('are null when the result has none, or not as BIGINT', () => {
		expect(new ArrowDataAccessor(tableFromArrays({ x: Float32Array.of(0) })).timeMicros('x')).toBe(
			null
		);
		expect(new ArrowDataAccessor(table(Int32Array.of(0, 1, 2))).timeMicros('x')).toBe(null);
		expect(new ArrowDataAccessor(table(BigInt64Array.of(0n, 1n, 2n))).timeMicros('y')).toBe(null);
	});
});
