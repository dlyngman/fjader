/**
 * A mark that draws its time channels from derived columns selects each one's
 * two exact words beside the channel's own f32 offset, when its query returns
 * the table's rows. Runs the mark's assembled query in native DuckDB; the
 * accessor reads the words out of an Arrow result.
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

function timeChart(deep = true) {
	const x = new TimeScaleState('started', [0, 1], 'time', [1e-6, 1e6], {}, null);
	x.addDatetimeExtent([T0, new Date('2025-01-01T00:00:00Z')], 'extent', { instant: true });
	if (deep) {
		// A minute, half a year in: the view has gone deep, and exact values are wanted.
		x.domain.set([180 * 86400, 180 * 86400 + 60], { instant: true });
		expect(x.exactWanted).toBe(true);
	}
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

/** The rows a mark's query returns, by v. */
async function rowsOf(
	select: Record<string, unknown>,
	exactTime: boolean,
	deep = true,
	table = 'events',
	transforms: unknown[] = [],
	/** More of the mark's config; `asReturned` keeps the rows in the query's own order. */
	extra: Record<string, unknown> = {},
	asReturned = false
) {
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
		timeChart(deep) as never,
		'dot-1',
		{ selection: { predicate: () => null } } as never
	);
	lifecycle.setupComplete = true;
	const query = lifecycle.buildQuery();
	lifecycle.destroy();
	expect(query).not.toBeNull();
	const rows = await db.all(query!);
	return asReturned ? rows : rows.sort((a, b) => Number(a.y) - Number(b.y));
}

/** A row's exact value for `channel`, as the instant it names in microseconds from t0. */
function instant(row: Record<string, unknown>, channel: string): bigint {
	return BigInt(row[timeMicrosAlias(channel)] as bigint | number) - BigInt(T0.getTime()) * 1000n;
}

describe('a mark’s exact time values', () => {
	it('are selected beside the channel, exact to the microsecond', async () => {
		const rows = await rowsOf({ x: 'started', y: 'v' }, true);
		expect(rows.map((r) => instant(r, 'x'))).toEqual(ROWS.map((r) => micros(r.started)));
		// The channel's own column is as it was: an f32 of seconds.
		// (A microsecond after t0 comes out 0.95 µs: epoch() is a DOUBLE.)
		expect(Number(rows[0].x)).toBeCloseTo(1e-6, 6);
		expect(Number(rows[1].x)).toBe(Math.fround(Number(micros(ROWS[1].started)) / 1e6));
	});

	it('are in the first query of a mark that mounts on a scale already deep', async () => {
		// rowsOf makes the lifecycle on a scale whose view is deep before it
		// exists, and runs the one query it builds.
		const rows = await rowsOf({ x: 'started', y: 'v' }, true, true);
		expect(Object.keys(rows[0]).sort()).toEqual([timeMicrosAlias('x'), 'x', 'y'].sort());
	});

	it('are exact a century from the origin: no 32 bits of seconds on the way', async () => {
		await db.run(`CREATE OR REPLACE TABLE old AS SELECT * FROM (VALUES
			(TIMESTAMP '1900-01-01 00:00:00.000001', 1.0),
			(TIMESTAMP '2024-06-01 12:30:15.250001', 2.0)) v(started, v)`);
		const rows = await rowsOf({ x: 'started', y: 'v' }, true, true, 'old');
		const micros1900 = BigInt(Date.parse('1900-01-01T00:00:00Z')) * 1000n + 1n;
		expect(BigInt(rows[0][timeMicrosAlias('x')] as bigint | number)).toBe(micros1900);
		expect(instant(rows[1], 'x')).toBe(micros(ROWS[1].started));
	});

	it('are not selected until the axis’s view has gone deep: the query is the one it was', async () => {
		const rows = await rowsOf({ x: 'started', y: 'v' }, true, false);
		expect(Object.keys(rows[0]).sort()).toEqual(['x', 'y']);
	});

	it('are not selected by a mark that does not ask', async () => {
		const rows = await rowsOf({ x: 'started', y: 'v' }, false);
		expect(Object.keys(rows[0]).sort()).toEqual(['x', 'y']);
	});

	it('are each channel’s own, a NULL as its sentinel', async () => {
		const rows = await rowsOf({ x1: 'started', x2: 'ended', y: 'v' }, true);
		expect(rows.map((r) => instant(r, 'x1'))).toEqual(ROWS.map((r) => micros(r.started)));
		expect(instant(rows[0], 'x2')).toBe(micros(ROWS[0].ended!));
		// The least i64: the driver hands it back as the nearest double, -2^63 itself.
		expect(Number(rows[2][timeMicrosAlias('x2')])).toBe(Number(TIME_NULL_MICROS));
	});

	it('pass through a SQL stack, each row its own: the stack is a window over the row query', async () => {
		const rows = await rowsOf({ x: 'started', y: 'v', fill: 'v' }, true, true, 'events', [stack()]);
		expect(rows.map((r) => instant(r, 'x'))).toEqual(ROWS.map((r) => micros(r.started)));
		// Stacked as before, beside them.
		expect(rows.map((r) => [Number(r.y0), Number(r.y1)])).toEqual([
			[0, 1],
			[0, 2],
			[0, 3]
		]);
	});

	it('keep a stack to its own instant where the f32 ties: two series a second apart are not stacked', async () => {
		const base = BigInt(Date.parse('2034-01-01T00:00:00Z')) * 1000n;
		await db.run(`CREATE OR REPLACE TABLE apart AS SELECT * FROM (VALUES
			(make_timestamp(${base}), 1.0, 1.0),
			(make_timestamp(${base + 1_000_000n}), 2.0, 2.0),
			(make_timestamp(${base + 1_000_000n}), 4.0, 3.0)) v(started, v, s)`);
		const select = { x: 'started', y: 'v', fill: 's' };
		const rows = await rowsOf(select, true, true, 'apart', [stack()]);
		// One f32 for all three.
		expect(new Set(rows.map((r) => Number(r.x))).size).toBe(1);
		// The first alone at its instant; the two that share one, stacked.
		expect(rows.map((r) => [Number(r.y0), Number(r.y1)])).toEqual([
			[0, 1],
			[0, 2],
			[2, 6]
		]);
		// By the f32 alone (no exact values asked for), all three are one stack: as it was.
		const floats = await rowsOf(select, false, true, 'apart', [stack()]);
		expect(floats.map((r) => [Number(r.y0), Number(r.y1)])).toEqual([
			[0, 1],
			[1, 3],
			[3, 7]
		]);
	});

	it('order a connected mark’s rows where the f32 ties: stored out of order, drawn in time', async () => {
		// Ten years from the origin an f32 of seconds steps by 32 s: forty
		// rows a second apart share two or three of them. Stored shuffled.
		const base = BigInt(Date.parse('2034-01-01T00:00:00Z')) * 1000n;
		const order = Array.from({ length: 40 }, (_, i) => (i * 17) % 40);
		await db.run(`CREATE OR REPLACE TABLE shuffled AS SELECT * FROM (VALUES
			${order.map((k) => `(make_timestamp(${base + BigInt(k) * 1_000_000n}), ${k}.0)`).join(', ')}
			) v(started, v)`);
		const connected = { _orderConfig: { seriesChannel: null, dimensionChannel: 'x' } };
		const rows = await rowsOf(
			{ x: 'started', y: 'v' },
			true,
			true,
			'shuffled',
			[],
			connected,
			true
		);
		expect(new Set(rows.map((r) => Number(r.x))).size).toBeLessThan(5);
		expect(rows.map((r) => Number(r.y))).toEqual(Array.from({ length: 40 }, (_, i) => i));

		// Without the exact values the query is the one it was: by the f32 alone.
		const floats = await rowsOf(
			{ x: 'started', y: 'v' },
			false,
			true,
			'shuffled',
			[],
			connected,
			true
		);
		expect(Object.keys(floats[0]).sort()).toEqual(['x', 'y']);
	});

	it('are not selected by a query that aggregates: its time channel is a key', async () => {
		const rows = await rowsOf({ x: 'started', y: avg('v') }, true);
		expect(Object.keys(rows[0]).sort()).toEqual(['x', 'y']);
	});
});

describe('the exact values out of a result', () => {
	const alias = timeMicrosAlias('x');
	const table = (micros: unknown) =>
		tableFromArrays({ x: Float32Array.of(0, 1, 2), [alias]: micros } as never);

	it('are the result’s own BigInt64Arrays, a batch each, not converted', () => {
		const t = table(BigInt64Array.of(0n, 1_420_070_400_000_001n, TIME_NULL_MICROS));
		const words = new ArrowDataAccessor(t).timeMicros('x')!;
		expect(words.rows).toBe(3);
		expect(words.micros.length).toBe(1);
		expect(words.micros[0]).toBeInstanceOf(BigInt64Array);
		expect(Array.from(words.micros[0])).toEqual([0n, 1_420_070_400_000_001n, TIME_NULL_MICROS]);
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
