/**
 * The share a curve's or a histogram's tooltip says, as a hover comes by it: a row
 * looked up in the tooltip table, found again in the result, and counted there;
 * against the table's own rows, in DuckDB. Over two series, days of unequal months
 * far from the scale's origin, and bins an f32 cannot tell apart.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import duckdb from 'duckdb';
import { tableFromArrays } from '@uwdata/flechette';
import { column, count, Query } from '@uwdata/mosaic-sql';
import { ArrowDataAccessor } from '$lib/data/DataAccessor';
import { bin, binEdgeAlias } from '$lib/sql/bin';
import { binStat, kde, stackY, TransformCompiler } from '$lib/transforms';
import type { MarkConfig, Transform } from '$lib/types';
import type { RowLayout } from '../lifecycle/row-layout';
import { copyFromQuery, copyFromRows } from '../lifecycle/tooltip-copy';
import { curveTip, resultRowOf, shareBelow } from './distribution-tip';

const db = new duckdb.Database(':memory:');
const all = (text: string) =>
	new Promise<Record<string, unknown>[]>((resolve, reject) =>
		db.all(text, (e: Error | null, rows: Record<string, unknown>[]) =>
			e ? reject(e) : resolve(rows)
		)
	);
afterAll(() => new Promise<void>((resolve) => db.close(() => resolve())));

const DAY = 86400;
/** Ten years from the scale's origin, where an f32 steps by 32 seconds. */
const FAR = 3650 * DAY;
/** Bins by name: their edges, and what the query counts them from. */
const BINS = {
	numbers: { edges: Array.from({ length: 25 }, (_, i) => i * 2), origin: 0, exact: false },
	'time, from its own origin': {
		edges: Array.from({ length: 25 }, (_, i) => FAR + i * 3600),
		origin: FAR,
		exact: false
	},
	'months, their edges exact': {
		edges: [0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334, 365].map((d) => FAR + d * DAY),
		origin: 0,
		exact: true
	}
};
type Bins = keyof typeof BINS;

beforeAll(async () => {
	for (const [i, { edges }] of Object.values(BINS).entries()) {
		const [lo, hi] = [edges[0], edges.at(-1)!];
		await all(
			`CREATE TABLE edges${i} AS SELECT * FROM (VALUES ${edges
				.slice(1)
				.map((e, k) => `(${edges[k]}::DOUBLE, ${e}::DOUBLE)`)
				.join(', ')}) AS e(lo, hi)`
		);
		await all(`CREATE TABLE t${i} AS
			SELECT s::INT AS s, ${lo} + ${hi - lo} * pow((i * 0.6180339887) % 1, 1 + s) AS v
			FROM range(2) ss(s), range(500) r(i) WHERE i < 200 + 300 * s`);
	}
});

async function mark(o: { bins: Bins; transforms: Transform[]; series: boolean }) {
	const { origin, exact } = BINS[o.bins];
	const at = Object.keys(BINS).indexOf(o.bins);
	const js = o.transforms.some((t) => t.stage === 'js');
	// Grouped and padded, bin first, as the mark's query is.
	await all(`CREATE OR REPLACE VIEW grouped AS
		SELECT ((lo + hi) / 2 - ${origin})::REAL AS x, (lo - ${origin})::REAL AS x1,
			(hi - ${origin})::REAL AS x2, count(v)::REAL AS y, 0::REAL AS y1, count(v)::REAL AS y2, d.s::REAL AS fill,
			lo AS ${binEdgeAlias('x1')}, hi AS ${binEdgeAlias('x2')}
		FROM edges${at} e CROSS JOIN (SELECT unnest(${o.series ? '[0, 1]' : '[0]'}) AS s) d
		LEFT JOIN t${at} t ON v >= lo AND v < hi AND ${o.series ? 't.s = d.s' : 'true'}
		GROUP BY lo, hi, d.s`);
	const names = ['x', 'x1', 'x2', 'y', 'y1', 'y2', ...(o.series ? ['fill'] : [])];
	const kept = [...names, ...(exact ? [binEdgeAlias('x1'), binEdgeAlias('x2')] : [])];
	const config = {
		markType: 'areay',
		table: 't',
		x: 'x2',
		y: 'y',
		valueAxis: 'y',
		path: true,
		series: o.series ? 'fill' : null
	} as unknown as MarkConfig;
	let query = Query.from('grouped').select(Object.fromEntries(kept.map((n) => [n, column(n)])));
	for (const t of o.transforms) if (t.stage === 'sql') query = t.apply(query, config) as never;
	const text = `SELECT * FROM (${query}) ORDER BY ${exact ? binEdgeAlias('x1') : 'x1'}${o.series ? ', fill' : ''}`;
	const rows = await all(text);
	const result = new ArrowDataAccessor(
		tableFromArrays(
			Object.fromEntries(
				Object.keys(rows[0]).map((name) => {
					const values = rows.map((r) => Number(r[name]));
					const exactly = name.startsWith('__dplot_');
					return [name, exactly ? Float64Array.from(values) : Float32Array.from(values)];
				})
			) as never
		) as never
	);
	const series = o.series ? 2 : 1;
	const layout: RowLayout = { kind: 'grid', facets: 1, bins: rows.length / series, series };
	const data = js
		? new TransformCompiler(
				o.transforms.filter((t) => t.stage === 'js'),
				config
			).applyToData(result, config, {}, { rowLayout: layout })
		: result;
	const select = { x: bin('v'), x1: bin('v'), x2: bin('v'), y: count(), y1: 0, y2: count() };
	const copied = js
		? copyFromRows('tip', data, { x: origin })!
		: [
				copyFromQuery({
					table: 'tip',
					query: text,
					select,
					resolved: {},
					schema: null,
					sorted: false,
					gaps: false,
					timeOrigins: { x: origin }
				})
			];
	for (const statement of copied) await all(statement);
	const tip = curveTip(select, o.transforms, o.series ? 'fill' : null)!;
	return { at, tip, rows: { data, origins: { x: origin }, bins: { layout, windowed: false } } };
}

const CASES: [string, Transform[]][] = [
	['a kde()', [kde({ bandwidth: 3 })]],
	['a kde() of one total', [kde({ bandwidth: 3, common: true })]],
	['a stacked kde()', [kde({ bandwidth: 3 }), stackY({ engine: 'js' })]],
	['a density histogram', [binStat('density', { common: false })]],
	['a stacked density histogram', [binStat('density'), stackY()]],
	['a rate histogram', [binStat('rate')]]
];

describe('the share a tooltip says of a bin', () => {
	for (const bins of Object.keys(BINS) as Bins[]) {
		for (const [name, transforms] of CASES) {
			for (const series of [true, false]) {
				it(`${name} over ${bins}, ${series ? 'two series' : 'one curve'}`, async () => {
					const { at, tip, rows } = await mark({ bins, transforms, series });
					const { exact } = BINS[bins];
					const looked = await all('SELECT * FROM tip');
					expect(looked).toHaveLength((BINS[bins].edges.length - 1) * (series ? 2 : 1));
					const truth = await all(`
						SELECT e.lo, d.s, (SELECT avg(CASE WHEN v < e.lo THEN 1 WHEN v < e.hi THEN 0.5 ELSE 0 END)
							FROM t${at} WHERE ${series ? 's = d.s' : 'true'}) AS share
						FROM edges${at} e CROSS JOIN (SELECT unnest([0, 1]) AS s) d`);
					for (const found of looked) {
						const row = resultRowOf(rows, found, tip.columns)!;
						const { share } = truth.find(
							(t) =>
								// The copy's edge, which a kde()'s has as an f32.
								Math.abs(Number(t.lo) - Number(found.x1)) <= (exact ? 16 : 0.5) &&
								t.s === (found.fill ?? 0)
						)!;
						expect(shareBelow(rows, row, tip.columns)).toBeCloseTo(Number(share), 5);
					}
				});
			}
		}
	}
});
