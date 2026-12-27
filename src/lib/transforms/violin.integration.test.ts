/**
 * A violin's rows, against DuckDB: bins beside a band axis, padded to a grid of
 * a lane a (band, series), each row with its lane's code, and each lane
 * smoothed as a density of its own. The query as the lifecycle assembles it.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import duckdb from 'duckdb';
import { avg, column, count, sql, sum, type ExprNode } from '@uwdata/mosaic-sql';
import { ColumnDataAccessor } from '$lib/data/DataAccessor';
import { laneCode, laneCodeSQL, laneId } from '$lib/gpu/lane-code';
import {
	kdeSpillOf,
	kdeSpillSelect,
	kdeSquaresOf
} from '$lib/components/marks/lifecycle/kde-spill';
import { rowLayoutOf } from '$lib/components/marks/lifecycle/row-layout';
import {
	assembleQuery,
	buildQueryParts,
	castMeasure,
	castReal,
	pathGapChannels
} from '$lib/query-engine/query-builder';
import { bin } from '$lib/sql/bin';
import type { BinPadding, ChannelIdentity, MarkConfig } from '$lib/types';
import { TransformCompiler, withDenseCategories } from './index';
import { kde, KDE_SQUARES, type KdeOptions } from './kde';
import { LANE_COLUMN, withLaneCode } from './lane-code';
import { shareBelow } from '$lib/components/marks/lifecycle/distribution-tip';

const db = new duckdb.Database(':memory:');
const all = (text: string) =>
	new Promise<Record<string, unknown>[]>((resolve, reject) =>
		db.all(text, (e: Error | null, rows: Record<string, unknown>[]) =>
			e ? reject(e) : resolve(rows)
		)
	);

const BINS = 30;
const PADDING: BinPadding = {
	kind: 'number',
	source: '"v"',
	min: 0,
	alpha: 2,
	count: BINS,
	offset: 0.5
};
const dimOf = (dim: string, size: number, positional = false): ChannelIdentity =>
	({ dim, size, positional }) as ChannelIdentity;

beforeAll(async () => {
	// Three bands about 15, 30 and 45, two series; band 2 has no row of series 1.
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

interface Violin {
	/** Channels beside x (the band) and y (the bin): each a column and its dim. */
	keys?: Record<string, [column: string, dim: string, size: number]>;
	series?: string | null;
	/** The channel its group's ids are on: the fill's, or 'group' for a field of its own. */
	group?: string | null;
	spread?: ExprNode;
	where?: string;
	/** Off: the mark does not say it spreads over its band. */
	spreads?: boolean;
	kde?: KdeOptions;
	binWindow?: [number, number] | null;
}

async function violin(options: Violin = {}) {
	const { keys = {}, series = null, spread = count(), where, spreads = true } = options;
	const smoothing = kde({ bandwidth: 2, ...options.kde });
	const channels = { x: 'b', y: bin('v'), spread };
	const spill = kdeSpillOf(channels, [smoothing]);
	const squares = kdeSquaresOf(channels, [smoothing]) ?? {};
	const select: Record<string, ExprNode> = {
		x: castReal(column('b')),
		y: sql`CAST((floor("v" / 2) + 0.5) * 2 AS REAL)` as ExprNode,
		spread: castReal(spread),
		...(spill && kdeSpillSelect(spill, { y: PADDING })),
		...Object.fromEntries(Object.entries(squares).map(([ch, e]) => [ch, castMeasure(ch, e)])),
		...Object.fromEntries(Object.entries(keys).map(([ch, [col]]) => [ch, castReal(column(col))]))
	};
	const parts = buildQueryParts(select, { seriesChannel: series, dimensionChannel: 'y' }, true);
	parts.bins = { y: PADDING };
	const config = {
		markType: 'areax',
		table: 't',
		x: 'x',
		y: 'y',
		identity: {
			x: dimOf('b_dim', 3, true),
			...Object.fromEntries(Object.entries(keys).map(([ch, [, dim, n]]) => [ch, dimOf(dim, n)]))
		},
		gaps: pathGapChannels({ ...select, spread }),
		absentSeriesGap: true,
		series,
		path: true,
		// What a mark on a band x resolves to: the axis it bins, not its measure.
		valueAxis: 'y',
		binSpill: spill?.channels,
		...(options.group === 'group' && { group: 'group' }),
		...(spreads && { bandSpread: { band: 'x', group: options.group } })
	} as MarkConfig;
	const transforms = withLaneCode(withDenseCategories([smoothing]), spreads);
	const compiler = new TransformCompiler(transforms, config);
	const binWindow = options.binWindow ?? null;
	const text = String(
		assembleQuery({
			table: 't',
			parts,
			transformCompiler: compiler,
			filter: where ? [sql([where] as unknown as TemplateStringsArray)] : [],
			binWindow
		} as Parameters<typeof assembleQuery>[0])
	);
	const rows = await all(text);
	const names = Object.keys(rows[0] ?? {});
	const columns = Object.fromEntries(
		names.map((name) => [name, Float32Array.from(rows, (r) => Number(r[name]))])
	);
	const data = new ColumnDataAccessor(columns, rows.length);
	const facts = { groupKeys: parts.groupKeys, bins: parts.bins, binWindow };
	const aligned = compiler.alignment(Object.keys(select), facts);
	const layout = rowLayoutOf(
		aligned,
		rows.length,
		(name) => columns[name] ?? null,
		'__facet' in keys
	);
	const out = compiler.applyToData(data, config, {}, { rowLayout: layout });
	const smoothed = out.getColumn('spread') as Float32Array;
	/** A lane's values, bin after bin. */
	const lane = (values: Float32Array, band: number, id = -1, group = -1) => {
		const code = laneCode(band, id, group);
		return [...values].filter((_, i) => columns[LANE_COLUMN][i] === code);
	};
	return { text, rows, columns, layout, aligned, smoothed, lane, config, compiler, facts, select };
}

const S: Violin = { keys: { fill: ['s', 's_dim', 2] }, series: 'fill' };
const total = (values: number[]) => values.reduce((a, b) => a + b, 0);

describe('a violin’s grid', () => {
	it('is every bin of every band, the absent one too: a lane each', async () => {
		const { layout, columns } = await violin();
		expect(layout).toEqual({ kind: 'grid', facets: 1, bins: BINS, series: 4 });
		const lanes = [...columns[LANE_COLUMN].subarray(0, 4)];
		expect(lanes.map(laneId.band).sort()).toEqual([-1, 0, 1, 2]);
		// The same lanes in the same order in every bin.
		columns[LANE_COLUMN].forEach((code, i) => expect(code).toBe(lanes[i % 4]));
	});

	it('with a series, a lane each (band, series), no two alike', async () => {
		const { layout, columns } = await violin(S);
		expect(layout).toMatchObject({ kind: 'grid', bins: BINS, series: 4 * 3 });
		const lanes = [...columns[LANE_COLUMN].subarray(0, 12)];
		expect(new Set(lanes).size).toBe(12);
		// The series ids alone repeat from band to band.
		expect(new Set(columns.fill.subarray(0, 12)).size).toBe(3);
		lanes.forEach((code, i) => {
			expect([laneId.band(code), laneId.series(code)]).toEqual([columns.x[i], columns.fill[i]]);
		});
	});

	it('is not padded for a mark that does not say it spreads: a heatmap stays as it was', async () => {
		const { aligned, columns, layout } = await violin({ spreads: false });
		expect(aligned).toBeNull();
		expect(layout.kind).toBe('runs');
		expect(LANE_COLUMN in columns).toBe(false);
	});

	it('keeps its shape under a filter that empties a band: zeros there, to shrink to', async () => {
		const before = await violin(S);
		const after = await violin({ ...S, where: '"b" <> 1' });
		expect(after.layout).toEqual(before.layout);
		expect([...after.columns[LANE_COLUMN]]).toEqual([...before.columns[LANE_COLUMN]]);
		expect(total(after.lane(after.columns.spread, 1, 0))).toBe(0);
		// A pair with no data is a zero too; the lanes of no known id are gaps.
		expect(after.lane(after.smoothed, 2, 1).every((v) => v === 0)).toBe(true);
		expect(after.lane(after.smoothed, 0, -1).every(Number.isNaN)).toBe(true);
		expect(after.lane(after.smoothed, -1, 0).every(Number.isNaN)).toBe(true);
	});

	it('of a mean, has a gap where a band has no row', async () => {
		const { lane, columns } = await violin({ spread: avg('v') });
		const values = lane(columns.spread, 0);
		expect(values.some(Number.isNaN)).toBe(true);
		expect(values.some((v) => v === 0)).toBe(false);
	});

	it('holds the window’s bins only, still a grid', async () => {
		const { layout } = await violin({ ...S, binWindow: [20, 39] });
		if (layout.kind !== 'grid') throw new Error('not a grid');
		expect(layout.series).toBe(12);
		expect(layout.bins).toBeLessThan(BINS);
	});
});

describe('a violin’s groups', () => {
	it('by the fill’s field: in the lane twice, and no lane more', async () => {
		const { layout, columns, lane, smoothed } = await violin({ ...S, group: 'fill' });
		expect(layout).toMatchObject({ kind: 'grid', series: 4 * 3 });
		columns[LANE_COLUMN].forEach((code, i) => expect(laneId.group(code)).toBe(columns.fill[i]));
		const plain = await violin(S);
		expect(lane(smoothed, 1, 0, 0)).toEqual(plain.lane(plain.smoothed, 1, 0));
	});

	it('by a field of its own: a lane each (band, fill, group), each a density', async () => {
		const { layout, columns, lane, smoothed } = await violin({
			keys: { fill: ['s', 's_dim', 2], group: ['f', 'f_dim', 2] },
			series: 'group',
			group: 'group'
		});
		expect(layout).toMatchObject({ kind: 'grid', series: 4 * 3 * 3 });
		const lanes = [...columns[LANE_COLUMN].subarray(0, 36)];
		expect(new Set(lanes).size).toBe(36);
		lanes.forEach((code, i) =>
			expect([laneId.band(code), laneId.series(code), laneId.group(code)]).toEqual([
				columns.x[i],
				columns.fill[i],
				columns.group[i]
			])
		);
		for (const group of [0, 1]) {
			expect(total(lane(smoothed, 1, 0, group)) * 2).toBeCloseTo(1, 4);
		}
	});

	it('by a field of its own with no fill: no series in the lane', async () => {
		const { columns } = await violin({
			keys: { group: ['f', 'f_dim', 2] },
			series: 'group',
			group: 'group'
		});
		columns[LANE_COLUMN].forEach((code, i) => {
			expect(laneId.series(code)).toBe(-1);
			expect(laneId.group(code)).toBe(columns.group[i]);
		});
	});
});

describe('two channels on one field', () => {
	it('are one key: the colour of a violin by its own band adds no lane', async () => {
		const { layout, columns, rows } = await violin({
			keys: { fill: ['b', 'b_dim', 3] },
			series: 'fill'
		});
		expect(layout).toMatchObject({ series: 4 });
		expect(rows).toHaveLength(4 * BINS);
		// A padded row has the category's own id as its colour, not the absent one.
		expect([...columns.fill]).toEqual([...columns.x]);
	});

	it('and so are a fill and a by', async () => {
		const { layout, columns } = await violin({
			keys: { fill: ['s', 's_dim', 2], by: ['s', 's_dim', 2] },
			series: 'by'
		});
		expect(layout).toMatchObject({ series: 12 });
		expect([...columns.by]).toEqual([...columns.fill]);
	});

	it('but a facet stays a key: every facet has the same lanes', async () => {
		const { layout, columns } = await violin({
			keys: { __facet: ['s', 's_dim', 2], fill: ['s', 's_dim', 2] },
			series: 'fill'
		});
		expect(layout).toMatchObject({ facets: 3, series: 12 });
		const perFacet = 12 * BINS;
		const of = (facet: number) => [
			...columns[LANE_COLUMN].subarray(facet * perFacet, facet * perFacet + 12)
		];
		expect(of(1)).toEqual(of(0));
		expect(of(2)).toEqual(of(0));
	});
});

describe('kde() on a violin', () => {
	const WIDTH = 2;

	it('smooths each lane’s spread to area 1, about its own band’s values', async () => {
		const { smoothed, columns, lane } = await violin(S);
		for (const [band, series] of [
			[0, 0],
			[0, 1],
			[1, 0],
			[2, 0]
		]) {
			const density = lane(smoothed, band, series);
			expect(total(density) * WIDTH).toBeCloseTo(1, 4);
			const at = lane(columns.y, band, series);
			const mean = total(density.map((d, i) => d * at[i])) * WIDTH;
			expect(Math.abs(mean - (15 * (band + 1) + series))).toBeLessThan(0.5);
		}
	});

	it('leaves the bins and the bands alone', async () => {
		const { columns, compiler, config, layout } = await violin(S);
		const out = compiler.applyToData(
			new ColumnDataAccessor(columns, columns.x.length),
			config,
			{},
			{ rowLayout: layout }
		);
		for (const name of ['x', 'y', 'fill', LANE_COLUMN])
			expect(out.getColumn(name)).toBe(columns[name]);
	});

	it('common: one total for them all, each as large as its share of the rows', async () => {
		const { smoothed, lane } = await violin({ kde: { common: true } });
		// 200, 400 and 300 rows (band 2 has one series).
		const areas = [0, 1, 2].map((band) => total(lane(smoothed, band)) * WIDTH);
		[200 / 900, 400 / 900, 300 / 900].forEach((share, band) =>
			expect(areas[band]).toBeCloseTo(share, 4)
		);
	});

	it('bins linearly: its spill sums are of the spread', async () => {
		const linear = await violin();
		const simple = await violin({ kde: { binning: 'simple' } });
		expect(linear.config.binSpill).toEqual(['spread']);
		const a = linear.lane(linear.smoothed, 0);
		const b = simple.lane(simple.smoothed, 0);
		expect(a.some((v, i) => Math.abs(v - b[i]) > 1e-4)).toBe(true);
	});

	describe('of weights, its bandwidth left to Silverman’s rule', () => {
		const ruled = { bandwidth: undefined };
		const FACETED: Violin = { keys: { __facet: ['f', 'f_dim', 2], ...S.keys }, series: 'fill' };
		const same = (a: Float32Array, b: Float32Array) => {
			expect(a.length).toBe(b.length);
			const peak = Math.max(...b.filter(Number.isFinite));
			a.forEach((v, i) => {
				if (Number.isNaN(b[i])) expect(v).toBeNaN();
				else expect(Math.abs(v - b[i]) / peak).toBeLessThan(1e-4);
			});
		};

		it.each(['0.001', '200', '4000000000::BIGINT'])(
			'all of %s: the count’s curves, in every facet, band and series',
			async (weight) => {
				const count = await violin({ ...FACETED, kde: ruled });
				const spread = sum(sql([weight] as unknown as TemplateStringsArray));
				for (const binning of ['linear', 'simple'] as const) {
					const counted = await violin({ ...FACETED, kde: { ...ruled, binning } });
					same(
						(await violin({ ...FACETED, spread, kde: { ...ruled, binning } })).smoothed,
						counted.smoothed
					);
				}
				expect(count.text).not.toContain(KDE_SQUARES);
			}
		);

		it('a row with no weight counts for none', async () => {
			const spread = sum(sql`CASE WHEN "f" = 0 THEN 200 END`);
			const { smoothed, text } = await violin({ ...S, spread, kde: ruled });
			expect(text).toContain(KDE_SQUARES);
			same(smoothed, (await violin({ ...S, where: '"f" = 0', kde: ruled })).smoothed);
		});

		it('squares nothing where a bandwidth is given', async () => {
			expect((await violin({ spread: sum('v') })).text).not.toContain(KDE_SQUARES);
		});
	});
});

describe('the lane column', () => {
	it('is laneCode in SQL, for every id it holds and none it does not', async () => {
		const ids: [number | null, number, number][] = [
			[-1, -1, -1],
			[0, 0, 0],
			[1022, 510, 30],
			[1023, 0, 0],
			[0, 511, 0],
			[0, 0, 31],
			[null, 0, 0]
		];
		const values = ids.map((r) => `(${r.map((v) => v ?? 'NULL').join(', ')})`).join(', ');
		const rows = await all(
			`SELECT ${laneCodeSQL('b::REAL', 's::REAL', 'g::REAL')} AS code, ` +
				`typeof(${laneCodeSQL('b::REAL', 's::REAL', null)}) AS type FROM (VALUES ${values}) v(b, s, g)`
		);
		rows.forEach((row, i) => {
			const [b, s, g] = ids[i];
			expect(row.code, `${ids[i]}`).toBe(b === null ? NaN : laneCode(b, s, g));
			expect(row.type).toBe('FLOAT');
		});
	});

	it('is the same over a table that holds its padding (a preagg read)', async () => {
		const base = await violin(S);
		const padding = base.compiler.padRows(Object.keys(base.select), base.facts);
		expect(padding).not.toBeNull();
		await all(
			`CREATE OR REPLACE TABLE padded AS ` +
				`SELECT ${Object.entries(base.select)
					.map(([ch, e]) => `${e} AS "${ch}"`)
					.join(', ')} FROM t GROUP BY ALL UNION ALL BY NAME ${padding}`
		);
		const names = Object.keys(base.select);
		const read = base.compiler.applyToQuery(
			(await import('@uwdata/mosaic-sql')).Query.from('padded')
				.select({
					...Object.fromEntries(['x', 'y', 'fill'].map((ch) => [ch, column(ch)])),
					...Object.fromEntries(
						names
							.filter((n) => !['x', 'y', 'fill'].includes(n))
							.map((n) => [n, sql`CAST(sum(${column(n)}) AS REAL)`])
					)
				} as Record<string, ExprNode>)
				.groupby(['x', 'y', 'fill'].map((ch) => column(ch))) as never,
			{ ...base.facts, padded: true }
		);
		const rows = await all(`${read} ORDER BY y, x, fill`);
		expect(rows.map((r) => r[LANE_COLUMN])).toEqual([...base.columns[LANE_COLUMN]]);
		expect(rows.map((r) => Number(r.spread))).toEqual([...base.columns.spread]);
	});
});

describe('how much of a curve lies below a bin (distribution-tip.ts)', () => {
	it('is what the table has below its middle, half of the bin counted', async () => {
		const { columns, layout, smoothed } = await violin(S);
		const lower = columns.y.map((middle) => middle - 1);
		const result = new ColumnDataAccessor({ ...columns, y1: lower }, lower.length);
		const data = result.withOverlays({ spread: smoothed });
		const of = (row: number, how: typeof layout) =>
			shareBelow({ data, origins: {}, bins: { layout: how, windowed: false } }, row, {
				value: 'spread',
				bin: 'y',
				series: LANE_COLUMN,
				perWidth: false
			});
		let checked = 0;
		for (let row = 0; row < lower.length; row += 7) {
			const [b, s] = [columns.x[row], columns.fill[row]];
			if (b < 0 || s < 0 || (b === 2 && s === 1)) continue;
			const [{ share }] = await all(
				`SELECT avg(CASE WHEN floor(v / 2) * 2 < ${lower[row]} THEN 1
					WHEN floor(v / 2) * 2 = ${lower[row]} THEN 0.5 ELSE 0 END) AS share
				FROM t WHERE b = ${b} AND s = ${s}`
			);
			expect(of(row, layout)).toBeCloseTo(Number(share), 10);
			// Rows that are no grid give the same.
			expect(of(row, { kind: 'runs' })).toBeCloseTo(Number(share), 10);
			checked++;
		}
		expect(checked).toBeGreaterThan(20);
	});
});
