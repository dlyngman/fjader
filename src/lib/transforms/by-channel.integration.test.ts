/**
 * Integration test: `by`, a line's or an area's series channel, is a SQL
 * keyword (GROUP BY, PARTITION BY, ORDER BY). Its alias must be quoted on
 * every path that writes SQL by hand: the grouped query, dense()'s padding
 * and its gaps, stack()'s padding, topN()'s series ranking, and the tooltip's
 * copy and table lookup. Each case runs against native DuckDB, with the
 * series on `by` and again on the colour channel: the same rows either way.
 * (The preagg read is in preagg-value.integration.test.ts.)
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import duckdb from 'duckdb';
import { column, count, eq, literal, sql, type ExprNode } from '@uwdata/mosaic-sql';
import { topN, stackY, withDenseCategories, TransformCompiler } from './index';
import {
	buildQueryParts,
	assembleQuery,
	castReal,
	pathGapChannels
} from '$lib/components/marks/lifecycle/query-builder';
import { copyFromQuery } from '$lib/components/marks/lifecycle/tooltip-copy';
import { tableLookupSql } from '$lib/components/marks/lifecycle/tooltip-source';
import type { BinPadding, MarkConfig, Transform } from '$lib/types';

interface DB {
	run(sql: string): Promise<void>;
	all(sql: string): Promise<Record<string, unknown>[]>;
	close(): Promise<void>;
}

function openDB(): DB {
	const db = new duckdb.Database(':memory:');
	return {
		run: (q) => new Promise((res, rej) => db.run(q, (e: Error | null) => (e ? rej(e) : res()))),
		all: (q) =>
			new Promise((res, rej) =>
				db.all(q, (e: Error | null, rows: Record<string, unknown>[]) => (e ? rej(e) : res(rows)))
			),
		close: () => new Promise((res, rej) => db.close((e: Error | null) => (e ? rej(e) : res())))
	};
}

// Five series over 24 hours: series c has 50 - 8c rows, so they rank 0 > 1 >
// ... > 4. Series 0 and 1 only on day 0, the rest only on day 1.
const BINS = 24;
const SERIES = 5;
const SEED_SQL = `
CREATE TABLE f AS
SELECT ((i * 7) % 24) + 0.5 AS hour, c::INT AS c, CASE WHEN c < 2 THEN 0 ELSE 1 END AS day
FROM range(${SERIES}) cs(c), range(50) r(i)
WHERE i < 50 - 8 * c;
CREATE TABLE c_dim AS SELECT DISTINCT c AS value, NULL::VARCHAR AS label, c::INT AS id FROM f;
`;

let db: DB;
beforeAll(async () => {
	db = openDB();
	await db.run(SEED_SQL);
});
afterAll(async () => db.close());

const HOUR_BIN = sql`CAST(floor("hour") AS REAL)`;
const HOUR_BINS: Record<string, BinPadding> = {
	x: { kind: 'number', source: '"hour"', min: 0, alpha: 1, count: BINS, offset: 0 }
};

type Series = 'by' | 'stroke' | 'fill';

interface Case {
	series: Series;
	/** An area (a fill, or `by` beside a constant one), else a line. */
	area?: boolean;
	transforms: Transform[];
	filter?: ExprNode;
	stacked?: boolean;
}

/** A path mark's query, assembled as the lifecycle does, and its rows (the series as `series`). */
async function run(c: Case): Promise<{ sql: string; rows: Record<string, number>[] }> {
	const select: Record<string, ExprNode> = {
		x: HOUR_BIN,
		y: castReal(count()),
		[c.series]: castReal(column('c'))
	};
	const parts = buildQueryParts(select, { seriesChannel: c.series, dimensionChannel: 'x' }, true);
	parts.bins = HOUR_BINS;
	const topped = c.transforms.some((t) => t.type === 'topN');
	const config = {
		markType: c.area ? 'areay' : 'line',
		table: 'f',
		x: 'x',
		y: 'y',
		...(c.series === 'fill' ? { fill: 'fill' } : {}),
		identity: { [c.series]: { dim: 'c_dim', size: SERIES, positional: false } },
		...(c.stacked ? {} : { gaps: pathGapChannels(select), absentSeriesGap: true }),
		rankedSeries: topped ? c.series : null,
		// As MarkLifecycleV2 states it: the mark's series channel.
		series: c.series,
		path: true
	} as MarkConfig;
	const compiler = new TransformCompiler(withDenseCategories(c.transforms), config);
	const query = assembleQuery({
		table: 'f',
		parts,
		transformCompiler: compiler,
		filter: c.filter ? [c.filter] : []
	});
	const text = String(query);
	const rows = (await db.all(text)).map((row) => {
		const out: Record<string, number> = {};
		for (const [k, v] of Object.entries(row)) out[k === c.series ? 'series' : k] = Number(v);
		return out;
	});
	return { sql: text, rows };
}

/** Rows as sorted strings, NaN included, for comparing two reads. */
const canon = (rows: Record<string, number>[]) =>
	rows.map((row) => JSON.stringify(Object.entries(row).map(([k, v]) => [k, String(v)]))).sort();

/** The same case with the series on `by` and on `other`: the same rows, and `by` quoted. */
async function same(c: Omit<Case, 'series'>, other: Series) {
	const viaBy = await run({ ...c, series: 'by' });
	const viaOther = await run({ ...c, series: other });
	expect(viaBy.sql).toContain('"by"');
	// Never bare: an alias or a reference written without quotes.
	expect(viaBy.sql).not.toMatch(/(AS|\.|,|\()\s*by\b/i);
	expect(canon(viaBy.rows)).toEqual(canon(viaOther.rows));
	return viaBy;
}

describe('a line or area series on `by`, against DuckDB', () => {
	it('the grouped query, padded to every bin and series (dense)', async () => {
		const { rows } = await same({ transforms: [] }, 'stroke');
		// One row per bin per series, and the absent series' row.
		expect(rows).toHaveLength(BINS * (SERIES + 1));
		expect(new Set(rows.map((r) => r.series))).toEqual(new Set([0, 1, 2, 3, 4, -1]));
	});

	it('dense() under a filter: an emptied series is a gap partition by `by`', async () => {
		const { rows } = await same(
			{ transforms: [topN(2)], filter: eq(column('day'), literal(1)) },
			'stroke'
		);
		// The top two on day 1 drawn, the others gaps.
		const drawn = new Set(rows.filter((r) => !Number.isNaN(r.y)).map((r) => r.series));
		expect(drawn).toEqual(new Set([2, 3]));
	});

	it('topN() ranks the series on `by`', async () => {
		const { rows } = await same({ transforms: [topN(3)] }, 'stroke');
		const drawn = new Set(rows.filter((r) => !Number.isNaN(r.y)).map((r) => r.series));
		expect(drawn).toEqual(new Set([0, 1, 2]));
	});

	it('stack() pads and stacks an area by `by`', async () => {
		const { rows } = await same({ area: true, transforms: [stackY()], stacked: true }, 'fill');
		expect(rows.some((r) => r.y1 > r.y0)).toBe(true);
	});

	it('topN() then stack() on an area by `by`', async () => {
		const { rows } = await same(
			{ area: true, transforms: [topN(3), stackY()], stacked: true },
			'fill'
		);
		const drawn = new Set(rows.filter((r) => !Number.isNaN(r.y1)).map((r) => r.series));
		expect(drawn).toEqual(new Set([0, 1, 2]));
	});

	it('the tooltip copy and a hover over it keep `by`', async () => {
		const { sql: query } = await run({ series: 'by', transforms: [] });
		await db.run(
			copyFromQuery({
				table: '_tt_by',
				query,
				select: { x: HOUR_BIN, y: count(), by: column('c') },
				resolved: {},
				schema: null,
				sorted: true,
				gaps: true
			})
		);
		const hover = await db.all(
			`SELECT "by", ROW_NUMBER() OVER (PARTITION BY "by" ORDER BY x) AS _rn FROM "_tt_by" WHERE x BETWEEN 3 AND 4`
		);
		expect(hover.length).toBeGreaterThan(0);
		expect(hover.every((r) => r.by != null)).toBe(true);
	});

	it('a raw-row hover lookup selects `by` from the table', async () => {
		const lookup = tableLookupSql({
			table: 'f',
			select: { x: 'hour', y: 'c', by: 'c' },
			where: [],
			box: { x: [3, 4], y: null }
		});
		expect(lookup).toContain('AS "by"');
		const rows = await db.all(lookup);
		expect(rows.length).toBeGreaterThan(0);
		expect(rows.every((r) => r.by === r.y)).toBe(true);
	});
});
