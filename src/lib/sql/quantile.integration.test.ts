/**
 * quantile() in DuckDB: which of its two quantiles it asks for, and what the
 * engine answers for rows with no value. docs/duckdb-upgrade.md names this file.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import duckdb from 'duckdb';
import { Query, column, gt, median, quantile as mosaicQuantile } from '@uwdata/mosaic-sql';
import { quantile } from './quantile';

const db = new duckdb.Database(':memory:');
const all = (sql: string) =>
	new Promise<Record<string, unknown>[]>((resolve, reject) =>
		db.all(sql, (e: Error | null, rows: Record<string, unknown>[]) =>
			e ? reject(e) : resolve(rows)
		)
	);

beforeAll(async () => {
	await all(`CREATE TABLE q AS SELECT * FROM (VALUES
		('a', 1), ('a', 2), ('a', 3), ('a', 10), ('b', NULL), ('b', 4), ('b', 6), ('c', NULL)
	) AS t(k, v)`);
});
afterAll(() => new Promise<void>((resolve) => db.close(() => resolve())));

describe('quantile()', () => {
	it('interpolates, as median() does; mosaic-sql’s quantile() takes a value of the column', async () => {
		const [row] = await all(
			Query.from('q')
				.select({
					half: quantile('v', 0.5),
					middle: median('v'),
					discrete: mosaicQuantile('v', 0.5),
					quarter: quantile('v', 0.25),
					least: quantile('v', 0),
					most: quantile('v', 1)
				})
				.where(gt(column('v'), 0), `"k" = 'a'`)
				.toString()
		);
		expect(row).toEqual({
			half: 2.5,
			middle: 2.5,
			discrete: 2,
			quarter: 1.75,
			least: 1,
			most: 10
		});
	});

	it('leaves NULLs out, and is NULL for a group of nothing else', async () => {
		const rows = await all(
			Query.from('q')
				.select({ k: column('k'), q: quantile('v', 0.5) })
				.groupby('k')
				.orderby('k')
				.toString()
		);
		expect(rows).toEqual([
			{ k: 'a', q: 2.5 },
			{ k: 'b', q: 5 },
			{ k: 'c', q: null }
		]);
	});

	it('refuses a p outside 0 to 1', () => {
		for (const p of [-0.1, 25, NaN, '0.5' as never]) {
			expect(() => quantile('v', p)).toThrow('0 to 1');
		}
	});
});
