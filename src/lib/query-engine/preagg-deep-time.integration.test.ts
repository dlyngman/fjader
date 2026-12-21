/**
 * Integration test: a time histogram brushed on its own axis at a deep view
 * (a minute wide, ten years from the origin) reads the same rows from a
 * preagg table as from its own query. The brush bins the axis at pixel width
 * around the view; rows years away fall in the window's edge bins.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import duckdb from 'duckdb';
import { count, sql } from '@uwdata/mosaic-sql';
import type { ExprNode } from '@uwdata/mosaic-sql';
import { QueryEngine, type DuckDBConnection } from './QueryEngine';
import { FilterGroup } from './FilterGroup.svelte';
import type { MarkHandle } from './MarkHandle.svelte';
import { TransformCompiler } from '$lib/transforms/TransformCompiler';
import { bin } from '$lib/sql/bin';
import { buildColumnRef, intervalPredicate } from '$lib/sql/predicates';
import { assembleMarkSQL, buildQueryParts, type QueryParts } from './query-builder';
import type { BinPadding, BinWindow, MarkConfig } from '$lib/types';
import { dense } from '$lib/transforms';
import { expectReadParity } from './preagg/read-parity.test.helper';

// Every preagg read is assembled both ways and compared (read-parity.test.helper).
vi.mock('./preagg/plan', async (original) =>
	(await import('./preagg/read-parity.test.helper')).checked(await original())
);
afterEach(() => expectReadParity());

const T0 = Date.UTC(2024, 0, 1) / 1000;
const MIN_MS = Date.UTC(2034, 0, 1);
const SECONDS = 120;
const MAX_MS = MIN_MS + (SECONDS - 1) * 1000;
// Two minutes of rows a second ten years out, and rows near the origin: what
// lies years from the view.
const SEED_SQL = `
CREATE TABLE far AS
SELECT TIMESTAMP '2034-01-01' + INTERVAL (i) SECOND AS t FROM range(${SECONDS}) r(i)
UNION ALL
SELECT TIMESTAMP '2024-01-01' + INTERVAL (i) DAY AS t FROM range(50) r(i)
`;
/** Seconds from the origin of the first of the two minutes. */
const FIRST = MIN_MS / 1000 - T0;
const BRUSH = 'interval-x-A';
const MARK = 'recty-b';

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
// Padded by dense(), as every mark's grouped result is: a row a second, bin after bin.
const compiler = new TransformCompiler([dense()], {
	markType: 'recty',
	table: 'far',
	x: 'x1',
	y: 'y'
} as MarkConfig);

beforeEach(async () => {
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

// The field's extent is all ten years: past the dense row limit in seconds, so
// the preagg table is not padded when built, and its read pads the window.
const INFO = { t: { min: T0 * 1000, max: MAX_MS, type: 'date' } };

/** One-second bins of `t`, both edges, as the mark's lifecycle makes them. */
function histogram(): QueryParts {
	const select: Record<string, unknown> = {};
	const bins: Record<string, BinPadding> = {};
	for (const [channel, offset] of [
		['x1', 0],
		['x2', 1]
	] as const) {
		const node = bin('t', { interval: 'second' as never, offset });
		const bucket = node.resolve(INFO, 'time');
		select[channel] = sql`CAST((epoch(${bucket}) - ${T0}) AS REAL)`;
		bins[channel] = node.padding(INFO, 'time', null, 1, T0)!;
	}
	select.y = count();
	const parts = buildQueryParts(select, null, compiler.hasSQLTransforms());
	parts.bins = bins;
	return parts;
}

/** The rows as numbers, in the order read: the order is the layout a renderer reads at stride. */
const numbers = (rows: Record<string, unknown>[]) =>
	rows.map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, Number(v)])));

describe('a time histogram brushed on its own axis at a deep view', () => {
	it('reads the same rows, in the same order, from its preagg table as from its own query', async () => {
		const parts = histogram();
		handle = engine.registerMark(
			MARK,
			{
				table: 'far',
				baseTable: 'far',
				parts,
				schema: new Map(),
				transformCompiler: compiler,
				route: { reads: [], chart: { name: 'B' } }
			},
			group
		);
		// A window of bins, as a binned mark at a deep view reads: dense() pads
		// the read, joining each slot to its row (an unwindowed table is padded
		// when it is built, and its read joins nothing).
		const window: BinWindow = [MIN_MS, MAX_MS];
		await settle(() =>
			handle.updateParams({ sort: undefined, limit: undefined, binWindow: window })
		);

		const ref = buildColumnRef('t', { originSeconds: T0 }) as ExprNode;
		const view: [number, number] = [FIRST + 30, FIRST + 90];
		await engine.activate(group, {
			sourceId: BRUSH,
			categoricalKey: null,
			dims: [{ kind: 'bin' as const, columnRef: ref, domain: view, pixelExtent: 1500 }]
		});

		const b = group.register(BRUSH, { chart: { name: 'A' } });
		for (const [lo, hi] of [
			[FIRST + 40, FIRST + 50],
			[FIRST + 41.5, FIRST + 52.25],
			[FIRST + 60, FIRST + 75]
		]) {
			await settle(() => b.update(intervalPredicate(ref, lo, hi), [lo, hi]));
			const query = conn.queries.filter((q) => !q.startsWith('CREATE')).at(-1)!;
			expect(query).toContain('__dplot_preagg_');
			const read = numbers(handle.arrowTable as unknown as Record<string, unknown>[]);
			const own = numbers(
				await conn.all(
					assembleMarkSQL({
						table: 'far',
						parts,
						schema: new Map(),
						transformCompiler: compiler,
						filter: [intervalPredicate(ref, lo, hi)],
						binWindow: window,
						cast: true
					})!
				)
			);
			// A row a second of the padded extent, each its own: 32 seconds share
			// an edge's f32 out here, and a slot matched by it would take every
			// one of their rows.
			expect(read.map((r) => r.__dplot_edge_x1)).toEqual(
				Array.from({ length: SECONDS }, (_, i) => FIRST + i)
			);
			expect(read).toEqual(own);
		}
	});
});
