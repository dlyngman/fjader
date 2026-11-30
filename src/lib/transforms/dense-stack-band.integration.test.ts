/**
 * A stack over a band that is neither categorical nor binned is whole.
 *
 * `x="day"`, `y={sum(n)}`, `fill="carrier"`: a day a carrier has no row on
 * was a day its band had no vertex, so the band ran straight from its last
 * row to its next and did not sit on the bands under it. `dense()` pads such
 * a band from its own values when a stack follows. Run in DuckDB: the SQL's
 * shape says nothing about whether the bands meet.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import duckdb from 'duckdb';
import { Query, column, sum } from '@uwdata/mosaic-sql';
import { dense, stackY, stackX, withDenseCategories, STACK_BAND_ROW_LIMIT } from './index';
import type { MarkConfig, SqlTransform } from '$lib/types';

interface DB {
	run(s: string): Promise<void>;
	all(s: string): Promise<Record<string, unknown>[]>;
	close(): Promise<void>;
}
function openDB(): DB {
	const db = new duckdb.Database(':memory:');
	return {
		run: (s: string) => new Promise((r, j) => db.run(s, (e: Error | null) => (e ? j(e) : r()))),
		all: (s: string) =>
			new Promise((r, j) =>
				db.all(s, (e: Error | null, x: Record<string, unknown>[]) => (e ? j(e) : r(x)))
			),
		close: () => new Promise((r, j) => db.close((e: Error | null) => (e ? j(e) : r())))
	};
}

const config = {
	markType: 'areay',
	table: 't',
	x: 'x',
	y: 'y',
	fill: 'fill',
	groupKeys: ['x', 'fill']
} as unknown as MarkConfig;

/** A sum a day a carrier, as a mark's select: one row where there is data. */
const aggregate = (from = 't') =>
	Query.from(from)
		.select({ x: column('day'), fill: column('carrier'), y: sum(column('n')) })
		.groupby('day', 'carrier');

const num = (v: unknown) => Number(v);

describe('a stack over a band grouped on as it is', () => {
	let db: DB;

	beforeEach(async () => {
		db = openDB();
		await db.run(`CREATE TABLE t (day INTEGER, carrier REAL, n REAL)`);
		// Carrier 0 every day; carrier 1 on days 1 and 4 only; carrier 2 on day 2.
		await db.run(`INSERT INTO t VALUES
			(1, 0, 10), (2, 0, 20), (3, 0, 30), (4, 0, 40),
			(1, 1, 1), (4, 1, 4),
			(2, 2, 7)`);
	});
	afterEach(async () => {
		await db.close();
	});

	const stacked = (q = aggregate(), c = config) =>
		stackY()
			.apply(dense({ stack: 'y' }).apply(q, c), c)
			.toString() + ' ORDER BY fill, x';

	it('has every series at every band value, a missing one with no thickness', async () => {
		const rows = await db.all(stacked());
		expect(rows).toHaveLength(12);
		const of = (carrier: number) => rows.filter((r) => num(r.fill) === carrier);
		expect(of(1).map((r) => [num(r.x), num(r.y)])).toEqual([
			[1, 1],
			[2, 0],
			[3, 0],
			[4, 4]
		]);
		expect(of(2).map((r) => num(r.y))).toEqual([0, 7, 0, 0]);
	});

	it('so each band sits on the one below it at every band value', async () => {
		const rows = await db.all(stacked());
		for (const day of [1, 2, 3, 4]) {
			const at = rows.filter((r) => num(r.x) === day).sort((a, b) => num(a.fill) - num(b.fill));
			expect(num(at[0].y0)).toBe(0);
			for (let s = 1; s < at.length; s++) expect(num(at[s].y0)).toBe(num(at[s - 1].y1));
		}
		// Day 3: only carrier 0 has data, and the other two lie on its top edge.
		const day3 = rows.filter((r) => num(r.x) === 3).sort((a, b) => num(a.fill) - num(b.fill));
		expect(day3.map((r) => [num(r.y0), num(r.y1)])).toEqual([
			[0, 30],
			[30, 30],
			[30, 30]
		]);
	});

	it('pads only the series the aggregate has: one a filter left out stays out', async () => {
		const rows = await db.all(stacked(aggregate().where('carrier <> 2') as never));
		expect(new Set(rows.map((r) => num(r.fill)))).toEqual(new Set([0, 1]));
		expect(rows).toHaveLength(8);
	});

	it('matches a NULL series as a value: its rows are kept once, and padded', async () => {
		await db.run(`INSERT INTO t VALUES (1, NULL, 5), (3, NULL, 6)`);
		const rows = await db.all(
			dense({ stack: 'y' }).apply(aggregate(), config).toString() + ' ORDER BY fill NULLS FIRST, x'
		);
		const none = rows.filter((r) => r.fill === null);
		expect(none.map((r) => [num(r.x), num(r.y)])).toEqual([
			[1, 5],
			[2, 0],
			[3, 6],
			[4, 0]
		]);
		expect(rows).toHaveLength(16);
	});

	it('pads within a facet cell: a cell is its own stack', async () => {
		await db.run(`CREATE TABLE f (cell VARCHAR, day INTEGER, carrier REAL, n REAL)`);
		// Cell a: days 1, 2 and carriers 0, 1. Cell b: day 9 and carrier 5 alone.
		await db.run(`INSERT INTO f VALUES
			('a', 1, 0, 1), ('a', 2, 0, 2), ('a', 2, 1, 3), ('b', 9, 5, 4)`);
		const q = Query.from('f')
			.select({
				__facet: column('cell'),
				x: column('day'),
				fill: column('carrier'),
				y: sum(column('n'))
			})
			.groupby('cell', 'day', 'carrier');
		const c = { ...config, groupKeys: ['__facet', 'x', 'fill'] } as unknown as MarkConfig;
		const rows = await db.all(
			dense({ stack: 'y' }).apply(q, c).toString() + ' ORDER BY __facet, fill, x'
		);
		expect(rows.map((r) => [r.__facet, num(r.x), num(r.fill), num(r.y)])).toEqual([
			['a', 1, 0, 1],
			['a', 2, 0, 2],
			['a', 1, 1, 0],
			['a', 2, 1, 3],
			['b', 9, 5, 4]
		]);
	});

	it('gives the aggregate’s own rows when the padding would pass its limit', async () => {
		// Two series, one of them on one day in three: more than the limit, padded.
		const days = Math.ceil(STACK_BAND_ROW_LIMIT / 2) + 1;
		await db.run(`CREATE TABLE big AS
			SELECT d::INTEGER AS day, 0::REAL AS carrier, 1::REAL AS n FROM range(${days}) r(d)
			UNION ALL
			SELECT d::INTEGER, 1::REAL, 1::REAL FROM range(${days}) r(d) WHERE d % 3 = 0`);
		const [{ n }] = await db.all(
			`SELECT count(*) AS n FROM (${dense({ stack: 'y' }).apply(aggregate('big'), config)})`
		);
		expect(num(n)).toBe(days + Math.ceil(days / 3));
		// One day fewer: inside the limit, every day has both.
		await db.run(`DELETE FROM big WHERE day = ${days - 1}`);
		const [{ n: padded }] = await db.all(
			`SELECT count(*) AS n FROM (${dense({ stack: 'y' }).apply(aggregate('big'), config)})`
		);
		expect(num(padded)).toBe((days - 1) * 2);
	});

	describe('is left alone', () => {
		const untouched = (transform: SqlTransform, c = config) =>
			transform.apply(aggregate(), c).toString() === aggregate().toString();

		it('with no stack to follow: a line has no observation where it has no row', () => {
			expect(untouched(dense())).toBe(true);
		});

		it('when the band is binned or categorical: those are the other plans’ to pad or refuse', () => {
			const binned = { ...config, bins: { x: { kind: 'number' } } } as unknown as MarkConfig;
			expect(untouched(dense({ stack: 'y' }), binned)).toBe(true);
			const categorical = {
				...config,
				identity: { x: { positional: true, dim: 'd', size: 3 } }
			} as unknown as MarkConfig;
			expect(dense({ stack: 'y' }).apply(aggregate(), categorical).toString()).not.toContain(
				'__dense_out'
			);
		});

		it('with another group key in the rows, or no series', () => {
			const more = { ...config, groupKeys: ['x', 'fill', 'y'] } as unknown as MarkConfig;
			expect(untouched(dense({ stack: 'y' }), more)).toBe(true);
			const none = { ...config, fill: undefined } as unknown as MarkConfig;
			expect(untouched(dense({ stack: 'y' }), none)).toBe(true);
		});

		it('and publishes no alignment and no padding rows: its result is read as runs', () => {
			const d = dense({ stack: 'y' });
			expect(d.alignment!(['x', 'fill', 'y'], config)).toBeNull();
			expect(d.padRows!(['x', 'fill', 'y'], config)).toBeNull();
		});
	});

	it('is told the stack’s direction by withDenseCategories, for an implicit stack as for a written one', async () => {
		const horizontal = { ...config, x: 'y', y: 'x' } as unknown as MarkConfig;
		// stackX: the band is the y channel. Here that is the day, under the alias 'x'.
		const [d] = withDenseCategories([stackX()]) as SqlTransform[];
		expect(d.type).toBe('dense');
		expect(d.apply(aggregate(), horizontal).toString()).toContain('__dense_out');
		// And a stackY's band is the x channel.
		const [dy] = withDenseCategories([stackY()]) as SqlTransform[];
		expect(dy.apply(aggregate(), config).toString()).toContain('__dense_out');
		expect(dy.apply(aggregate(), horizontal).toString()).not.toContain('__dense_out');
	});
});
