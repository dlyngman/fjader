import { describe, expect, it } from 'vitest';
import { avg, count, max, sum } from '@uwdata/mosaic-sql';
import { tableFromArrays } from '@uwdata/flechette';
import { ArrowDataAccessor } from '$lib/data/DataAccessor';
import { laneCode } from '$lib/gpu/lane-code';
import { bin, binEdgeAlias } from '$lib/sql/bin';
import { exactAlias } from '$lib/sql/double-column';
import { binStat, kde, normalize, stackY } from '$lib/transforms';
import { LANE_COLUMN } from '$lib/transforms/lane-code';
import type { RowLayout } from '../lifecycle/row-layout';
import { resolveTip } from './channel-field-map';
import {
	curveTip,
	curveTipNames,
	resultRowOf,
	shareBelow,
	violinTip,
	violinTipNames,
	withViolinShare
} from './distribution-tip';

const LANES = { value: 'spread', bin: 'y', series: LANE_COLUMN, perWidth: false } as const;

const density = () => kde({ bandwidth: 1 });

/** Two facets of four bins of two lanes, bin first: a padded grid's rows, or the same as none. */
function rows(o: {
	totals: number[];
	edges?: number[];
	extra?: Record<string, unknown>;
	windowed?: boolean;
	grid?: boolean;
}) {
	const { totals, edges = [0, 10, 20, 30, 40] } = o;
	const at = totals.map((_, i) => ({ f: Math.floor(i / 8), b: Math.floor(i / 2) % 4, s: i % 2 }));
	const data = new ArrowDataAccessor(
		tableFromArrays({
			y1: Float32Array.from(at, ({ b }) => edges[b]),
			y2: Float32Array.from(at, ({ b }) => edges[b + 1]),
			spread: Float32Array.from(totals),
			__facet: Float32Array.from(at, ({ f }) => f),
			[LANE_COLUMN]: Float32Array.from(at, ({ s }) => laneCode(s)),
			...o.extra
		} as never) as never
	);
	const layout: RowLayout =
		o.grid === false ? { kind: 'runs' } : { kind: 'grid', facets: 2, bins: 4, series: 2 };
	return { data, origins: {}, bins: { layout, windowed: o.windowed ?? false } };
}
// Lane 0 of facet 0: 1, 2, 3, 4. The others are far larger, to be seen if they get in.
const TOTALS = [1, 500, 2, 600, 3, 700, 4, 800, 900, 1, 900, 1, 900, 1, 900, 1];

describe('how much of a violin’s curve lies below a bin', () => {
	for (const grid of [true, false]) {
		it(`is of its own lane and facet, ${grid ? 'a grid' : 'whose rows are none'}`, () => {
			const of = rows({ totals: TOTALS, grid });
			const shares = [0, 2, 4, 6].map((row) => shareBelow(of, row, LANES));
			expect(shares).toEqual([0.05, 0.2, 0.45, 0.8]);
			expect(shareBelow(of, 13, LANES)).toBe(0.625);
		});
	}

	it('is of the totals under a kde(), not of the curve over them', () => {
		const of = rows({ totals: TOTALS });
		const data = of.data.withOverlays({ spread: new Float32Array(16).fill(0.25) });
		expect(shareBelow({ ...of, data }, 4, LANES)).toBe(0.45);
	});

	it('takes a total in full where the result has it', () => {
		const extra = { [exactAlias('spread')]: Float64Array.from(TOTALS, (v) => v * 1e12) };
		const of = rows({ totals: TOTALS.map(() => 7), extra });
		expect(shareBelow(of, 4, LANES)).toBeCloseTo(0.45, 12);
	});

	it('undoes a stat’s division by bins of any width, by their exact edges', () => {
		const edges = [0, 31, 59, 90, 120];
		const perUnit = TOTALS.map(
			(v, i) => v / (edges[((i >> 1) % 4) + 1] - edges[(i >> 1) % 4]) / 5110
		);
		const exact = (k: number) => Float64Array.from(TOTALS, (_, i) => edges[((i >> 1) % 4) + k]);
		const extra = {
			[binEdgeAlias('y1')]: exact(0),
			[binEdgeAlias('y2')]: exact(1),
			// What the f32 beside them would give: nothing.
			y1: Float32Array.from(TOTALS, (_, i) => (i >> 1) % 4),
			y2: Float32Array.from(TOTALS, (_, i) => (i >> 1) % 4)
		};
		const of = rows({ totals: perUnit, extra });
		expect(shareBelow(of, 4, { ...LANES, perWidth: true })).toBeCloseTo(0.45, 5);
	});

	it('is 0 and 1 in the empty tails, and passes over gaps', () => {
		const lane = (...v: number[]) =>
			rows({ totals: [...v.flatMap((x) => [x, 0]), ...Array(8).fill(0)] });
		expect(shareBelow(lane(0, 5, 5, 0), 0, LANES)).toBe(0);
		expect(shareBelow(lane(0, 5, 5, 0), 6, LANES)).toBe(1);
		expect(shareBelow(lane(5, NaN, 5, 0), 4, LANES)).toBe(0.75);
	});

	it('is not known in a window’s bins, below zero, or of nothing', () => {
		expect(shareBelow(rows({ totals: TOTALS, windowed: true }), 4, LANES)).toBeNull();
		expect(shareBelow(rows({ totals: TOTALS.map((v) => -v) }), 4, LANES)).toBeNull();
		expect(shareBelow(rows({ totals: TOTALS.map(() => 0) }), 4, LANES)).toBeNull();
	});
});

describe('what a violin’s tooltip says', () => {
	it('is a percentile of a count, a share of a sum, and neither where bins do not add up', () => {
		const said = (spread: unknown, transforms: never[] = []) => {
			const { spread: name, share, hidesSpread } = violinTip(spread, transforms);
			return [name, share, hidesSpread];
		};
		expect(said(count())).toEqual(['count', 'percentile', false]);
		expect(said(count(), [density()] as never)).toEqual(['density', 'percentile', true]);
		expect(said(count(), [binStat('rate')] as never)).toEqual(['rate', 'percentile', true]);
		expect(said(count(), [kde({ stat: 'count' })] as never)).toEqual([
			'count',
			'percentile',
			false
		]);
		expect(said(sum('w'))).toEqual(['sum(w)', 'share below', false]);
		expect(said(avg('w'))).toEqual(['avg(w)', null, false]);
		expect(said(max('w'))).toEqual(['max(w)', null, false]);
		expect(said(count('w').distinct())[1]).toBeNull();
		expect(said(count(), [normalize()] as never)[1]).toBeNull();
	});

	it('is the share in place of a density, unless that is asked for or the share is not known', () => {
		const tip = violinTip(count(), [density()]);
		const row = { x: 1, spread: 0.002 };
		expect(withViolinShare(row, 0.524, tip, null)).toEqual({ x: 1, percentile: '52%' });
		expect(withViolinShare(row, 0.524, tip, ['percentile'])).toEqual({ x: 1, percentile: '52%' });
		expect(withViolinShare(row, 0.524, tip, ['density'])).toEqual({ ...row, percentile: '52%' });
		expect(withViolinShare(row, null, tip, null)).toEqual(row);
		expect(withViolinShare(row, 0.5, violinTip(count(), []), null)).toEqual({
			...row,
			percentile: '50%'
		});
	});

	it('says 0% and 100% only of none and all', () => {
		const text = (share: number) =>
			withViolinShare({}, share, violinTip(count(), []), null).percentile;
		expect([0, 0.001, 0.01, 0.998, 1].map(text)).toEqual(['0%', '<1%', '1%', '>99%', '100%']);
	});
});

describe('a violin’s tip', () => {
	const select = { x: 'species', spread: count(), fill: 'sex' };
	const names = violinTipNames(violinTip(count(), [density()]));
	const tip = (...entries: unknown[]) => resolveTip(entries as never, select, names);

	it('asks for a percentile and a density without a column fetched for them', () => {
		const asked = tip('x', 'percentile', 'density', 'rate');
		expect(asked.extraSelect).toEqual({});
		expect(asked.displayFields).toEqual(['species', 'percentile', 'density', 'rate']);
	});

	it('knows its spread by its channel and by the name it had', () => {
		expect(tip('spread').displayFields).toEqual(['density']);
		expect(tip('count')).toMatchObject({ extraSelect: {}, displayFields: ['density'] });
	});

	it('takes a label, "*", and a column of the table beside them', () => {
		expect(tip({ value: 'percentile', label: 'Pct' })).toMatchObject({
			extraSelect: {},
			displayLabels: { percentile: 'Pct' }
		});
		expect(tip('*').displayFields).toEqual(
			expect.arrayContaining(['sex', 'percentile', 'density'])
		);
		expect(tip('island').extraSelect).toEqual({ island: 'island' });
	});

	it('is a column like any other on a mark that is no violin', () => {
		const plain = resolveTip(['percentile'] as never, select);
		expect(plain.extraSelect).toEqual({ percentile: 'percentile' });
	});
});

describe('a curve over a value axis', () => {
	const line = { x: bin('v'), x1: bin('v'), x2: bin('v'), y: count(), stroke: 's' };
	const area = { ...line, y1: 0, y2: count() };

	it('is a kde() or a histogram of density or rate, over bins, and no violin', () => {
		expect(curveTip(line, [], 'stroke')).toBeNull();
		expect(curveTip({ x: 'v', y: 'w' }, [density()], null)).toBeNull();
		expect(curveTip({ x: 's', y: bin('v'), spread: count() }, [density()], null)).toBeNull();
	});

	it('calls its value by its unit, on each channel but its floor, and shows it', () => {
		expect(curveTip(line, [density()], 'stroke')).toEqual({
			fields: { y: 'density' },
			share: 'percentile',
			columns: { value: 'y', bin: 'x', series: 'stroke', perWidth: false }
		});
		const across = { x1: 0, x2: sum('w'), y1: bin('v'), y2: bin('v') };
		expect(curveTip(across, [binStat('rate')], null)).toEqual({
			fields: { x2: 'rate' },
			share: 'share below',
			columns: { value: 'x2', bin: 'y', series: null, perWidth: true }
		});
		expect(curveTip(area, [density()], null)!.fields).toEqual({ y: 'density', y2: 'density' });
		// Smoothed counts are counts.
		expect(curveTip(line, [kde({ stat: 'count' })], null)!.fields).toEqual({});
	});

	it('has a share stacked too, and none of an average or a normalized one', () => {
		expect(curveTip(area, [density(), stackY()], null)!.share).toBe('percentile');
		expect(curveTip(area, [density(), normalize()], null)!.share).toBeNull();
		expect(curveTip({ ...line, y: avg('w') }, [density()], null)!.share).toBeNull();
	});

	it('takes the names of its own in a tip, and none on a plain mark', () => {
		const tip = resolveTip(['y', 'percentile'] as never, line, curveTipNames(line, [density()]));
		expect(tip).toMatchObject({ extraSelect: {}, displayFields: ['density', 'percentile'] });
		expect(curveTipNames(line, [])).toBeUndefined();
	});

	it('finds no row of a curve or a bin that is not there', () => {
		const of = rows({ totals: TOTALS });
		const found = { y1: 10, [LANE_COLUMN]: laneCode(1), __facet: 1 };
		expect(resultRowOf(of, found, LANES)).toBe(11);
		expect(resultRowOf(of, { ...found, [LANE_COLUMN]: null }, LANES)).toBeNull();
		expect(resultRowOf(of, { ...found, y1: null }, LANES)).toBeNull();
	});
});
