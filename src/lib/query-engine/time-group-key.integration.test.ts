/**
 * Integration test: a grouped line on an unbinned time axis groups by the
 * time itself, not by the f32 it is drawn as.
 *
 * A time channel holds seconds from an origin in f32. Ten years from the
 * origin an f32 steps 32 seconds, so one-second rows grouped by the channel
 * merge 32 at a time: an aggregated line averages 32 seconds a point, and a
 * rolling average's window of N rows spans N groups of 32 seconds, a window
 * that changes with how far the view is from the origin. Grouped by the
 * exact time beside the channel, a group is a second wherever it is. Run in
 * native DuckDB, base reads against the same SQL by hand, and a preagg read
 * under a brush against the mark's own query.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import duckdb from 'duckdb';
import { avg, column, following, frameRows, preceding, sql } from '@uwdata/mosaic-sql';
import type { ExprNode } from '@uwdata/mosaic-sql';
import { QueryEngine, type DuckDBConnection } from './QueryEngine';
import { FilterGroup } from './FilterGroup.svelte';
import type { MarkHandle } from './MarkHandle.svelte';
import { TransformCompiler } from '$lib/transforms/TransformCompiler';
import { buildColumnRef, intervalPredicate } from '$lib/interactors/brush-utils';
import {
	assembleMarkSQL,
	buildQueryParts,
	type QueryParts
} from '$lib/components/marks/lifecycle/query-builder';

const T0 = Date.UTC(2024, 0, 1) / 1000;
const SECONDS = 120;
// Two minutes of rows a second ten years out, two series, a value each.
const SEED_SQL = `
CREATE TABLE far AS
SELECT TIMESTAMP '2034-01-01' + INTERVAL (i) SECOND AS t, g, CAST(i * 10 + g AS DOUBLE) AS v
FROM range(${SECONDS}) r(i), (VALUES (0), (1)) s(g)
UNION ALL
SELECT TIMESTAMP '2024-01-01' + INTERVAL (i) DAY AS t, 0 AS g, 1.0 AS v FROM range(50) r(i)
`;
const FIRST = Date.UTC(2034, 0, 1) / 1000 - T0;
const BRUSH = 'interval-x-A';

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
const compiler = new TransformCompiler([]);

/** A line of `y` over `t` by series `g`, as the lifecycle hands it over: x counted from t0. */
function line(y: unknown): QueryParts {
	const parts = buildQueryParts(
		{ x: sql`CAST((epoch(${column('t')}) - ${T0}) AS REAL)`, stroke: column('g'), y },
		{ seriesChannel: 'stroke', dimensionChannel: 'x' },
		false,
		new Map([
			['x', 't'],
			['stroke', 'g']
		])
	);
	parts.timeChannels = new Map([['x', column('t') as ExprNode]]);
	return parts;
}

const read = (parts: QueryParts, filter: unknown[] = []) =>
	conn.all(
		assembleMarkSQL({
			table: 'far',
			parts,
			schema: new Map(),
			transformCompiler: compiler,
			filter,
			binWindow: null,
			cast: true
		})!
	);

/** Rows as numbers, ordered by series, then x, then y (rows that share an x's f32 tie). */
const rows = (r: Record<string, unknown>[]) =>
	r
		.map((row) => [Number(row.stroke), Number(row.x), Number(row.y)])
		.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);

/** The same rows, y to the f32 a mark's channels are read as (the truth is in doubles). */
function expectSameRows(got: number[][], truth: number[][]): void {
	expect(got).toHaveLength(truth.length);
	for (let i = 0; i < truth.length; i++) {
		expect(got[i].slice(0, 2)).toEqual(truth[i].slice(0, 2));
		expect(got[i][2]).toBeCloseTo(truth[i][2], 3);
	}
}

describe('a grouped line on an unbinned time axis ten years out', () => {
	beforeEach(async () => {
		conn = openConn();
		await conn.all(SEED_SQL);
	});
	afterEach(async () => conn.close());

	it('an aggregated line: a group a second, not 32 seconds an f32', async () => {
		const got = rows(await read(line(avg('v'))));
		const truth = rows(
			await conn.all(`SELECT g AS stroke, CAST(epoch(t) - ${T0} AS REAL) AS x, avg(v) AS y
				FROM far GROUP BY g, t`)
		);
		expect(got).toHaveLength(SECONDS * 2 + 50);
		expectSameRows(got, truth);
	});

	it('a rolling average: a window of rows of seconds, as near the origin', async () => {
		const rolling = avg('v')
			.partitionby('g')
			.orderby('t')
			.frame(frameRows([preceding(2), following(2)]));
		const got = rows(await read(line(rolling)));
		const truth = rows(
			await conn.all(`SELECT g AS stroke, CAST(epoch(t) - ${T0} AS REAL) AS x,
				avg(avg(v)) OVER (PARTITION BY g ORDER BY t ROWS BETWEEN 2 PRECEDING AND 2 FOLLOWING) AS y
				FROM far GROUP BY g, t`)
		);
		expect(got).toHaveLength(SECONDS * 2 + 50);
		expectSameRows(got, truth);
	});
});

describe('a grouped line ten years out, brushed, read from its preagg table', () => {
	let engine: QueryEngine;
	let group: FilterGroup;
	let handle: MarkHandle;
	let warn: ReturnType<typeof vi.spyOn>;

	beforeEach(async () => {
		conn = openConn();
		await conn.all(SEED_SQL);
		warn = vi.spyOn(console, 'warn');
		engine = new QueryEngine(conn);
		group = new FilterGroup();
		group.setEngine(engine);
	});
	afterEach(async () => {
		const failed = warn.mock.calls.filter((args) => String(args[0]).includes('preagg'));
		warn.mockRestore();
		// Closes the connection too.
		await engine.destroy();
		expect(failed.map((args) => args.map(String).join(' '))).toEqual([]);
	});

	async function settle(action: () => void): Promise<void> {
		const version = handle.dataVersion;
		action();
		await vi.waitFor(() => expect(handle.dataVersion).toBeGreaterThan(version));
	}

	for (const [name, y] of [
		['an aggregated line', () => avg('v')],
		[
			'a rolling average',
			() =>
				avg('v')
					.partitionby('g')
					.orderby('t')
					.frame(frameRows([preceding(2), following(2)]))
		]
	] as const) {
		it(`${name}: the same rows as its own query`, async () => {
			const parts = line(y());
			handle = engine.registerMark(
				`line-${name.length}`,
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
			await settle(() => handle.updateParams({ sort: undefined, limit: undefined }));

			const ref = buildColumnRef('t', { originSeconds: T0 }) as ExprNode;
			await engine.activate(group, {
				sourceId: BRUSH,
				categoricalKey: null,
				dims: [
					{
						kind: 'bin' as const,
						columnRef: ref,
						domain: [FIRST + 10, FIRST + 110],
						pixelExtent: 1500
					}
				]
			});
			const b = group.register(BRUSH, { chart: { name: 'A' } });
			const [lo, hi] = [FIRST + 20, FIRST + 80];
			await settle(() => b.update(intervalPredicate(ref, lo, hi), [lo, hi]));
			const query = conn.queries.filter((q) => !q.startsWith('CREATE')).at(-1)!;
			expect(query).toContain('__dplot_preagg_');
			const got = rows(handle.arrowTable as unknown as Record<string, unknown>[]);
			const own = rows(await read(parts, [intervalPredicate(ref, lo, hi)]));
			expect(got.length).toBeGreaterThan(SECONDS);
			expect(got).toEqual(own);
		});
	}
});
