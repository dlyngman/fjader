/**
 * A histogram-violin's rows, against DuckDB: bins beside a band axis, padded to a
 * grid of a lane a (band, fill, group), divided by its `stat`, and followed
 * through the maps a rebin travels by.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import duckdb from 'duckdb';
import { column, count, sql, type ExprNode } from '@uwdata/mosaic-sql';
import { binLayout } from '$lib/components/marks/lifecycle/bin-layout';
import { buildBinCut, buildBinRemap, cutRows, type BinRemapSide } from '$lib/gpu/bin-remap';
import { laneCode, laneId } from '$lib/gpu/lane-code';
import { assembleQuery, buildQueryParts, castReal } from '$lib/query-engine/query-builder';
import type { BinPadding, ChannelIdentity, MarkConfig } from '$lib/types';
import { TransformCompiler, withBinStat, withDenseCategories, type BinStat } from './index';
import { LANE_COLUMN, withLaneCode } from './lane-code';

const db = new duckdb.Database(':memory:');
const all = (text: string) =>
	new Promise<Record<string, unknown>[]>((resolve, reject) =>
		db.all(text, (e: Error | null, rows: Record<string, unknown>[]) =>
			e ? reject(e) : resolve(rows)
		)
	);
const dimOf = (dim: string, size: number, positional = false): ChannelIdentity =>
	({ dim, size, positional }) as ChannelIdentity;

beforeAll(async () => {
	// Three bands, two fills, two groups; band 2 has no row of fill 1.
	await all(`
		CREATE TABLE t AS
		SELECT b::INT AS b, s::INT AS s, (i % 2)::INT AS f,
			15 * (b + 1) + 6 * (((i * 0.6180339887) % 1) + ((i * 0.4142135623) % 1) - 1) + s AS v
		FROM range(3) bs(b), range(2) ss(s), range(400) r(i)
		WHERE NOT (b = 2 AND s = 1) AND i < 100 * (b + 1);
		CREATE TABLE b_dim AS SELECT b AS value, NULL::VARCHAR AS label, b AS id FROM range(3) r(b);
		CREATE TABLE s_dim AS SELECT s AS value, NULL::VARCHAR AS label, s AS id FROM range(2) r(s);
		CREATE TABLE f_dim AS SELECT f AS value, NULL::VARCHAR AS label, f AS id FROM range(2) r(f)
	`);
});
afterAll(() => new Promise<void>((resolve) => db.close(() => resolve())));

interface Options {
	width?: number;
	stat?: BinStat;
	common?: boolean;
	facet?: boolean;
	where?: string;
}

/** Upright bars: bands on x, bins of `width` over [0, 60) on y, fill s, group f. */
async function bars({ width = 2, stat, common = false, facet = false, where }: Options = {}) {
	const edge = (k: number): ExprNode =>
		sql([`CAST((floor("v" / ${width}) + ${k}) * ${width} AS REAL)`] as never) as ExprNode;
	const bin = (offset: number): BinPadding =>
		({ kind: 'number', source: '"v"', min: 0, alpha: width, count: 60 / width, offset }) as never;
	const select: Record<string, ExprNode> = {
		x: castReal(column('b')),
		y1: edge(0),
		y2: edge(1),
		spread: castReal(count()),
		fill: castReal(column('s')),
		group: castReal(column('f')),
		...(facet && { __facet: castReal(column('s')) })
	};
	const parts = buildQueryParts(select, { seriesChannel: 'group', dimensionChannel: 'y1' }, true);
	parts.bins = { y1: bin(0), y2: bin(1) };
	const config = {
		markType: 'rectx',
		table: 't',
		x: 'x',
		y: 'y1',
		fill: 'fill',
		identity: {
			x: dimOf('b_dim', 3, true),
			fill: dimOf('s_dim', 2),
			group: dimOf('f_dim', 2),
			...(facet && { __facet: dimOf('s_dim', 2) })
		},
		series: 'group',
		group: 'group',
		valueAxis: 'y',
		bandSpread: { band: 'x', group: 'group' }
	} as unknown as MarkConfig;
	const compiler = new TransformCompiler(
		withLaneCode(withDenseCategories(withBinStat([], stat, common, 'x')), true),
		config
	);
	const text = String(
		assembleQuery({
			table: 't',
			parts,
			transformCompiler: compiler,
			filter: where ? [sql([where] as never)] : [],
			realOutputs: true
		} as Parameters<typeof assembleQuery>[0])
	);
	const rows = await all(text);
	const col = (name: string) => Float32Array.from(rows, (r) => Number(r[name]));
	const columns = Object.fromEntries(Object.keys(rows[0]).map((n) => [n, col(n)]));
	const layout = binLayout(columns.y1, rows.length)!;
	const aligned = compiler.alignment(Object.keys(select), {
		groupKeys: parts.groupKeys,
		bins: parts.bins,
		binWindow: null
	})!;
	const side: BinRemapSide = {
		lower: columns.y1,
		upper: columns.y2,
		layout,
		ids: aligned.slice(1).map((ch) => columns[ch])
	};
	/** The total of `spread` over the rows of a lane, and optionally a facet. */
	const total = (code: number, at?: number) =>
		columns.spread.reduce(
			(sum, v, i) =>
				columns[LANE_COLUMN][i] === code && (at === undefined || columns.__facet[i] === at)
					? sum + v
					: sum,
			0
		);
	return { columns, side, layout, total, text };
}

describe('a histogram-violin’s grid', () => {
	it('is every bin of every (band, fill, group), each row with its lane', async () => {
		const { layout, columns } = await bars();
		expect(layout).toEqual({ facets: 1, bins: 30, series: 4 * 3 * 3 });
		columns[LANE_COLUMN].forEach((code, i) =>
			expect([laneId.band(code), laneId.series(code), laneId.group(code)]).toEqual([
				columns.x[i],
				columns.fill[i],
				columns.group[i]
			])
		);
	});
});

describe('its lanes through a rebin', () => {
	it('a merge into nested bins maps each lane to itself', async () => {
		const fine = await bars({ width: 2 });
		const coarse = await bars({ width: 4 });
		expect(buildBinRemap(fine.side, coarse.side)).not.toBeNull();
		// The map is by bin: a row's counterpart is at its own place in the run.
		const S = fine.layout.series;
		const run = (c: typeof fine) => [...c.columns[LANE_COLUMN].subarray(0, S)];
		expect(run(coarse)).toEqual(run(fine));
		expect(new Set(run(fine)).size).toBe(S);
	});

	it('a merge that does not nest cuts the bars, each piece with its bar’s lane', async () => {
		const held = await bars({ width: 2 });
		const next = await bars({ width: 5 });
		const cut = buildBinCut(held.side, next.side)!;
		expect(cut).not.toBeNull();
		const words = cutRows(held.columns[LANE_COLUMN], cut)!;
		const lanes = new Float32Array(words.buffer);
		const S = held.layout.series;
		expect(lanes.length).toBe(cut.side.lower.length);
		expect(lanes.length).toBeGreaterThan(held.columns[LANE_COLUMN].length);
		// Whole codes still, no blend of two, in the order of the rows' own keys.
		lanes.forEach((code, i) => expect(code).toBe(held.columns[LANE_COLUMN][i % S]));
		expect(buildBinRemap(cut.side, next.side)).not.toBeNull();
	});

	it('a filter that empties a band keeps every row in its place', async () => {
		const before = await bars();
		const after = await bars({ where: '"b" <> 1' });
		expect([...after.columns[LANE_COLUMN]]).toEqual([...before.columns[LANE_COLUMN]]);
		expect(after.total(laneCode(1, 0, 0))).toBe(0);
	});
});

describe('its stat', () => {
	const LANES = [laneCode(0, 0, 0), laneCode(0, 1, 1), laneCode(1, 1, 0), laneCode(2, 0, 1)];

	it('density: area 1 a shape, at any bin width; an empty one is 0', async () => {
		for (const width of [2, 5]) {
			const { total } = await bars({ stat: 'density', width });
			for (const lane of LANES) expect(total(lane) * width).toBeCloseTo(1, 5);
			expect(total(laneCode(2, 1, 0))).toBe(0);
		}
	});

	it('density, common: one total for them all', async () => {
		const { columns } = await bars({ stat: 'density', common: true });
		expect(columns.spread.reduce((a, b) => a + b, 0) * 2).toBeCloseTo(1, 5);
	});

	it('density in facets: area 1 a shape in each', async () => {
		const { total } = await bars({ stat: 'density', facet: true });
		expect(total(laneCode(1, 0, 0), 0) * 2).toBeCloseTo(1, 5);
		expect(total(laneCode(1, 1, 0), 1) * 2).toBeCloseTo(1, 5);
	});

	it('rate: the counts per unit, and the bins and lanes as they were', async () => {
		const counts = await bars();
		const rate = await bars({ stat: 'rate' });
		rate.columns.spread.forEach((v, i) => expect(v).toBeCloseTo(counts.columns.spread[i] / 2, 5));
		for (const name of ['x', 'y1', 'y2', LANE_COLUMN])
			expect([...rate.columns[name]]).toEqual([...counts.columns[name]]);
	});
});
