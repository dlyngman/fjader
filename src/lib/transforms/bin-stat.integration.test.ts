/**
 * A histogram's `stat` (binStat): its totals per unit of the bins, or as a
 * density of area 1. Run in DuckDB on a grouped result as the mark's query
 * returns it (extent channels, a total, a series, a facet), so the area and
 * the partitions are what the database computes, not what the SQL looks like.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import duckdb from 'duckdb';
import { Query, column } from '@uwdata/mosaic-sql';
import { binStat, stackY } from './index';
import type { MarkConfig } from '$lib/types';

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

const num = (v: unknown) => Number(v);
// As the lifecycle builds it for a RectYMark: the band named by its upper edge.
const config = {
	markType: 'recty',
	table: 'g',
	x: 'x2',
	y: 'y2',
	fill: 'fill'
} as unknown as MarkConfig;
/** The grouped rows as a mark's select: extent on x, count in y2, a series. */
const grouped = (from = 'g', extra: Record<string, string> = {}) =>
	Query.from(from).select({
		x1: column('x1'),
		x2: column('x2'),
		y1: column('y1'),
		y2: column('y2'),
		fill: column('fill'),
		...Object.fromEntries(Object.entries(extra).map(([k, v]) => [k, column(v)]))
	});
/** The area under each group's bars: sum of value × width. */
const area = (rows: Record<string, unknown>[], key?: string) => {
	const out = new Map<unknown, number>();
	for (const r of rows) {
		const k = key ? r[key] : 'all';
		out.set(k, (out.get(k) ?? 0) + num(r.y2) * (num(r.x2) - num(r.x1)));
	}
	return out;
};

describe('binStat over a grouped histogram', () => {
	let db: DB;
	beforeEach(async () => {
		db = openDB();
		// Bins of width 2 from 0; series 0 and 1; counts as BIGINT, as count() gives.
		await db.run(
			`CREATE TABLE g (x1 REAL, x2 REAL, y1 REAL, y2 BIGINT, fill INTEGER, cell VARCHAR)`
		);
		await db.run(`INSERT INTO g VALUES
			(0, 2, 0, 4, 0, 'a'), (2, 4, 0, 6, 0, 'a'), (4, 6, 0, 10, 0, 'a'),
			(0, 2, 0, 1, 1, 'a'), (2, 4, 0, 3, 1, 'a'), (4, 6, 0, 0, 1, 'a'),
			(0, 2, 0, 5, 0, 'b'), (2, 4, 0, 5, 0, 'b')`);
		await db.run(`CREATE VIEW ga AS SELECT * FROM g WHERE cell = 'a'`);
	});
	afterEach(async () => {
		await db.close();
	});

	it('density, common: the bars have area 1 together', async () => {
		const rows = await db.all(binStat('density').apply(grouped(), config).toString());
		expect(area(rows).get('all')).toBeCloseTo(1, 12);
		// A bin of 4 among 34: 4 / (34 × 2).
		const first = rows.find((r) => num(r.x1) === 0 && num(r.fill) === 0 && r.y2 !== undefined);
		expect(num(first!.y2)).toBeGreaterThan(0);
	});

	it('density, common false: each series has area 1', async () => {
		const rows = await db.all(
			binStat('density', { common: false }).apply(grouped(), config).toString()
		);
		const byFill = area(rows, 'fill');
		expect(byFill.get(0)).toBeCloseTo(1, 12);
		expect(byFill.get(1)).toBeCloseTo(1, 12);
	});

	it('density per facet: each cell has area 1', async () => {
		const c = { ...config } as MarkConfig;
		const rows = await db.all(
			binStat('density')
				.apply(grouped('g', { __facet: 'cell' }), c)
				.toString()
		);
		const byCell = area(rows, '__facet');
		expect(byCell.get('a')).toBeCloseTo(1, 12);
		expect(byCell.get('b')).toBeCloseTo(1, 12);
	});

	it('rate: each total over its bin width', async () => {
		const rows = await db.all(
			binStat('rate').apply(grouped('ga'), config).toString() + ' ORDER BY fill, x1'
		);
		expect(rows.map((r) => num(r.y2)).slice(0, 3)).toEqual([2, 3, 5]);
	});

	it('a series a brush emptied: 0, not NULL or NaN', async () => {
		await db.run(
			`CREATE TABLE e AS SELECT x1, x2, y1, 0::BIGINT AS y2, 7 AS fill, cell FROM g WHERE fill = 0`
		);
		const rows = await db.all(
			binStat('density', { common: false }).apply(grouped('e'), config).toString()
		);
		expect(rows.every((r) => r.y2 === 0)).toBe(true);
	});

	it('the baseline channel stays 0', async () => {
		const rows = await db.all(binStat('density').apply(grouped(), config).toString());
		expect(rows.every((r) => num(r.y1) === 0)).toBe(true);
	});

	it('stacked after it: the stack’s top is the whole’s density, area 1', async () => {
		const stacked = stackY().apply(binStat('density').apply(grouped('ga'), config), config);
		const rows = await db.all(stacked.toString());
		// The top of each bin's stack, by bin.
		const tops = new Map<number, number>();
		for (const r of rows) tops.set(num(r.x1), Math.max(tops.get(num(r.x1)) ?? 0, num(r.y1)));
		let a = 0;
		for (const [, top] of tops) a += top * 2;
		expect(a).toBeCloseTo(1, 12);
	});

	it('a time bin’s exact edges, not its f32 channels, give the width', async () => {
		// Far from the origin the REAL edges round onto each other: width 0.
		await db.run(`CREATE TABLE tm (x1 REAL, x2 REAL, y1 REAL, y2 BIGINT, fill INTEGER,
			__dplot_edge_x1 DOUBLE, __dplot_edge_x2 DOUBLE)`);
		await db.run(`INSERT INTO tm VALUES
			(1e9, 1e9, 0, 3, 0, 1e9, 1e9 + 1), (1e9, 1e9, 0, 1, 0, 1e9 + 1, 1e9 + 2)`);
		const q = Query.from('tm').select({
			x1: column('x1'),
			x2: column('x2'),
			y1: column('y1'),
			y2: column('y2'),
			fill: column('fill'),
			__dplot_edge_x1: column('__dplot_edge_x1'),
			__dplot_edge_x2: column('__dplot_edge_x2')
		});
		const rows = await db.all(binStat('density').apply(q, config).toString() + ' ORDER BY y2 DESC');
		expect(rows.map((r) => num(r.y2))).toEqual([0.75, 0.25]);
	});

	it('a horizontal histogram (axis x): its x2 totals, its y extent', async () => {
		await db.run(
			`CREATE TABLE h AS SELECT x1 AS y1, x2 AS y2, 0::REAL AS x1, y2 AS x2, fill FROM g WHERE cell = 'a'`
		);
		const c = {
			markType: 'rectx',
			table: 'h',
			x: 'x2',
			y: 'y2',
			fill: 'fill'
		} as unknown as MarkConfig;
		const q = Query.from('h').select({
			x1: column('x1'),
			x2: column('x2'),
			y1: column('y1'),
			y2: column('y2'),
			fill: column('fill')
		});
		const rows = await db.all(binStat('density', { axis: 'x' }).apply(q, c).toString());
		let a = 0;
		for (const r of rows) a += num(r.x2) * (num(r.y2) - num(r.y1));
		expect(a).toBeCloseTo(1, 12);
	});
});
