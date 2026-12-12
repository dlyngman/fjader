/**
 * What a time-binned mark's query costs with its exact edges, for
 * /test/time-bin-key's "Run edges". Since the exact time values, every
 * time-binned query selects each edge exactly beside its f32
 * (`__dplot_edge_*`, a DOUBLE of seconds from the origin from the bucket's
 * microseconds), orders by both, and pads by the exact edge; before, it did
 * none of that. That cost is paid at any zoom, not only far from the origin.
 *
 * edge-shapes.json holds the four shapes as `assembleQuery` writes them on
 * main (`main`) and with the exact edges (`edges`), each printed by this test
 * on its own build with the same inputs, not edited by hand:
 *
 *   oneDay, oneHour        a bin drawn with ONE edge and a count, unpadded
 *   paddedDay, paddedHour  a histogram (two edges) padded over a year's window
 *
 * PRINT_EDGE_SHAPES=<form> writes this build's under `<form>`, keeping the
 * other. Without it, the test checks that the shapes this build writes
 * return the same bins and counts as `main`'s (the exact edges aside).
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import duckdb from 'duckdb';
import { count, sql } from '@uwdata/mosaic-sql';
import { bin } from '$lib/sql/bin';
import { dense } from '$lib/transforms';
import { TransformCompiler } from '$lib/transforms/TransformCompiler';
import {
	assembleQuery,
	buildQueryParts,
	castNumeric
} from '$lib/components/marks/lifecycle/query-builder';
import type { BinPadding, BinWindow, MarkConfig } from '$lib/types';

// As the page's table: ten years from 2015, the origin its first second.
const T0 = Date.UTC(2015, 0, 1) / 1000;
const MAX_MS = (T0 + 315360000) * 1000;
const WINDOW: BinWindow = [Date.UTC(2023, 2, 20), Date.UTC(2024, 2, 19)];
const INFO = { t: { min: T0 * 1000, max: MAX_MS, type: 'date' } };
const FILE = fileURLToPath(new URL('./edge-shapes.json', import.meta.url));

let db: duckdb.Database;
const all = (q: string) =>
	new Promise<Record<string, unknown>[]>((res, rej) =>
		db.all(q, (e: Error | null, rows: Record<string, unknown>[]) => (e ? rej(e) : res(rows)))
	);

beforeAll(async () => {
	db = new duckdb.Database(':memory:');
	await all(`
		CREATE TABLE big AS
		SELECT TIMESTAMP '2015-01-01' + INTERVAL (CAST(hash(i) % 315360000 AS BIGINT)) SECOND AS t
		FROM range(200000) r(i)
	`);
});

afterAll(() => new Promise<void>((res) => db.close(() => res())));

/** A count of `t` in bins `interval` wide, drawn with `edges` (offsets of the bin), padded over the window or not. */
function shape(interval: 'day' | 'hour', edges: Record<string, number>, padded: boolean): string {
	const select: Record<string, unknown> = {};
	const bins: Record<string, BinPadding> = {};
	for (const [channel, offset] of Object.entries(edges)) {
		const node = bin('t', { interval: interval as never, offset });
		const bucket = node.resolve(INFO, 'time');
		select[channel] = sql`CAST((epoch(${bucket}) - ${T0}) AS REAL)`;
		bins[channel] = node.padding(INFO, 'time', null, 1, T0)!;
	}
	select.y = count();
	const compiler = new TransformCompiler(padded ? [dense()] : [], {
		markType: 'recty',
		table: 'big',
		x: Object.keys(edges)[0],
		y: 'y'
	} as MarkConfig);
	const parts = buildQueryParts(select, null, compiler.hasSQLTransforms());
	parts.bins = bins;
	const selectDef: Record<string, unknown> = {};
	for (const [channel, expr] of Object.entries(parts.selectDef)) {
		selectDef[channel] = castNumeric(expr, null);
	}
	return assembleQuery({
		table: 'big',
		parts: { ...parts, selectDef },
		filter: [],
		transformCompiler: compiler,
		binWindow: padded ? WINDOW : null
	}).toString();
}

const SHAPES = {
	oneDay: () => shape('day', { x: 0 }, false),
	oneHour: () => shape('hour', { x: 0 }, false),
	paddedDay: () => shape('day', { x1: 0, x2: 1 }, true),
	paddedHour: () => shape('hour', { x1: 0, x2: 1 }, true)
};

/** The bins and counts, by bin: what both forms must agree on. */
const counts = (rows: Record<string, unknown>[]) =>
	rows
		.map((r) => `${Number(r.x ?? r.x1)}:${Number(r.y)}`)
		.sort()
		.join(',');

describe('a time-binned query with its exact edges', () => {
	it('returns the bins and counts main does, and is printed for the page', async () => {
		const form = process.env.PRINT_EDGE_SHAPES;
		const saved: Record<string, Record<string, string>> = existsSync(FILE)
			? JSON.parse(readFileSync(FILE, 'utf8'))
			: {};
		const out: Record<string, string> = {};
		for (const [name, make] of Object.entries(SHAPES)) {
			const sqlText = make();
			out[name] = sqlText;
			const rows = await all(sqlText);
			expect(rows.length).toBeGreaterThan(300);
			const main = saved.main?.[name];
			if (!form && main) expect(counts(rows)).toEqual(counts(await all(main)));
		}
		if (form) writeFileSync(FILE, JSON.stringify({ ...saved, [form]: out }, null, '\t') + '\n');
		else expect(saved.main).toBeDefined();
	});
});
