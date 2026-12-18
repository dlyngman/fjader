/**
 * A mark's own read returns every measure as a REAL with no NULL, whatever
 * transforms ran: the column is then the Float32Array the GPU takes, with no
 * conversion in JS. A stack, a normalize and a binStat compute in DOUBLE, and
 * are cast once, at the end of the query, after every transform has run: the
 * values are the DOUBLE ones rounded to f32, as a conversion in JS gave.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import duckdb from 'duckdb';
import { column, count, sum } from '@uwdata/mosaic-sql';
import {
	assembleMarkSQL,
	assembleQuery,
	buildQueryParts,
	castNumeric
} from '$lib/components/marks/lifecycle/query-builder';
import { TransformCompiler } from './TransformCompiler';
import {
	binStat,
	dense,
	normalize,
	stackX,
	stackY,
	withDenseCategories,
	withFitExtent,
	withRanking
} from './index';
import { bin } from '$lib/sql/bin';
import type { MarkConfig, Transform } from '$lib/types';

let db: duckdb.Database;
const all = (q: string) =>
	new Promise<Record<string, unknown>[]>((res, rej) =>
		db.all(q, (e: Error | null, r: Record<string, unknown>[]) => (e ? rej(e) : res(r)))
	);

beforeAll(async () => {
	db = new duckdb.Database(':memory:');
	// 700 bands of three series, values that do not divide evenly.
	await all(
		`CREATE TABLE t AS SELECT (i // 3) AS band, 's' || (i % 3) AS ser, (random() * 1000)::DOUBLE AS v,
			(i % 200)::DOUBLE AS w FROM range(2100) r(i)`
	);
});
afterAll(() => new Promise<void>((res) => db.close(() => res())));

const schema = new Map([
	['band', { sqlType: 'BIGINT', jsType: 'number' }],
	['v', { sqlType: 'DOUBLE', jsType: 'number' }],
	['w', { sqlType: 'DOUBLE', jsType: 'number' }],
	['ser', { sqlType: 'VARCHAR', jsType: 'string' }]
]) as never;

const BARS = { x: column('band'), y2: sum('v'), fill: column('ser') };
const BAR_CONFIG = { markType: 'bary', x: 'x', y: 'y2', fill: 'fill' } as unknown as MarkConfig;
const ORDER = { seriesChannel: 'fill', dimensionChannel: 'x' };

const stats = { w: { min: 0, max: 199 } } as never;
const lower = bin('w', { steps: 10 });
const upper = lower.withOffset(1);
const HIST = {
	x1: lower.resolve(stats, 'linear'),
	x2: upper.resolve(stats, 'linear'),
	y: count()
};
const HIST_BINS = { x1: lower.padding(stats, 'linear')!, x2: upper.padding(stats, 'linear')! };
const HIST_CONFIG = { markType: 'recty', x: 'x1', y: 'y' } as unknown as MarkConfig;

interface Scenario {
	name: string;
	select: Record<string, unknown>;
	transforms: Transform[];
	config: MarkConfig;
	order?: typeof ORDER | { seriesChannel: string; dimensionChannel: string } | null;
	bins?: typeof HIST_BINS;
	/** The measures the transforms compute. */
	measures: string[];
}

const scenarios: Scenario[] = [
	{
		name: 'stackY',
		select: BARS,
		transforms: [stackY()],
		config: BAR_CONFIG,
		order: ORDER,
		measures: ['y0', 'y1']
	},
	{
		name: 'stackY, expand',
		select: BARS,
		transforms: [stackY({ offset: 'expand' })],
		config: BAR_CONFIG,
		order: ORDER,
		measures: ['y0', 'y1']
	},
	{
		name: 'stackY, center',
		select: BARS,
		transforms: [stackY({ offset: 'center' })],
		config: BAR_CONFIG,
		order: ORDER,
		measures: ['y0', 'y1']
	},
	{
		name: 'stackX',
		select: { x2: sum('v'), y: column('band'), fill: column('ser') },
		transforms: [stackX()],
		config: { markType: 'barx', x: 'x2', y: 'y', fill: 'fill' } as unknown as MarkConfig,
		order: { seriesChannel: 'fill', dimensionChannel: 'y' },
		measures: ['x0', 'x1']
	},
	{
		name: 'normalize',
		select: BARS,
		transforms: [normalize()],
		config: BAR_CONFIG,
		order: ORDER,
		measures: ['y2']
	},
	{
		name: 'normalize, then stackY',
		select: BARS,
		transforms: [normalize(), stackY()],
		config: BAR_CONFIG,
		order: ORDER,
		measures: ['y2', 'y0', 'y1']
	},
	{
		name: 'a density histogram, stacked',
		select: HIST,
		transforms: [dense(), binStat('density', { axis: 'y' }), stackY()],
		config: HIST_CONFIG,
		bins: HIST_BINS,
		measures: ['y', 'y0', 'y1']
	},
	{
		name: 'a stack as the lifecycle wraps it (dense, rank, fit extent)',
		select: BARS,
		transforms: withFitExtent(
			withRanking(withDenseCategories([stackY()], true), () => null),
			() => null
		),
		config: BAR_CONFIG,
		order: ORDER,
		measures: ['y0', 'y1']
	}
];

const partsOf = (s: Scenario) => ({
	...buildQueryParts(s.select, s.order ?? null, true),
	...(s.bins ? { bins: s.bins } : {})
});

/** The mark's own read without its last projection: its measures as the transforms left them. */
function wideSqlOf(s: Scenario): string {
	const parts = partsOf(s);
	const selectDef = Object.fromEntries(
		Object.entries(parts.selectDef).map(([ch, expr]) => [ch, castNumeric(expr, schema)])
	);
	return assembleQuery({
		table: 't',
		parts: { ...parts, selectDef } as never,
		transformCompiler: new TransformCompiler(s.transforms, s.config)
	}).toString();
}

function sqlOf(s: Scenario, cast: boolean): string {
	const compiler = new TransformCompiler(s.transforms, s.config);
	const parts = partsOf(s);
	return assembleMarkSQL({
		table: 't',
		parts: parts as never,
		schema,
		transformCompiler: compiler,
		filter: [],
		binWindow: null,
		cast
	})!;
}

const typesOf = async (query: string) =>
	Object.fromEntries((await all('DESCRIBE ' + query)).map((r) => [r.column_name, r.column_type]));

describe('a mark’s own read returns its measures as REAL', () => {
	it.each(scenarios)('$name', async (s) => {
		const types = await typesOf(sqlOf(s, true));
		for (const measure of s.measures) expect(types[measure], measure).toBe('FLOAT');
	});

	it.each(scenarios)('$name: the values are the DOUBLE ones, rounded once', async (s) => {
		const real = await all(sqlOf(s, true));
		const wide = await all(wideSqlOf(s));
		expect(real).toHaveLength(wide.length);
		for (const measure of s.measures) {
			for (let i = 0; i < real.length; i++) {
				expect(real[i][measure]).toBe(Math.fround(Number(wide[i][measure])));
			}
		}
	});

	it('a read something else takes (a tooltip, a fit) keeps the values as they are', async () => {
		const types = await typesOf(sqlOf(scenarios[0], false));
		expect(types.y0).toBe('DOUBLE');
		expect(types.y1).toBe('DOUBLE');
	});

	it('what is not a measure stays as it is: a rank, a fit’s extent, a key', async () => {
		const before = await typesOf(sqlOf(scenarios.at(-1)!, false));
		const after = await typesOf(sqlOf(scenarios.at(-1)!, true));
		for (const name of Object.keys(after)) {
			if (['y0', 'y1', 'y2', 'x'].includes(name)) continue;
			expect(after[name], name).toBe(before[name]);
		}
	});

	it('a normalized stack still tops out at exactly 100 in every band', async () => {
		const rows = await all(`SELECT max(y1) AS top FROM (${sqlOf(scenarios[5], true)}) GROUP BY x`);
		expect(rows.length).toBeGreaterThan(600);
		const off = rows.filter((r) => r.top !== 100);
		// The shares are divided and summed in DOUBLE, and cast once: 100 to the
		// bit. Rounded to f32 before the sum (a cast between the transforms, or
		// the REAL arithmetic normalize once did), one band in a hundred missed.
		expect(off).toEqual([]);
	});
});

describe('a BOOLEAN column on a channel the GPU reads as a number', () => {
	const flags = new Map([
		['flag', { sqlType: 'BOOLEAN', jsType: 'boolean' }],
		['v', { sqlType: 'DOUBLE', jsType: 'number' }]
	]) as never;
	const read = (select: Record<string, unknown>) =>
		assembleMarkSQL({
			table: 'f',
			parts: buildQueryParts(select, null, false) as never,
			schema: flags,
			transformCompiler: new TransformCompiler([]),
			filter: [],
			binWindow: null,
			cast: true
		})!;

	beforeAll(async () => {
		await all(
			'CREATE TABLE f AS SELECT * FROM (VALUES (true, 1.0), (false, 2.0), (NULL, 3.0)) t(flag, v)'
		);
	});

	it('is cast to REAL in the query: 1, 0, and NaN for a NULL', async () => {
		const query = read({ x: column('v'), y: column('flag'), r: column('flag') });
		const types = await typesOf(query);
		expect(types.y).toBe('FLOAT');
		expect(types.r).toBe('FLOAT');
		const rows = await all(query + ' ORDER BY x');
		expect(rows.map((row) => row.y)).toEqual([1, 0, NaN]);
	});

	it('stays true and false on any other channel: a label, a tip', async () => {
		const types = await typesOf(read({ x: column('v'), y: column('v'), label: column('flag') }));
		expect(types.label).toBe('BOOLEAN');
	});
});
