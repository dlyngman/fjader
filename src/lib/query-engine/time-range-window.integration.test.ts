/**
 * Integration test: a window over a SPAN OF TIME on a time axis
 * (`RANGE BETWEEN INTERVAL 7 day PRECEDING AND CURRENT ROW`).
 *
 * A time channel is drawn as seconds from its scale's origin in f32, which an
 * INTERVAL cannot be subtracted from. A window with such a frame orders by the
 * channel's exact value instead, carried beside it inside the mark's query
 * (query-builder's `exactOrder`) and in no result. Runs the SQL the query
 * builder assembles against native DuckDB, beside the same window written by
 * hand over the table's own timestamps.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import duckdb from 'duckdb';
import {
	column,
	count,
	currentRow,
	following,
	frameRange,
	frameRows,
	interval,
	preceding,
	sql,
	sum
} from '@uwdata/mosaic-sql';
import { dense } from '$lib/transforms';
import { TransformCompiler } from '$lib/transforms/TransformCompiler';
import { WINDOW_TIME_PREFIX } from '$lib/sql/window-time';
import type { BinPadding, MarkConfig } from '$lib/types';
import {
	assembleMarkSQL,
	buildQueryParts,
	type QueryParts
} from '$lib/components/marks/lifecycle/query-builder';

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

const T0 = Date.UTC(2024, 0, 1) / 1000;

// sparse: one row a day at noon, on ten days of fifteen (weekends and a gap
//   left out), in two series.
// hourly: one row an hour over 60 days, days 20..29 left out entirely.
const SEED_SQL = `
CREATE TABLE sparse AS
SELECT TIMESTAMP '2024-01-01 12:00:00' + to_days(CAST(d AS INTEGER)) AS ts, g, CAST(d + 1 AS DOUBLE) AS v
FROM (VALUES (0),(1),(2),(5),(6),(7),(8),(12),(13),(14)) days(d), (VALUES ('a'),('b')) series(g);
CREATE TABLE hourly AS
SELECT TIMESTAMP '2024-01-01' + INTERVAL (i) HOUR AS t, 1.0 AS v FROM range(60 * 24) r(i)
WHERE i // 24 NOT BETWEEN 20 AND 29;
`;

let db: DB;
beforeAll(async () => {
	db = openDB();
	await db.run(SEED_SQL);
});
afterAll(async () => db.close());

const week = () => frameRange([preceding(interval('day', 7)), currentRow()]);
const offset = (expr: string) => `CAST((epoch(${expr}) - ${T0}) AS REAL)`;
const compiler = new TransformCompiler([]);

/** The query of `parts`, as a mark reads it. */
const read = (table: string, parts: QueryParts, transformCompiler = compiler) =>
	assembleMarkSQL({
		table,
		parts,
		schema: null,
		transformCompiler,
		filter: [],
		binWindow: null,
		cast: true
	})!;

// --- Unbinned: x is the column itself, drawn as an offset. -------------------

/** A line of `y` over `ts`, a series a group, as the lifecycle hands it over. */
function unbinned(y: unknown): QueryParts {
	const parts = buildQueryParts(
		{ x: sql([offset('"ts"')] as never), stroke: column('g'), y },
		{ seriesChannel: 'stroke', dimensionChannel: 'x' },
		false,
		// Taken before the offset is written in: x IS the column.
		new Map([
			['x', 'ts'],
			['stroke', 'g']
		])
	);
	parts.timeChannels = new Map([['x', column('ts')]]);
	return parts;
}

describe('an unbinned time axis', () => {
	it('sums the calendar week before each row, not the seven rows before it', async () => {
		const ranged = await db.all(
			read('sparse', unbinned(sum('v').partitionby('g').orderby('ts').frame(week())))
		);
		const byHand = await db.all(`
			SELECT g, sum(sum(v)) OVER (PARTITION BY g ORDER BY ts
				RANGE BETWEEN INTERVAL 7 day PRECEDING AND CURRENT ROW) AS y
			FROM sparse GROUP BY g, ts ORDER BY g, ts`);
		expect(ranged).toHaveLength(20);
		expect(ranged.map((r) => Number(r.y))).toEqual(byHand.map((r) => Number(r.y)));

		// Seven ROWS back reach across the gaps: other sums from the seventh row on.
		const rowed = await db.all(
			read(
				'sparse',
				unbinned(
					sum('v')
						.partitionby('g')
						.orderby('ts')
						.frame(frameRows([preceding(7), currentRow()]))
				)
			)
		);
		expect(rowed.slice(0, 6).map((r) => Number(r.y))).toEqual(
			ranged.slice(0, 6).map((r) => Number(r.y))
		);
		expect(Number(rowed[9].y)).toBeGreaterThan(Number(ranged[9].y));
	});

	it('returns the mark’s channels and nothing else', async () => {
		const rows = await db.all(
			read('sparse', unbinned(sum('v').partitionby('g').orderby('ts').frame(week())))
		);
		expect(Object.keys(rows[0]).sort()).toEqual(['stroke', 'x', 'y']);
	});

	it('takes a month, which is not a count of seconds', async () => {
		const month = frameRange([preceding(interval('month', 1)), currentRow()]);
		const rows = await db.all(
			read('sparse', unbinned(sum('v').partitionby('g').orderby('ts').frame(month)))
		);
		const byHand = await db.all(`
			SELECT sum(sum(v)) OVER (PARTITION BY g ORDER BY ts
				RANGE BETWEEN INTERVAL 1 month PRECEDING AND CURRENT ROW) AS y
			FROM sparse GROUP BY g, ts ORDER BY g, ts`);
		expect(rows.map((r) => Number(r.y))).toEqual(byHand.map((r) => Number(r.y)));
	});

	it('takes a centred span and one that lags', async () => {
		const centred = frameRange([preceding(interval('day', 3)), following(interval('day', 3))]);
		const lagged = frameRange([preceding(interval('day', 14)), preceding(interval('day', 7))]);
		for (const [frame, text] of [
			[centred, 'INTERVAL 3 day PRECEDING AND INTERVAL 3 day FOLLOWING'],
			[lagged, 'INTERVAL 14 day PRECEDING AND INTERVAL 7 day PRECEDING']
		] as const) {
			const rows = await db.all(
				read('sparse', unbinned(sum('v').partitionby('g').orderby('ts').frame(frame)))
			);
			const byHand = await db.all(`
				SELECT sum(sum(v)) OVER (PARTITION BY g ORDER BY ts RANGE BETWEEN ${text}) AS y
				FROM sparse GROUP BY g, ts ORDER BY g, ts`);
			// A lagged span before the first rows holds nothing: NULL by hand, NaN as read.
			const value = (v: unknown) => (v == null || Number.isNaN(Number(v)) ? null : Number(v));
			expect(rows.map((r) => value(r.y))).toEqual(byHand.map((r) => value(r.y)));
		}
	});
});

describe('a window over rows, or unbounded, on a time axis', () => {
	// Ordered by the time's exact value, as a span of time is: the f32 channel
	// ties rows a second apart far from its origin, and its window's N rows
	// would then be N of those ties' groups.
	const cases = {
		'a ROWS frame': [
			frameRows([preceding(7), currentRow()]),
			'ROWS BETWEEN 7 PRECEDING AND CURRENT ROW'
		],
		'an unbounded RANGE': [
			frameRange([null, currentRow()]),
			'RANGE BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW'
		]
	} as const;
	for (const [name, [frame, byHandFrame]] of Object.entries(cases)) {
		it(`${name}: orders by the exact time, and sums as written by hand`, async () => {
			const query = read('sparse', unbinned(sum('v').partitionby('g').orderby('ts').frame(frame)));
			expect(query).toContain(`ORDER BY "${WINDOW_TIME_PREFIX}x"`);
			const rows = await db.all(query);
			const byHand = await db.all(`
				SELECT g, sum(sum(v)) OVER (PARTITION BY g ORDER BY ts ${byHandFrame}) AS y
				FROM sparse GROUP BY g, ts ORDER BY g, ts`);
			expect(rows).toHaveLength(20);
			expect(rows.map((r) => Number(r.y))).toEqual(byHand.map((r) => Number(r.y)));
		});
	}

	it('a RANGE of bare numbers (mosaic-sql keeps them as they are): ordered by the channel too', async () => {
		const frame = frameRange([-604800, 0] as never);
		const query = read('sparse', unbinned(sum('v').partitionby('g').orderby('ts').frame(frame)));
		expect(query).toMatch(/OVER \(PARTITION BY "stroke" ORDER BY "x" RANGE/);
		expect(await db.all(query)).toHaveLength(20);
	});

	it('a RANGE of plain numbers: an offset in seconds, ordered by the channel, as it was', async () => {
		const frame = frameRange([preceding(604800), currentRow()]);
		const query = read('sparse', unbinned(sum('v').partitionby('g').orderby('ts').frame(frame)));
		// A timestamp refuses a numeric offset: the window orders by the seconds.
		expect(query).toMatch(/OVER \(PARTITION BY "stroke" ORDER BY "x" RANGE/);
		expect(await db.all(query)).toHaveLength(20);
		await expect(
			db.all(`SELECT sum(v) OVER (PARTITION BY g ORDER BY ts
				RANGE BETWEEN 604800 PRECEDING AND CURRENT ROW) FROM sparse`)
		).rejects.toThrow();
	});

	it('a mark with no window carries none either', () => {
		expect(read('sparse', unbinned(sum('v')))).not.toContain(WINDOW_TIME_PREFIX);
	});
});

// --- Binned: x1 and x2 are a time bucket's edges. ---------------------------

const MIN_MS = Date.UTC(2024, 0, 1);
const MAX_MS = MIN_MS + (60 * 24 - 1) * 3600_000;
const bucket = (every: string) => `time_bucket(${every}, "t")`;
const edge = (every: string, n: number) => offset(`${bucket(every)} + (${every}) * ${n}`);
const bins = (every: string, perDay: number): Record<string, BinPadding> => {
	const of = (n: number): BinPadding => ({
		kind: 'time',
		source: '"t"',
		interval: every,
		minMs: MIN_MS,
		maxMs: MAX_MS,
		t0: T0,
		count: 60 * perDay,
		offset: n
	});
	return { x1: of(0), x2: of(1) };
};

/** A histogram over `t` in buckets of `every`, its `y` a window, as the lifecycle hands it over. */
function binned(every: string, perDay: number, y: unknown, sqlTransforms = false): QueryParts {
	const parts = buildQueryParts(
		{ x1: sql([edge(every, 0)] as never), x2: sql([edge(every, 1)] as never), y },
		null,
		sqlTransforms
	);
	parts.bins = bins(every, perDay);
	parts.binColumns = new Map([['t', 'x1']]);
	parts.timeChannels = new Map([
		['x1', sql([bucket(every)] as never)],
		['x2', sql([`${bucket(every)} + ${every}`] as never)]
	]);
	return parts;
}

/** The same window, by hand, over the buckets' own timestamps. */
const bucketsByHand = (every: string, agg: string, frame: string) => `
	SELECT k, ${agg}(c) OVER (ORDER BY k RANGE BETWEEN ${frame}) AS y
	FROM (SELECT ${bucket(every)} AS k, sum(v) AS c FROM hourly GROUP BY k) ORDER BY k`;

describe('a binned time axis', () => {
	for (const [every, perDay] of [
		['INTERVAL 1 day', 1],
		['INTERVAL 12 hour', 2]
	] as const) {
		it(`buckets of ${every}: the week before each bucket’s start, whatever the bucket`, async () => {
			const parts = binned(every, perDay, sum('v').orderby('t').frame(week()));
			const query = read('hourly', parts);
			// Its bins are grouped by a key, which IS the bucket: written where the
			// key is selected and grouped by, and read from there, not a third time.
			expect(query.split(bucket(every)).length - 1).toBe(2);
			expect(query).toContain(`"__bin0" AS "${WINDOW_TIME_PREFIX}x1"`);
			const rows = await db.all(query);
			const byHand = await db.all(
				bucketsByHand(every, 'sum', 'INTERVAL 7 day PRECEDING AND CURRENT ROW')
			);
			expect(rows).toHaveLength(50 * perDay);
			expect(rows.map((r) => Number(r.y))).toEqual(byHand.map((r) => Number(r.y)));
			expect(Object.keys(rows[0]).sort()).toEqual(['x1', 'x2', 'y']);
		});
	}

	it('one edge channel: the bucket is a second group key, and the groups are as they were', async () => {
		const every = 'INTERVAL 1 day';
		const parts = buildQueryParts(
			{ x: sql([edge(every, 0)] as never), y: sum('v').orderby('t').frame(week()) },
			null,
			false
		);
		parts.bins = { x: bins(every, 1).x1 };
		parts.binColumns = new Map([['t', 'x']]);
		parts.timeChannels = new Map([['x', sql([bucket(every)] as never)]]);
		const rows = await db.all(read('hourly', parts));
		const byHand = await db.all(
			bucketsByHand(every, 'sum', 'INTERVAL 7 day PRECEDING AND CURRENT ROW')
		);
		expect(rows).toHaveLength(50);
		expect(rows.map((r) => Number(r.y))).toEqual(byHand.map((r) => Number(r.y)));
		expect(Object.keys(rows[0]).sort()).toEqual(['x', 'y']);
	});
});

describe('a binned time axis, padded by dense()', () => {
	const every = 'INTERVAL 1 day';
	const config = {
		markType: 'recty',
		table: 'hourly',
		x: 'x1',
		y: 'y'
	} as MarkConfig;
	const padding = new TransformCompiler([dense()], config);

	it('a padded bucket stands in the window where its bucket is', async () => {
		// Bars of a count, with the week's count beside it. (A mark whose only
		// aggregate is its window has no group keys of its own, and is not
		// padded; one with a plain aggregate too is.) Days 20..29 hold no row:
		// padded at 0, each at its own day. Were a padded row's order value
		// missing, it would stand outside every week, and the first days of the
		// gap would count nothing of the week before them.
		const rolling = (
			count() as never as { orderby: (c: string) => { frame: (f: unknown) => unknown } }
		)
			.orderby('t')
			.frame(week());
		const parts = buildQueryParts(
			{
				x1: sql([edge(every, 0)] as never),
				x2: sql([edge(every, 1)] as never),
				n: count(),
				y: rolling
			},
			null,
			true
		);
		parts.bins = bins(every, 1);
		parts.binColumns = new Map([['t', 'x1']]);
		parts.timeChannels = new Map([['x1', sql([bucket(every)] as never)]]);
		expect(parts.groupKeys).toEqual(['x1', 'x2']);
		const rows = await db.all(read('hourly', parts, padding));
		expect(rows).toHaveLength(60);

		const byHand = await db.all(`
			SELECT k, sum(c) OVER (ORDER BY k RANGE BETWEEN INTERVAL 7 day PRECEDING AND CURRENT ROW) AS y
			FROM (
				SELECT d.k, coalesce(a.c, 0) AS c
				FROM range(TIMESTAMP '2024-01-01', TIMESTAMP '2024-03-01', INTERVAL 1 day) AS d(k)
				LEFT JOIN (SELECT ${bucket(every)} AS k, count(*) AS c FROM hourly GROUP BY k) AS a USING (k)
			) ORDER BY k`);
		expect(rows.map((r) => Number(r.y))).toEqual(byHand.map((r) => Number(r.y)));
		// The gap's own buckets are rows, counting the days still in their week.
		expect(Number(rows[20].y)).toBe(7 * 24);
		expect(Number(rows[27].y)).toBe(0);
		expect(Number(rows[30].y)).toBe(24);
		expect(rows.map((r) => Number(r.n)).slice(18, 22)).toEqual([24, 24, 0, 0]);
		// The channels, and beside each time bin edge its exact value: no
		// window's order column, which is the query's own.
		expect(Object.keys(rows[0]).sort()).toEqual([
			'__dplot_edge_x1',
			'__dplot_edge_x2',
			'n',
			'x1',
			'x2',
			'y'
		]);
	});
});
