/**
 * Integration test: the SQL topN when a measure has no value.
 *
 * A mark's aggregate reaches topN as a REAL with NULL mapped to NaN (castReal),
 * and DuckDB orders NaN above every number. A category whose values are all
 * NULL has nothing to rank by, so it must not take a place in the top n; and
 * one empty (category, series) cell must not turn its category's total, and so
 * its rank, into NaN.
 *
 * Runs the mark's own assembly (buildQueryParts + assembleMarkSQL with its
 * REAL casts + TransformCompiler) against native DuckDB. Without the casts a
 * NULL sum stays NULL, which DuckDB orders last, and nothing is tested.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import duckdb from 'duckdb';
import { Query, column, sum, max, type ExprNode, type SelectQuery } from '@uwdata/mosaic-sql';
import {
	topN,
	rank,
	TransformCompiler,
	RANK_COLUMN,
	OTHER_IDS_COLUMN,
	OTHER_VALUES_COLUMN
} from './index';
import {
	buildQueryParts,
	assembleMarkSQL,
	castReal
} from '$lib/components/marks/lifecycle/query-builder';
import type { MarkConfig, NormalizedSortConfig, SqlTransform } from '$lib/types';

interface DB {
	run(sql: string): Promise<void>;
	all(sql: string): Promise<Record<string, unknown>[]>;
	close(): Promise<void>;
}

function openDB(): DB {
	const db = new duckdb.Database(':memory:');
	return {
		run: (sql) => new Promise((res, rej) => db.run(sql, (e: Error | null) => (e ? rej(e) : res()))),
		all: (sql) =>
			new Promise((res, rej) =>
				db.all(sql, (e: Error | null, rows: Record<string, unknown>[]) => (e ? rej(e) : res(rows)))
			),
		close: () => new Promise((res, rej) => db.close((e: Error | null) => (e ? rej(e) : res())))
	};
}

// By revenue: Big 300, Mid 200, Small 30. `Empty` has rows and no value at all;
// `Gap` (total 90) has no value in one of its two regions.
const SEED_SQL = `
CREATE TABLE sales AS
SELECT * FROM (VALUES
	('Big', 'North', 100),   ('Big', 'South', 200),
	('Mid', 'North', 150),   ('Mid', 'South', 50),
	('Small', 'North', 10),  ('Small', 'South', 20),
	('Gap', 'North', 90),    ('Gap', 'South', NULL),
	('Empty', 'North', NULL), ('Empty', 'South', NULL)
) AS t(category, region, revenue)
`;

const VERTICAL: MarkConfig = { markType: 'bary', table: 'sales', x: 'x', y: 'y2' };
const GROUPED: MarkConfig = { markType: 'bary', table: 'sales', x: 'x', y: 'y2', fill: 'fill' };

/** The categories topN keeps, in rank order. */
async function kept(
	db: DB,
	config: MarkConfig,
	select: Record<string, ExprNode>,
	n: number,
	orderConfig?: { seriesChannel: string | null; dimensionChannel: string }
): Promise<string[]> {
	const compiler = new TransformCompiler([topN(n)], config);
	const parts = buildQueryParts(select, orderConfig, true);
	// Cast, as the mark's own read is: that is what turns a NULL sum into NaN
	// before topN ranks by it.
	const text = assembleMarkSQL({
		table: 'sales',
		parts,
		schema: null,
		transformCompiler: compiler,
		filter: [],
		binWindow: null,
		cast: true
	})!;
	expect(text).toContain("'NaN'::REAL");
	const rows = await db.all(text);
	const rankOf = new Map<string, number>();
	for (const r of rows) rankOf.set(String(r.x), Number(r[RANK_COLUMN]));
	return [...rankOf.keys()].sort((a, b) => rankOf.get(a)! - rankOf.get(b)!);
}

describe('topN with NULL measures', () => {
	let db: DB;

	beforeAll(async () => {
		db = openDB();
		await db.run(SEED_SQL);
	});

	afterAll(async () => {
		await db.close();
	});

	it('simple bars: a category with no value does not take a place in the top n', async () => {
		const bands = await kept(db, VERTICAL, { x: column('category'), y2: sum('revenue') }, 2);
		expect(bands).toEqual(['Big', 'Mid']);
	});

	it('grouped bars: a category with no value does not take a place in the top n', async () => {
		const bands = await kept(
			db,
			GROUPED,
			{ x: column('category'), y2: sum('revenue'), fill: column('region') },
			2,
			{ seriesChannel: 'fill', dimensionChannel: 'x' }
		);
		expect(bands).toEqual(['Big', 'Mid']);
	});

	it('grouped bars: one empty cell leaves its category ranked by the rest', async () => {
		// Gap's total is 90 from its one region: third, behind Big and Mid and
		// ahead of Small (30). A NaN total would rank it first.
		const bands = await kept(
			db,
			GROUPED,
			{ x: column('category'), y2: sum('revenue'), fill: column('region') },
			3,
			{ seriesChannel: 'fill', dimensionChannel: 'x' }
		);
		expect(bands).toEqual(['Big', 'Mid', 'Gap']);
	});
});

// ---------------------------------------------------------------------------
// With identity: the Other bucket, and the `sort` prop's rank()
// ---------------------------------------------------------------------------

const CAT = '__dplot_dim_null_category';
const REG = '__dplot_dim_null_region';

describe('NULL measures with identity', () => {
	let db: DB;
	let otherId: number;
	let nameOf: Map<number, string>;

	beforeAll(async () => {
		db = openDB();
		await db.run(SEED_SQL);
		// The dims as categorical-identity builds them: ids by value order, dense
		// from 0, and a synthetic Other appended past the real categories.
		await db.run(
			`CREATE TABLE "${CAT}" AS
			 SELECT value, NULL::VARCHAR AS label, (ROW_NUMBER() OVER (ORDER BY value) - 1)::INT AS id
			 FROM (SELECT DISTINCT category AS value FROM sales)`
		);
		const dim = await db.all(`SELECT value, id FROM "${CAT}"`);
		nameOf = new Map(dim.map((r) => [Number(r.id), String(r.value)]));
		otherId = dim.length;
		nameOf.set(otherId, 'Other');
		await db.run(
			`CREATE TABLE "${REG}" AS
			 SELECT value, NULL::VARCHAR AS label, (ROW_NUMBER() OVER (ORDER BY value) - 1)::INT AS id
			 FROM (SELECT DISTINCT region AS value FROM sales)`
		);
		await db.run(
			`CREATE TABLE sales_v AS
			 SELECT s.*, c.id AS category_idx, r.id AS region_idx
			 FROM sales s JOIN "${CAT}" c ON s.category = c.value JOIN "${REG}" r ON s.region = r.value`
		);
	});

	afterAll(async () => {
		await db.close();
	});

	const config = (extra: Partial<MarkConfig> = {}): MarkConfig =>
		({
			markType: 'barY',
			table: 'sales_v',
			x: 'x',
			y: 'y2',
			groupKeys: ['x'],
			identity: { x: { dim: CAT, size: otherId + 1, positional: true, otherId } },
			...extra
		}) as MarkConfig;

	/** One row per category, the measure cast as a mark's own read casts it. */
	const perCategory = (): SelectQuery =>
		Query.from('sales_v')
			.select({ x: column('category_idx'), y2: castReal(sum(column('revenue'))) })
			.groupby(column('category_idx')) as SelectQuery;

	/** One row per (category, region). */
	const perCell = (): SelectQuery =>
		Query.from('sales_v')
			.select({
				x: column('category_idx'),
				fill: column('region_idx'),
				y2: castReal(sum(column('revenue')))
			})
			.groupby(column('category_idx'), column('region_idx')) as SelectQuery;

	const cells = (): MarkConfig =>
		config({
			fill: 'fill',
			groupKeys: ['x', 'fill'],
			identity: {
				x: { dim: CAT, size: otherId + 1, positional: true, otherId },
				fill: { dim: REG, size: 2, positional: false }
			}
		});

	/** Category names in rank order, one per category. */
	function order(rows: Record<string, unknown>[]): string[] {
		const best = new Map<number, number>();
		for (const r of rows) {
			const rk = Number(r[RANK_COLUMN]);
			if (!Number.isFinite(rk)) continue;
			const id = Number(r.x);
			best.set(id, Math.min(best.get(id) ?? Infinity, rk));
		}
		return [...best.entries()].sort((a, b) => a[1] - b[1]).map(([id]) => nameOf.get(id)!);
	}

	const others = (n: number) =>
		topN(n, { by: 'y2', includeOthers: true }) as unknown as SqlTransform;
	const sortX = (direction: 'asc' | 'desc'): NormalizedSortConfig => ({
		axis: 'x',
		channel: 'y',
		direction
	});

	describe('the Other bucket', () => {
		it('takes a category with no value as a member, and sums the rest', async () => {
			const rows = await db.all(others(2).apply(perCategory(), config()).toString());
			expect(order(rows)).toEqual(['Big', 'Mid', 'Other']);

			const other = rows.find((r) => Number(r.x) === otherId)!;
			// Small 30 + Gap 90; Empty adds nothing.
			expect(Number(other.y2)).toBe(120);
			const members = [...(other[OTHER_IDS_COLUMN] as number[])].map((id) => nameOf.get(id));
			expect(members.sort()).toEqual(['Empty', 'Gap', 'Small']);
			// What splits Other's bar by member: no NaN to add up.
			for (const v of other[OTHER_VALUES_COLUMN] as number[]) {
				expect(Number.isNaN(Number(v))).toBe(false);
			}
		});

		it('grouped: an empty cell among its members does not empty the series', async () => {
			const rows = await db.all(others(2).apply(perCell(), cells()).toString());
			expect(order(rows)).toEqual(['Big', 'Mid', 'Other']);

			const [north, south] = (await db.all(`SELECT id FROM "${REG}" ORDER BY value`)).map((r) =>
				Number(r.id)
			);
			const otherIn = (region: number) =>
				Number(rows.find((r) => Number(r.x) === otherId && Number(r.fill) === region)!.y2);
			// North: Small 10 + Gap 90. South: Small 20, Gap and Empty have no value.
			expect(otherIn(north)).toBe(100);
			expect(otherIn(south)).toBe(20);
		});
	});

	describe('a bar where nothing has a value', () => {
		// NaN, as the mark's own cast gives any measure with no value: the column
		// reaches the GPU as a Float32Array read without its validity bitmap, so
		// a NULL there would draw as 0.
		const nan = (v: unknown) => v !== null && Number.isNaN(Number(v));

		it('Other holding only a category with no value is NaN, not NULL', async () => {
			const rows = await db.all(others(4).apply(perCategory(), config()).toString());
			expect(order(rows)).toEqual(['Big', 'Mid', 'Gap', 'Small', 'Other']);
			const other = rows.find((r) => Number(r.x) === otherId)!;
			expect(nan(other.y2)).toBe(true);
		});

		it('a kept category with no value is NaN, not NULL', async () => {
			const rows = await db.all(others(10).apply(perCategory(), config()).toString());
			const empty = rows.find((r) => nameOf.get(Number(r.x)) === 'Empty')!;
			expect(nan(empty.y2)).toBe(true);
		});

		it('grouped: a series of Other with no valued member is NaN, not NULL', async () => {
			// Top 3 keeps Big, Mid and Gap: Other is Small and Empty, both regions
			// valued through Small. Top 4 leaves Empty alone in it.
			const rows = await db.all(others(4).apply(perCell(), cells()).toString());
			const inOther = rows.filter((r) => Number(r.x) === otherId);
			expect(inOther.length).toBe(2);
			for (const r of inOther) expect(nan(r.y2)).toBe(true);
		});

		it('without the casts (a tooltip table, a fit) it stays NULL', async () => {
			const uncast = Query.from('sales_v')
				.select({ x: column('category_idx'), y2: sum(column('revenue')) })
				.groupby(column('category_idx')) as SelectQuery;
			const rows = await db.all(others(4).apply(uncast, config()).toString());
			expect(rows.find((r) => Number(r.x) === otherId)!.y2).toBeNull();
		});
	});

	describe('the sort prop', () => {
		it('descending: a category with no value is last, not first', async () => {
			const rows = await db.all(rank(sortX('desc')).apply(perCategory(), config()).toString());
			expect(order(rows)).toEqual(['Big', 'Mid', 'Gap', 'Small', 'Empty']);
		});

		it('ascending: it is last as well', async () => {
			const rows = await db.all(rank(sortX('asc')).apply(perCategory(), config()).toString());
			expect(order(rows)).toEqual(['Small', 'Gap', 'Mid', 'Big', 'Empty']);
		});

		it('grouped: one empty cell leaves its category ranked by the rest', async () => {
			const rows = await db.all(rank(sortX('desc')).apply(perCell(), cells()).toString());
			expect(order(rows)).toEqual(['Big', 'Mid', 'Gap', 'Small', 'Empty']);
		});

		it('ungrouped rows: ranked by the extreme value they have', async () => {
			// A raw mark: one row per table row, no group keys. Big 200, Mid 150,
			// Gap 90 (its other row has no value), Small 20.
			const raw = Query.from('sales_v').select({
				x: column('category_idx'),
				y2: castReal(column('revenue'))
			}) as SelectQuery;
			const cfg = config({ groupKeys: undefined });
			const rows = await db.all(rank(sortX('desc')).apply(raw, cfg).toString());
			expect(order(rows)).toEqual(['Big', 'Mid', 'Gap', 'Small', 'Empty']);
		});
	});
});

// ---------------------------------------------------------------------------
// A value that is not a number
// ---------------------------------------------------------------------------

describe('ranking by a value that is not a number', () => {
	let db: DB;

	beforeAll(async () => {
		db = openDB();
		await db.run(`
			CREATE TABLE visits AS
			SELECT * FROM (VALUES
				('a', DATE '2024-03-01', 'pear'),
				('b', DATE '2024-01-01', 'apple'),
				('c', NULL, NULL),
				('d', DATE '2024-02-01', 'fig')
			) AS t(who, seen, fruit)
		`);
	});

	afterAll(async () => {
		await db.close();
	});

	const VISITS: MarkConfig = { markType: 'bary', table: 'visits', x: 'x', y: 'y2' };

	async function top(select: Record<string, ExprNode>, n: number): Promise<string[]> {
		const q = Query.from('visits').select(select).groupby(column('who')) as SelectQuery;
		const sql = (topN(n) as unknown as SqlTransform).apply(q, VISITS).toString();
		const rows = await db.all(sql);
		return rows
			.sort((a, b) => Number(a[RANK_COLUMN]) - Number(b[RANK_COLUMN]))
			.map((r) => String(r.x));
	}

	it('a date: latest first, a row with none last', async () => {
		expect(await top({ x: column('who'), y2: max('seen') }, 4)).toEqual(['a', 'd', 'b', 'c']);
	});

	it('a string: by its order, a row with none last', async () => {
		expect(await top({ x: column('who'), y2: max('fruit') }, 4)).toEqual(['a', 'd', 'b', 'c']);
	});
});
