/**
 * Integration test: kde() on a binned line, against DuckDB. withDenseCategories
 * puts dense() ahead of the JS transforms, so the result reaching kde() is the
 * padded grid, every bin of every series; its layout is worked out from the
 * result as the lifecycle does (rowLayoutOf over the compiler's alignment).
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import duckdb from 'duckdb';
import { column, count, sql, type ExprNode } from '@uwdata/mosaic-sql';
import { withDenseCategories, TransformCompiler } from './index';
import { kde, silverman, type KdeOptions } from './kde';
import { kdeSpillSelect } from '$lib/components/marks/lifecycle/kde-spill';
import {
	buildQueryParts,
	assembleQuery,
	castReal,
	pathGapChannels
} from '$lib/query-engine/query-builder';
import { rowLayoutOf } from '$lib/components/marks/lifecycle/row-layout';
import { ColumnDataAccessor } from '$lib/data/DataAccessor';
import type { BinPadding, MarkConfig } from '$lib/types';

let db: duckdb.Database;
const all = (q: string) =>
	new Promise<Record<string, unknown>[]>((res, rej) =>
		db.all(q, (e: Error | null, rows: Record<string, unknown>[]) => (e ? rej(e) : res(rows)))
	);

// Two series of values over 0..60, in 60 bins of 1: series 0 piles up at 20,
// series 1 at 40, and neither has a value in most bins.
const BINS = 60;
beforeAll(async () => {
	db = new duckdb.Database(':memory:');
	await all(`
		CREATE TABLE v AS
		SELECT CASE WHEN c = 0 THEN 20 ELSE 40 END + ((i % 5) - 2) * 0.5 AS v, c::INT AS c
		FROM range(2) cs(c), range(200) r(i);
		CREATE TABLE c_dim AS SELECT DISTINCT c AS value, NULL::VARCHAR AS label, c::INT AS id FROM v;
		CREATE TABLE edge AS SELECT 0 AS v, 0 AS c;
		-- Two spread series for the bin-width checks: sums of three fractional
		-- sequences, bell-shaped about 30 and 24.
		CREATE TABLE spread AS
		SELECT CASE WHEN c = 0 THEN 30 ELSE 24 END
			+ 8 * (((i * 0.6180339887) % 1) + ((i * 0.4142135623) % 1) + ((i * 0.7320508075) % 1) - 1.5) AS v,
			c::INT AS c
		FROM range(2) cs(c), range(CASE WHEN c = 0 THEN 3000 ELSE 1000 END) r(i)
	`);
});
afterAll(() => new Promise<void>((res) => db.close(() => res())));

/** Bins of `width` over [0, 60): the bin expression and its padding. */
function binsOf(width: number) {
	return {
		bin: sql`CAST(floor("v" / ${width}) * ${width} AS REAL)`,
		padding: {
			x: { kind: 'number', source: '"v"', min: 0, alpha: width, count: 60 / width, offset: 0 }
		} as Record<string, BinPadding>
	};
}

async function run(
	bandwidth?: number,
	options: Omit<KdeOptions, 'bandwidth'> = {},
	{ width = 1, table = 'v' }: { width?: number; table?: string } = {}
) {
	const bins = binsOf(width);
	const select: Record<string, ExprNode> = {
		x: bins.bin,
		y: castReal(count()),
		stroke: castReal(column('c'))
	};
	const transforms = withDenseCategories([kde({ bandwidth, ...options })]);
	const parts = buildQueryParts(select, { seriesChannel: 'stroke', dimensionChannel: 'x' }, true);
	parts.bins = bins.padding;
	const config = {
		markType: 'line',
		table,
		x: 'x',
		y: 'y',
		identity: { stroke: { dim: 'c_dim', size: 2, positional: false } },
		gaps: pathGapChannels(select),
		absentSeriesGap: true,
		series: 'stroke',
		path: true,
		valueAxis: 'y'
	} as MarkConfig;
	const compiler = new TransformCompiler(transforms, config);
	const text = String(assembleQuery({ table, parts, transformCompiler: compiler, filter: [] }));
	const rows = await all(text);
	const n = rows.length;
	const col = (name: string) => Float32Array.from(rows, (r) => Number(r[name]));
	const columns = { x: col('x'), y: col('y'), stroke: col('stroke') };
	const data = new ColumnDataAccessor(columns, n);
	// As ResultGrid asks it: with the query's group keys and bins.
	const aligned = compiler.alignment(Object.keys(select), {
		groupKeys: parts.groupKeys,
		bins: parts.bins,
		binWindow: null
	});
	const layout = rowLayoutOf(
		aligned,
		n,
		(name) => data.getColumn(name) as ArrayLike<number> | null
	);
	const out = compiler.applyToData(data, config, {}, { rowLayout: layout });
	return { transforms, layout, raw: columns, smoothed: out.getColumn('y') as Float32Array };
}

describe('kde() on a padded line, against DuckDB', () => {
	it('dense() runs ahead of it, and the result is a whole grid', async () => {
		const { transforms, layout } = await run(2);
		expect(transforms.map((t) => t.type)).toEqual(['dense', 'kde']);
		// The two series and the absent one (-1), every bin.
		expect(layout).toEqual({ kind: 'grid', facets: 1, bins: BINS, series: 3 });
	});

	it('smooths each series along its bins: its total kept, its peak where it was', async () => {
		const { layout, raw, smoothed } = await run(2, { stat: 'count' });
		if (layout.kind !== 'grid') throw new Error('not a grid');
		const S = layout.series;
		for (const id of [0, 1]) {
			const s = [...Array(S).keys()].find((k) => raw.stroke[k] === id)!;
			let before = 0;
			let after = 0;
			let peak = 0;
			for (let b = 0; b < BINS; b++) {
				const v = raw.y[b * S + s];
				before += Number.isNaN(v) ? 0 : v;
				after += smoothed[b * S + s];
				if (smoothed[b * S + s] > smoothed[peak * S + s]) peak = b;
				expect(Number.isFinite(smoothed[b * S + s])).toBe(true);
			}
			expect(before).toBe(200);
			expect(after).toBeCloseTo(200, 2);
			// The pile is 80 rows in each of two bins (19 and 20, or 39 and 40).
			expect(id === 0 ? [19, 20] : [39, 40]).toContain(peak);
		}
	});

	it('leaves the absent series a gap', async () => {
		const { layout, raw, smoothed } = await run(2);
		if (layout.kind !== 'grid') throw new Error('not a grid');
		const S = layout.series;
		const s = [...Array(S).keys()].find((k) => raw.stroke[k] === -1)!;
		for (let b = 0; b < BINS; b++) expect(Number.isNaN(smoothed[b * S + s])).toBe(true);
	});

	it('without a bandwidth, each series takes Silverman’s from its own counts', async () => {
		const { layout, raw, smoothed } = await run();
		if (layout.kind !== 'grid') throw new Error('not a grid');
		const S = layout.series;
		const s = [...Array(S).keys()].find((k) => raw.stroke[k] === 0)!;
		const lane = new Float64Array(BINS);
		for (let b = 0; b < BINS; b++) lane[b] = Number.isNaN(raw.y[b * S + s]) ? 0 : raw.y[b * S + s];
		const h = silverman(lane, BINS, 0, 1);
		const explicit = await run(h);
		for (let b = 0; b < BINS; b++) {
			expect(smoothed[b * S + s]).toBeCloseTo(explicit.smoothed[b * S + s], 4);
		}
	});

	it('density and rate are the same curves at 60 and 120 bins', async () => {
		for (const stat of ['density', 'rate'] as const) {
			const coarse = await run(2.5, { stat, common: true }, { width: 1, table: 'spread' });
			const fine = await run(2.5, { stat, common: true }, { width: 0.5, table: 'spread' });
			if (coarse.layout.kind !== 'grid' || fine.layout.kind !== 'grid')
				throw new Error('not a grid');
			const S = coarse.layout.series;
			for (const id of [0, 1]) {
				const s = [...Array(S).keys()].find((k) => coarse.raw.stroke[k] === id)!;
				const t = [...Array(S).keys()].find((k) => fine.raw.stroke[k] === id)!;
				const a = Array.from({ length: 60 }, (_, b) => coarse.smoothed[b * S + s]);
				const b = Array.from({ length: 120 }, (_, k) => fine.smoothed[k * S + t]);
				const peak = Math.max(...a);
				for (let k = 0; k < 60; k++) {
					expect(Math.abs(a[k] - (b[2 * k] + b[2 * k + 1]) / 2) / peak).toBeLessThan(0.02);
				}
				if (stat === 'density') {
					// Common: the two series add up to area 1, in a 3 : 1 share.
					const area = a.reduce((x, v) => x + v, 0);
					expect(area).toBeCloseTo(id === 0 ? 0.75 : 0.25, 2);
				}
			}
		}
	});
});

/**
 * A binned line as LineMark draws one, at its bins' centres (path-dim.ts),
 * with linear binning's spill sums in its select (kde-spill.ts), or without.
 */
async function runCentred(width: number, kdeOptions: KdeOptions, linear: boolean) {
	const padding: Record<string, BinPadding> = {
		x: { kind: 'number', source: '"v"', min: 0, alpha: width, count: 60 / width, offset: 0.5 }
	};
	const select: Record<string, ExprNode> = {
		x: sql`CAST((floor(CAST("v" AS DOUBLE) / ${width}) + 0.5) * ${width} AS REAL)`,
		y: castReal(count()),
		stroke: castReal(column('c')),
		...(linear ? kdeSpillSelect({ axis: 'x', channels: ['y'], weight: sql`1` }, padding) : {})
	};
	const transforms = withDenseCategories([
		kde({ ...kdeOptions, binning: linear ? 'linear' : 'simple' })
	]);
	const parts = buildQueryParts(select, { seriesChannel: 'stroke', dimensionChannel: 'x' }, true);
	parts.bins = padding;
	const config = {
		markType: 'line',
		table: 'spread',
		x: 'x',
		y: 'y',
		identity: { stroke: { dim: 'c_dim', size: 2, positional: false } },
		gaps: pathGapChannels(select),
		absentSeriesGap: true,
		series: 'stroke',
		path: true,
		valueAxis: 'y',
		...(linear && { binSpill: ['y'] })
	} as MarkConfig;
	const compiler = new TransformCompiler(transforms, config);
	const text = String(
		assembleQuery({ table: 'spread', parts, transformCompiler: compiler, filter: [] })
	);
	const rows = await all(text);
	const n = rows.length;
	const names = Object.keys(rows[0] ?? {});
	const columns = Object.fromEntries(
		names.map((name) => [name, Float32Array.from(rows, (r) => Number(r[name]))])
	);
	const data = new ColumnDataAccessor(columns, n);
	const aligned = compiler.alignment(Object.keys(select), {
		groupKeys: parts.groupKeys,
		bins: parts.bins,
		binWindow: null
	});
	const layout = rowLayoutOf(
		aligned,
		n,
		(name) => data.getColumn(name) as ArrayLike<number> | null
	);
	if (layout.kind !== 'grid') throw new Error('not a grid');
	const out = compiler.applyToData(data, config, {}, { rowLayout: layout });
	const S = layout.series;
	/** Series `id`'s curve, bin by bin. */
	const lane = (id: number) => {
		const s = [...Array(S).keys()].find((k) => columns.stroke[k] === id)!;
		const y = out.getColumn('y') as Float32Array;
		return Array.from({ length: layout.bins }, (_, b) => y[b * S + s]);
	};
	return { text, lane };
}

describe('linear binning, against DuckDB', () => {
	it('the shares are those of each row, worked out from the rows themselves', async () => {
		const width = 1;
		// A bandwidth far under a bin: the kernel is the identity, so the curve is the weights.
		const { text, lane } = await runCentred(width, { stat: 'count', bandwidth: 1e-9 }, true);
		expect(text).toContain('__dplot_kde_left');
		const raw = await all('SELECT v, c FROM spread');
		for (const id of [0, 1]) {
			const want = new Float64Array(60);
			for (const r of raw) {
				if (Number(r.c) !== id) continue;
				const u = Number(r.v) / width;
				const i = Math.floor(u);
				const p = u - i;
				// The point at the centre: a share to the neighbour on p's side, kept at an end (reflect).
				const j = p >= 0.5 ? i + 1 : i - 1;
				const share = Math.abs(p - 0.5);
				want[i] += 1 - share;
				want[j >= 0 && j < 60 ? j : i] += share;
			}
			const got = lane(id);
			for (let b = 0; b < 60; b++) expect(got[b]).toBeCloseTo(want[b], 2);
		}
	});

	it('density at 60 and 120 bins agrees more closely than with simple binning', async () => {
		const gap = async (linear: boolean) => {
			const coarse = await runCentred(1, { bandwidth: 1.5 }, linear);
			const fine = await runCentred(0.5, { bandwidth: 1.5 }, linear);
			let worst = 0;
			for (const id of [0, 1]) {
				const a = coarse.lane(id);
				const b = fine.lane(id);
				const peak = Math.max(...a);
				for (let k = 0; k < 60; k++) {
					worst = Math.max(worst, Math.abs(a[k] - (b[2 * k] + b[2 * k + 1]) / 2) / peak);
				}
			}
			return worst;
		};
		const linear = await gap(true);
		const simple = await gap(false);
		expect(linear).toBeLessThan(simple);
	});
});
