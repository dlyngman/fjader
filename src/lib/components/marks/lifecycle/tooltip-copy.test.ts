import { describe, expect, it } from 'vitest';
import { avg, cast, column, count } from '@uwdata/mosaic-sql';
import type { DataAccessor } from '$lib/data/DataAccessor';
import { copyFromQuery, copyFromRows, tooltipTableName, type CopyFromQuery } from './tooltip-copy';

const schema = new Map([
	['price', { jsType: 'number' }],
	['name', { jsType: 'string' }]
]);

const copy = (over: Partial<CopyFromQuery> = {}): string =>
	copyFromQuery({
		table: '_tt_dot_1',
		query: 'SELECT 1',
		select: { x: 'price', y: count() },
		resolved: { x: column('price'), y: count() },
		schema,
		sorted: false,
		gaps: false,
		...over
	});

describe('tooltipTableName', () => {
	it('is the mark id as a table name', () => {
		expect(tooltipTableName('dot-a1b2c3d4')).toBe('_tt_dot_a1b2c3d4');
	});
});

describe('copyFromQuery', () => {
	it('is one statement that replaces the table from the mark’s query', () => {
		const sql = copy();
		expect(sql.startsWith('CREATE OR REPLACE TEMP TABLE "_tt_dot_1" AS SELECT *')).toBe(true);
		expect(sql).toContain('FROM (SELECT COLUMNS(');
		expect(sql).toContain('(SELECT 1)');
	});

	it('takes a time bin’s edges exactly where the query carries them', () => {
		const sql = copy({
			query: 'SELECT "x1", "x2", "__dplot_edge_x1", "__dplot_edge_x2", "y" FROM t',
			select: { x1: 'ts', x2: 'ts', y: count() },
			resolved: {}
		});
		expect(sql).toContain(
			' REPLACE ("__dplot_edge_x1" AS x1, "__dplot_edge_x2" AS x2, CAST(y AS DOUBLE) AS y)'
		);
	});

	it('takes a row’s instant from its microseconds, less the axis’s origin', () => {
		const query = 'SELECT "x", "y", "__fj_us_x" FROM t';
		const select = { x: 'ts', y: 'price' };
		const sql = copy({ query, select, resolved: {}, timeOrigin: () => 1000 });
		expect(sql).toContain(
			`CASE WHEN "__fj_us_x" = -9223372036854775807 - 1 THEN 'NaN'::DOUBLE ELSE CAST("__fj_us_x" - 1000000000 AS DOUBLE) / 1000000 END AS x`
		);
		expect(sql).toContain('CAST(y AS DOUBLE) AS y');
		// With no origin to count from, the channel's own f32.
		expect(copy({ query, select, resolved: {} })).toContain('CAST(x AS DOUBLE) AS x');
		expect(copy({ query, select, resolved: {}, timeOrigin: () => null })).toContain(
			'CAST(x AS DOUBLE) AS x'
		);
	});

	it('casts the positional channels the mark has to DOUBLE', () => {
		expect(copy()).toContain(' REPLACE (CAST(x AS DOUBLE) AS x, CAST(y AS DOUBLE) AS y)');
		expect(copy({ select: { x1: 'price', x2: 'price' }, resolved: {} })).toContain(
			' REPLACE (CAST(x1 AS DOUBLE) AS x1, CAST(x2 AS DOUBLE) AS x2)'
		);
	});

	it('leaves a raw column that is not a number as it is', () => {
		const sql = copy({ select: { x: 'name', y: count() }, resolved: { x: column('name') } });
		expect(sql).toContain(' REPLACE (CAST(y AS DOUBLE) AS y)');
	});

	it('casts an id column, which is a cast and not a raw column', () => {
		const sql = copy({
			select: { x: 'name', y: count() },
			resolved: { x: cast(column('__dplot_name_idx'), 'REAL'), y: count() }
		});
		expect(sql).toContain('CAST(x AS DOUBLE) AS x');
	});

	it('casts a channel whose id is joined after grouping: a raw column in the select, ids in the rows', () => {
		const over = { select: { x: 'name' }, resolved: { x: column('name') } };
		expect(copy(over)).not.toContain(' REPLACE (');
		expect(copy({ ...over, idChannels: new Map([['x', 'name']]) })).toContain(
			' REPLACE (CAST(x AS DOUBLE) AS x)'
		);
	});

	it('has no REPLACE without a positional channel', () => {
		expect(copy({ select: { fill: 'name' }, resolved: {} })).not.toContain('REPLACE (');
	});

	it('orders by the first x channel only when asked', () => {
		expect(copy()).not.toContain('ORDER BY');
		expect(copy({ sorted: true }).endsWith(' ORDER BY x')).toBe(true);
		expect(
			copy({ sorted: true, select: { x1: 'price', x2: 'price' } }).endsWith(' ORDER BY x1')
		).toBe(true);
		expect(copy({ sorted: true, select: { y: count() } })).not.toContain('ORDER BY');
	});

	it('leaves a path’s gaps out: the rows with a NaN positional measure', () => {
		const select = { x: 'price', y: avg('price'), stroke: 'name' };
		expect(copy({ select })).not.toContain('isnan');
		expect(copy({ select, gaps: true })).toContain(' WHERE NOT (isnan("y"))');
	});

	it('puts the gap filter before the order', () => {
		const sql = copy({ select: { x: 'price', y: avg('price') }, gaps: true, sorted: true });
		expect(sql.indexOf('WHERE NOT')).toBeLessThan(sql.indexOf('ORDER BY'));
	});
});

/** Rows as a mark's transformed data holds them. */
const rows = (columns: Record<string, unknown[]>): DataAccessor =>
	({
		length: Object.values(columns)[0]?.length ?? 0,
		columnNames: Object.keys(columns),
		getColumn: (name: string) => columns[name] ?? null
	}) as unknown as DataAccessor;

describe('copyFromRows', () => {
	it('is a drop, a create and an insert of the rows', () => {
		const statements = copyFromRows('_tt_bar_1', rows({ x: [0, 1], y: [2.5, 4] }));
		expect(statements).toEqual([
			'DROP TABLE IF EXISTS "_tt_bar_1"',
			'CREATE TEMP TABLE "_tt_bar_1" ("x" DOUBLE, "y" DOUBLE)',
			'INSERT INTO "_tt_bar_1" VALUES (0, 2.5), (1, 4)'
		]);
	});

	it('types a column by its first value, and quotes text', () => {
		const statements = copyFromRows('t', rows({ x: [1], label: ["it's"] }))!;
		expect(statements[1]).toContain('"label" VARCHAR');
		expect(statements[2]).toBe(`INSERT INTO "t" VALUES (1, 'it''s')`);
	});

	it('writes NaN and missing values as NULL', () => {
		const statements = copyFromRows('t', rows({ x: [NaN, 1], y: [null, undefined] }))!;
		expect(statements[2]).toBe('INSERT INTO "t" VALUES (NULL, NULL), (1, NULL)');
	});

	it('leaves the library’s own columns out', () => {
		const statements = copyFromRows('t', rows({ x: [1], __dplot_rank: [0] }))!;
		expect(statements[1]).toBe('CREATE TEMP TABLE "t" ("x" DOUBLE)');
	});

	it('is nothing without a column to write', () => {
		expect(copyFromRows('t', rows({ __dplot_rank: [0] }))).toBeNull();
		expect(copyFromRows('t', rows({}))).toBeNull();
	});
});
