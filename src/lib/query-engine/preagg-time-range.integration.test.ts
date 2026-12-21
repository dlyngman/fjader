/**
 * Integration test: a window over a span of time reads the same rows from a
 * preagg table as from the mark's own table.
 *
 * The table keeps the window's exact order value (query-builder's
 * `exactOrder`): its bin key where the bins are keyed, one more group column
 * for a bucket that is not, and the earliest timestamp a group for a column
 * drawn as it is. Runs QueryEngine end to end against native DuckDB, a brush
 * on another chart filtering the mark, and checks each read against the
 * mark's own query under the same filter.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import duckdb from 'duckdb';
import {
	column,
	currentRow,
	frameRange,
	interval,
	isBetween,
	count,
	preceding,
	sql,
	sum
} from '@uwdata/mosaic-sql';
import { QueryEngine, type DuckDBConnection } from './QueryEngine';
import { FilterGroup } from './FilterGroup.svelte';
import type { MarkHandle } from './MarkHandle.svelte';
import { TransformCompiler } from '$lib/transforms/TransformCompiler';
import { WINDOW_TIME_PREFIX } from '$lib/sql/window-time';
import type { BinPadding, MarkConfig } from '$lib/types';
import { dense } from '$lib/transforms';
import { assembleMarkSQL, buildQueryParts, type QueryParts } from './query-builder';
import { expectReadParity } from './preagg/read-parity.test.helper';

// Every preagg read is assembled both ways and compared (read-parity.test.helper).
vi.mock('./preagg/plan', async (original) =>
	(await import('./preagg/read-parity.test.helper')).checked(await original())
);
afterEach(() => expectReadParity());

// ev: one row an hour over 30 days, days 10..14 left out, in two series; `bx`
// counts the hours, for a brush on another chart to filter by.
const HOURS = 30 * 24;
const SEED_SQL = `
CREATE TABLE ev AS
SELECT TIMESTAMP '2024-01-01' + INTERVAL (i) HOUR AS t,
       CAST(i AS DOUBLE) AS bx,
       CASE WHEN i % 2 = 0 THEN 'a' ELSE 'b' END AS g,
       CAST(1 + i % 5 AS DOUBLE) AS v
FROM range(${HOURS}) r(i) WHERE i // 24 NOT BETWEEN 10 AND 14
`;
const T0 = Date.UTC(2024, 0, 1) / 1000;
const BRUSH = 'interval-x-A';
const CHART_A = { name: 'A' };
const CHART_B = { name: 'B' };
const MARK = 'line-b';
const X_DIM = {
	columnRef: column('bx'),
	domain: [0, HOURS] as [number, number],
	pixelExtent: HOURS
};

interface TestConn extends DuckDBConnection {
	queries: string[];
	all(sql: string): Promise<Record<string, unknown>[]>;
	close(): Promise<void>;
}

function openConn(): TestConn {
	const db = new duckdb.Database(':memory:');
	const all = (q: string) =>
		new Promise<Record<string, unknown>[]>((res, rej) =>
			db.all(q, (e: Error | null, rows: Record<string, unknown>[]) => (e ? rej(e) : res(rows)))
		);
	const queries: string[] = [];
	return {
		queries,
		all,
		// The handle stores whatever the connection returns: plain rows will do.
		async query(q: string) {
			queries.push(q);
			return (await all(q)) as never;
		},
		async exec(q: string) {
			queries.push(q);
			await all(q);
		},
		close: () =>
			new Promise<void>((res, rej) => db.close((e: Error | null) => (e ? rej(e) : res())))
	};
}

let conn: TestConn;
let engine: QueryEngine;
let group: FilterGroup;
let handle: MarkHandle;
let warn: ReturnType<typeof vi.spyOn>;
let compiler = new TransformCompiler([]);

beforeEach(async () => {
	compiler = new TransformCompiler([]);
	// A failed build or read only warns and falls back to the base table, so no
	// test would notice it; afterEach fails any test that warned of one.
	warn = vi.spyOn(console, 'warn');
	conn = openConn();
	await conn.all(SEED_SQL);
	engine = new QueryEngine(conn);
	group = new FilterGroup();
	group.setEngine(engine);
});

afterEach(async () => {
	const failed = warn.mock.calls.filter((args) => String(args[0]).includes('preagg'));
	warn.mockRestore();
	await engine.destroy();
	expect(failed.map((args) => args.map(String).join(' '))).toEqual([]);
});

async function settle(action: () => void): Promise<void> {
	const version = handle.dataVersion;
	action();
	await vi.waitFor(() => expect(handle.dataVersion).toBeGreaterThan(version));
}

async function register(parts: QueryParts): Promise<void> {
	handle = engine.registerMark(
		MARK,
		{
			table: 'ev',
			baseTable: 'ev',
			parts,
			schema: new Map(),
			transformCompiler: compiler,
			route: { reads: [], chart: CHART_B }
		},
		group
	);
	await settle(() => handle.updateParams({ sort: undefined, limit: undefined }));
}

const activate = () =>
	engine.activate(group, {
		sourceId: BRUSH,
		categoricalKey: null,
		dims: [{ kind: 'bin' as const, ...X_DIM }]
	});

const lastQuery = () => conn.queries.filter((q) => !q.startsWith('CREATE')).at(-1)!;
const tables = () => conn.queries.filter((q) => q.includes('TABLE IF NOT EXISTS "__dplot_preagg_'));

/** The mark's rows as numbers, in the order read. */
const numbers = (rows: Record<string, unknown>[]) =>
	rows.map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, Number(v)])));

/** Drag the brush, then: the mark read its preagg table, and got its own query's rows. */
async function dragAndCompare(parts: QueryParts, lo: number, hi: number): Promise<void> {
	const b = group.register(BRUSH, { chart: CHART_A });
	await settle(() => b.update(isBetween(column('bx'), [lo, hi]), [lo, hi]));
	expect(lastQuery()).toContain('__dplot_preagg_');
	const read = numbers(handle.arrowTable as unknown as Record<string, unknown>[]);
	const own = numbers(
		await conn.all(
			assembleMarkSQL({
				table: 'ev',
				parts,
				schema: new Map(),
				transformCompiler: compiler,
				filter: [isBetween(column('bx'), [lo, hi])],
				binWindow: null,
				cast: true
			})!
		)
	);
	expect(read.length).toBeGreaterThan(0);
	expect(read).toEqual(own);
	// The order value is the query's own: in no result.
	expect(Object.keys(read[0]).some((k) => k.startsWith(WINDOW_TIME_PREFIX))).toBe(false);
}

const week = () => frameRange([preceding(interval('day', 7)), currentRow()]);
const offset = (expr: string) => `CAST((epoch(${expr}) - ${T0}) AS REAL)`;
const EVERY = 'INTERVAL 1 day';
const BUCKET = `time_bucket(${EVERY}, "t")`;
const bin = (n: number): BinPadding => ({
	kind: 'time',
	source: '"t"',
	interval: EVERY,
	minMs: T0 * 1000,
	maxMs: (T0 + HOURS * 3600) * 1000,
	t0: T0,
	count: 30,
	offset: n
});

describe('a window over a span of time, read from a preagg table', () => {
	it('binned, its bins keyed: the table’s own bin key is the order value', async () => {
		const parts = buildQueryParts(
			{
				x1: sql([offset(BUCKET)] as never),
				x2: sql([offset(`${BUCKET} + (${EVERY}) * 1`)] as never),
				stroke: column('g'),
				y: sum('v').partitionby('g').orderby('t').frame(week())
			},
			{ seriesChannel: 'stroke', dimensionChannel: 'x1' },
			false,
			new Map([['stroke', 'g']])
		);
		parts.bins = { x1: bin(0), x2: bin(1) };
		parts.binColumns = new Map([['t', 'x1']]);
		parts.timeChannels = new Map([['x1', sql([BUCKET] as never)]]);
		await register(parts);
		await activate();
		// Nothing more is kept for it than the key the bins are grouped by.
		expect(tables().at(-1)).not.toContain(WINDOW_TIME_PREFIX);
		await dragAndCompare(parts, 0, HOURS);
		await dragAndCompare(parts, 100, 500);
	});

	it('a window-only line, given dense() as binned lines are: padded on neither read', async () => {
		// Its only aggregate is its window, so it has no group keys, and dense()
		// leaves its base read as it is. The preagg read must too: padded, it
		// holds a row for every bucket of the extent, zeros outside the brush,
		// and ordered bucket by bucket, where it has series, they alternate row
		// by row, which a line draws as dots.
		compiler = new TransformCompiler([dense()], {
			markType: 'line',
			table: 'ev',
			x: 'x1',
			y: 'y'
		} as MarkConfig);
		const parts = buildQueryParts(
			{
				x1: sql([offset(BUCKET)] as never),
				x2: sql([offset(`${BUCKET} + (${EVERY}) * 1`)] as never),
				y: sum('v').orderby('t').frame(week())
			},
			{ seriesChannel: null, dimensionChannel: 'x1' },
			true
		);
		parts.bins = { x1: bin(0), x2: bin(1) };
		parts.binColumns = new Map([['t', 'x1']]);
		parts.timeChannels = new Map([['x1', sql([BUCKET] as never)]]);
		expect(parts.groupKeys).toBeNull();
		await register(parts);
		await activate();
		await dragAndCompare(parts, 100, 500);
		// The brushed hours fall on days 4..20, less the gap on days 10..14: no
		// other day is padded in.
		expect((handle.arrowTable as unknown as unknown[]).length).toBe(12);
		await dragAndCompare(parts, 0, HOURS);
	});

	it('binned on one edge channel: the bucket is a column of the table', async () => {
		const parts = buildQueryParts(
			{
				x: sql([offset(BUCKET)] as never),
				stroke: column('g'),
				y: sum('v').partitionby('g').orderby('t').frame(week())
			},
			{ seriesChannel: 'stroke', dimensionChannel: 'x' },
			false,
			new Map([['stroke', 'g']])
		);
		parts.bins = { x: bin(0) };
		parts.binColumns = new Map([['t', 'x']]);
		parts.timeChannels = new Map([['x', sql([BUCKET] as never)]]);
		await register(parts);
		await activate();
		// As the bin's key (a time bin is grouped by its bucket whatever number
		// of edges the mark draws of it), which the window's order reads.
		expect(tables().at(-1)).toContain('time_bucket(INTERVAL 1 day, "t") AS "__bin0"');
		await dragAndCompare(parts, 0, HOURS);
		await dragAndCompare(parts, 100, 500);
	});

	it('unbinned: each timestamp is a group of the table, and a group of the read', async () => {
		const parts = buildQueryParts(
			{
				x: sql([offset('"t"')] as never),
				stroke: column('g'),
				y: sum('v').partitionby('g').orderby('t').frame(week())
			},
			{ seriesChannel: 'stroke', dimensionChannel: 'x' },
			false,
			new Map([
				['x', 't'],
				['stroke', 'g']
			])
		);
		parts.timeChannels = new Map([['x', column('t')]]);
		await register(parts);
		await activate();
		// The exact value itself, grouped by: no minimum of it a group.
		expect(tables().at(-1)).toContain('"t" AS "__dplot_wt_x"');
		expect(tables().at(-1)).not.toMatch(/min\("t"\)/i);
		await dragAndCompare(parts, 0, HOURS);
		await dragAndCompare(parts, 100, 500);
	});

	it('binned and padded by dense(): a padded bucket stands in the window where its bucket is', async () => {
		// A windowed mark's table is not padded: dense() pads its read. Days
		// 10..14 hold no row, so their buckets are padded, each at its own day.
		compiler = new TransformCompiler([dense()], {
			markType: 'recty',
			table: 'ev',
			x: 'x1',
			y: 'y'
		} as MarkConfig);
		const parts = buildQueryParts(
			{
				x1: sql([offset(BUCKET)] as never),
				x2: sql([offset(`${BUCKET} + (${EVERY}) * 1`)] as never),
				n: count(),
				y: (count() as never as { orderby: (c: string) => { frame: (f: unknown) => unknown } })
					.orderby('t')
					.frame(week())
			},
			null,
			true
		);
		parts.bins = { x1: bin(0), x2: bin(1) };
		parts.binColumns = new Map([['t', 'x1']]);
		parts.timeChannels = new Map([['x1', sql([BUCKET] as never)]]);
		await register(parts);
		await activate();
		await dragAndCompare(parts, 0, HOURS);
		const rows = numbers(handle.arrowTable as unknown as Record<string, unknown>[]);
		// Days 0..30: the padding runs through the bucket the domain ends on.
		expect(rows).toHaveLength(31);
		// The gap's buckets are rows: counting nothing of their own, and the days
		// before them still in their week. Inclusive at both ends: a week back
		// from a bucket is eight buckets.
		expect(rows.map((r) => r.n).slice(9, 16)).toEqual([24, 0, 0, 0, 0, 0, 24]);
		expect(rows[9].y).toBe(8 * 24);
		expect(rows[10].y).toBe(7 * 24);
		expect(rows[14].y).toBe(3 * 24);
		await dragAndCompare(parts, 100, 500);
	});
});
