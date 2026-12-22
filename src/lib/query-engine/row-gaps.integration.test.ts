/**
 * What a category with no rows left holds, on marks that draw a row each: a
 * brush empties 'c', and its median is nowhere while its count is 0. Run in
 * DuckDB on the query as the lifecycle assembles it.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import duckdb from 'duckdb';
import { avg, column, count, max, median, min, type ExprNode } from '@uwdata/mosaic-sql';
import { quantile } from '$lib/sql/quantile';
import { TransformCompiler } from '$lib/transforms/TransformCompiler';
import { withDenseCategories } from '$lib/transforms';
import type { MarkConfig } from '$lib/types';
import { assembleQuery, buildQueryParts, rowGapChannels } from './query-builder';

const db = new duckdb.Database(':memory:');
const all = (text: string) =>
	new Promise<Record<string, unknown>[]>((resolve, reject) =>
		db.all(text, (e: Error | null, rows: Record<string, unknown>[]) =>
			e ? reject(e) : resolve(rows)
		)
	);
beforeAll(async () => {
	await all(`CREATE TABLE cut_dim AS
		SELECT * FROM (VALUES ('a', NULL::VARCHAR, 0), ('b', NULL, 1), ('c', NULL, 2)) t(value, label, id)`);
	// What the brush leaves: nothing of 'c'.
	await all(`CREATE TABLE left_v AS
		SELECT * FROM (VALUES (0, 10.0), (0, 20.0), (1, 40.0)) t(cut_idx, price)`);
});
afterAll(() => new Promise<void>((resolve) => db.close(() => resolve())));

/** The marks' rows by category id: a, b and the emptied c. */
async function rows(measures: Record<string, ExprNode>) {
	const select = { x: column('cut_idx'), ...measures };
	const parts = buildQueryParts(select, null, true);
	const gaps = rowGapChannels(select);
	const config = {
		markType: 'mark',
		table: 'left_v',
		x: 'x',
		identity: { x: { dim: 'cut_dim', size: 3, positional: true } },
		...(gaps.length > 0 && { gaps })
	} as unknown as MarkConfig;
	const transformCompiler = new TransformCompiler(withDenseCategories([]), config);
	const text = String(assembleQuery({ table: 'left_v', parts, transformCompiler }));
	const byId = new Map((await all(text)).map((r) => [Number(r.x), r]));
	return Object.keys(measures).map((m) => [0, 1, 2].map((id) => Number(byId.get(id)?.[m])));
}

describe('a category with no rows left', () => {
	it('a dot or a tick at a median, a mean or an extreme: nowhere', async () => {
		for (const measure of [median('price'), avg('price'), min('price'), quantile('price', 0.5)]) {
			const [y] = await rows({ y: measure });
			expect(y[1]).toBe(40);
			expect(y[2]).toBeNaN();
		}
	});

	it('a dot at a count: 0', async () => {
		expect(await rows({ y: count() })).toEqual([[2, 1, 0]]);
	});

	it('a box and its whiskers: nowhere, both ends', async () => {
		const [lo, hi] = await rows({ y1: quantile('price', 0.25), y2: quantile('price', 0.75) });
		expect([lo[0], hi[0]]).toEqual([12.5, 17.5]);
		expect([lo[2], hi[2]]).toEqual([NaN, NaN]);
		const [low, high] = await rows({ y1: min('price'), y2: max('price') });
		expect([low[2], high[2]]).toEqual([NaN, NaN]);
	});

	it('a bar from 0 to a mean, or a count: 0, so it shrinks away', async () => {
		expect((await rows({ y2: avg('price') }))[0][2]).toBe(0);
		expect((await rows({ y2: count() }))[0][2]).toBe(0);
	});
});
