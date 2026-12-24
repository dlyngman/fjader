import { describe, it, expect, vi } from 'vitest';
import { count } from '@uwdata/mosaic-sql';
import { bin, isBinExpression } from '$lib/sql/bin';
import { combinesSeries, kde, kdeCommon } from '$lib/transforms/kde';
import { ChartConfig } from './ChartConfig.svelte';
import { avg, sum } from '@uwdata/mosaic-sql';
import { binStat, stackY } from '$lib/transforms';
import { kdeAxisTitle } from '$lib/components/marks/lifecycle/distribution-axis';
import {
	distributionKeyOf,
	resolveAdoptedCommon,
	resolveStatAdoption,
	statOffersOf,
	bareBinKeys,
	binClaimsOf,
	gridOptions,
	inheritSelectBins,
	kdeCommonParam,
	resolveBinInheritance,
	takesPartInBins
} from './same-chart';

const optionsOf = (node: unknown) => (isBinExpression(node) ? node.options : null);

describe('the claims a mark makes', () => {
	it('explicit grid options only: a bare bin() and an offset claim nothing', () => {
		const claims = binClaimsOf({
			table: 't',
			x1: bin('v', { step: 5, offset: 0 }),
			x2: bin('v', { step: 5, offset: 1 }),
			y: bin('w', { offset: 0.5 })
		});
		expect(claims.map((c) => [c.axis, c.field, c.options])).toEqual([
			['x', 'v', { step: 5 }],
			['x', 'v', { step: 5 }]
		]);
		expect(gridOptions(bin('v', { offset: 0 }))).toEqual({});
	});

	it('none from a kde() of density or rate; a kde() count claims', () => {
		const line = { table: 't', x: bin('v', { steps: 150 }) };
		expect(binClaimsOf({ ...line, transforms: [kde()] })).toEqual([]);
		expect(binClaimsOf({ ...line, transforms: [kde({ stat: 'rate' })] })).toEqual([]);
		expect(binClaimsOf({ ...line, transforms: [kde({ stat: 'count' })] })).toHaveLength(1);
		expect(takesPartInBins([kde()])).toBe(false);
		expect(takesPartInBins([kde({ stat: 'count' })])).toBe(true);
	});
});

describe('resolveBinInheritance', () => {
	const claim = (
		field: string,
		options: Record<string, unknown>,
		table = 't',
		axis: 'x' | 'y' = 'x'
	) => ({
		table,
		axis,
		field,
		options,
		priority: 3
	});

	it('by table, axis and field', () => {
		const r = JSON.parse(
			resolveBinInheritance(
				[
					claim('v', { step: 5 }),
					claim('v', { step: 9 }, 'other'),
					claim('v', { steps: 50 }, 't', 'y')
				],
				't'
			)
		);
		expect(r).toEqual({ 'x:v': { step: 5 }, 'y:v': { steps: 50 } });
	});

	it('the same options twice agree; different ones resolve to none', () => {
		expect(
			JSON.parse(resolveBinInheritance([claim('v', { step: 5 }), claim('v', { step: 5 })], 't'))
		).toEqual({
			'x:v': { step: 5 }
		});
		expect(
			JSON.parse(resolveBinInheritance([claim('v', { step: 5 }), claim('v', { steps: 40 })], 't'))
		).toEqual({
			'x:v': null
		});
	});

	it('the same string for the same claims in any order', () => {
		const a = [claim('v', { step: 5, interval: undefined }), claim('w', { steps: 20 })];
		expect(resolveBinInheritance(a, 't')).toBe(resolveBinInheritance([...a].reverse(), 't'));
	});
});

describe('inheritSelectBins', () => {
	const grids = (o: Record<string, unknown>) => JSON.stringify(o);

	it('a bare bin() takes the grid and keeps its own offset', () => {
		const line = { x: bin('v', { offset: 0.5 }), y: count() };
		const out = inheritSelectBins(line, grids({ 'x:v': { step: 5 } }));
		expect(optionsOf(out.x)).toEqual({ step: 5, offset: 0.5 });
		const bare = inheritSelectBins(
			{ x1: bin('v'), x2: bin('v', { offset: 1 }) },
			grids({ 'x:v': { step: 5 } })
		);
		expect(optionsOf(bare.x1)).toEqual({ step: 5 });
		expect(optionsOf(bare.x2)).toEqual({ step: 5, offset: 1 });
	});

	it('an explicit bin() keeps its own', () => {
		const own = { x: bin('v', { steps: 50 }) };
		expect(inheritSelectBins(own, grids({ 'x:v': { step: 5 } }))).toBe(own);
	});

	it('the same inherited node each time: a derived select settles', () => {
		const node = bin('v');
		const g = grids({ 'x:v': { step: 5 } });
		expect(inheritSelectBins({ x: node }, g).x).toBe(inheritSelectBins({ x: node }, g).x);
	});

	it('a conflict: the bare bin() keeps its own, said once', () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const sel = { x: bin('conflicted') };
		const g = grids({ 'x:conflicted': null });
		expect(inheritSelectBins(sel, g)).toBe(sel);
		inheritSelectBins(sel, g);
		expect(warn).toHaveBeenCalledTimes(1);
		warn.mockRestore();
	});

	it('nothing to inherit: the select itself', () => {
		const sel = { x: bin('v') };
		expect(inheritSelectBins(sel, '{}')).toBe(sel);
		expect(inheritSelectBins(sel, grids({ 'y:v': { step: 2 } }))).toBe(sel);
	});

	it('bareBinKeys: the axis and field of each bare bin(), once', () => {
		expect(
			bareBinKeys({ x1: bin('v'), x2: bin('v', { offset: 1 }), y: bin('w', { step: 2 }) })
		).toEqual(['x:v']);
		expect(bareBinKeys({ x: 'v', y: count() })).toEqual([]);
	});
});

describe('ChartConfig.binInheritanceFor', () => {
	const histogram = (
		config: ChartConfig,
		id: string,
		options: Record<string, unknown>,
		field = 'delay'
	) => config.registerMark(id, 'recty', { table: () => 'f', x: () => bin(field, options) });

	it('from its visible marks: a hidden or derived one does not count, one removed takes its grid', () => {
		const config = new ChartConfig();
		histogram(config, 'recty-1', { step: 5 });
		config.registerMark('line-2', 'line', {
			table: () => 'f',
			x: () => bin('delay', { steps: 99 }),
			derived: () => true
		});
		const line = { x: bin('delay') };
		expect(JSON.parse(config.binInheritanceFor('f', line, true))).toEqual({
			'x:delay': { step: 5 }
		});
		expect(config.binInheritanceFor('other', line, true)).toBe('{}');
		config.setMarkProp('recty-1', 'hidden', true);
		expect(config.binInheritanceFor('f', line, true)).toBe('{}');
		config.setMarkProp('recty-1', 'hidden', false);
		config.unregisterMark('recty-1');
		expect(config.binInheritanceFor('f', line, true)).toBe('{}');
	});

	it('reads no sibling for a mark with no bare bin(), or one that does not take part', () => {
		const config = new ChartConfig();
		let reads = 0;
		config.registerMark('recty-1', 'recty', {
			table: () => 'f',
			x: () => {
				reads++;
				return bin('delay', { step: 5 });
			}
		});
		const before = reads;
		expect(config.binInheritanceFor('f', { x: 'delay', y: count() }, true)).toBe('{}');
		expect(config.binInheritanceFor('f', { x: bin('delay', { steps: 40 }) }, true)).toBe('{}');
		expect(config.binInheritanceFor('f', { x: bin('delay') }, false)).toBe('{}');
		expect(reads).toBe(before);
	});

	it('only its own fields: bins on another field leave its string as it is', () => {
		const config = new ChartConfig();
		histogram(config, 'recty-1', { step: 5 }, 'distance');
		expect(config.binInheritanceFor('f', { x: bin('delay') }, true)).toBe('{}');
		histogram(config, 'recty-2', { step: 9 }, 'delay');
		const withDelay = config.binInheritanceFor('f', { x: bin('delay') }, true);
		histogram(config, 'recty-3', { step: 50 }, 'distance');
		expect(config.binInheritanceFor('f', { x: bin('delay') }, true)).toBe(withDelay);
	});
});

describe('a histogram adopting a sibling kde()’s stat', () => {
	const kdeLine = (
		stat?: 'density' | 'rate' | 'count',
		value: unknown = count(),
		common?: boolean
	) => ({
		id: 'line-k',
		table: 'f',
		x: bin('delay', { steps: 150 }),
		y: value,
		transforms: [kde({ ...(stat ? { stat } : {}), ...(common === undefined ? {} : { common }) })]
	});

	it('the key: binned axis and field, and the value', () => {
		expect(distributionKeyOf({ x1: bin('delay'), y2: count() })).toBe('x:delay|count(*)');
		expect(distributionKeyOf({ x: bin('delay', { steps: 150 }), y: count() })).toBe(
			'x:delay|count(*)'
		);
		expect(distributionKeyOf({ y1: bin('d'), x2: sum('w') })).toBe(`y:d|${String(sum('w'))}`);
		expect(distributionKeyOf({ x: bin('a'), y: bin('b') })).toBeNull();
		expect(distributionKeyOf({ x: 'delay', y: count() })).toBeNull();
	});

	it('of a violin is its spread, given or the count it is by default', () => {
		const curve = distributionKeyOf({ x: 'species', y: bin('mass') });
		expect(distributionKeyOf({ x: 'species', y1: bin('mass'), spread: count() })).toBe(curve);
		expect(distributionKeyOf({ x: 'species', y: bin('mass'), spread: sum('w') })).not.toBe(curve);
		// Never a value on the axis itself, whose unit is another.
		expect(distributionKeyOf({ x: count(), y: bin('mass') })).not.toBe(curve);
		expect(distributionKeyOf({ x2: 5, y: bin('mass') })).toBeNull();
	});

	it('offers: a kde() of density or rate; not one of counts, nor a mark without one', () => {
		expect(statOffersOf(kdeLine()).map((o) => o.stat)).toEqual(['density']);
		expect(statOffersOf(kdeLine('rate')).map((o) => o.stat)).toEqual(['rate']);
		expect(statOffersOf(kdeLine('count'))).toEqual([]);
		expect(statOffersOf({ id: 'r', table: 'f', x: bin('delay'), y: count() })).toEqual([]);
	});

	it('resolution: one stat agreed, or none when two disagree (said once)', () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const [d] = statOffersOf(kdeLine());
		const [r] = statOffersOf(kdeLine('rate'));
		expect(resolveStatAdoption([d, d])).toBe('density');
		expect(resolveStatAdoption([d, r])).toBeNull();
		expect(resolveStatAdoption([])).toBeNull();
		expect(warn).toHaveBeenCalledTimes(1);
		warn.mockRestore();
	});

	it('common: the offers’ effective one, or the facet’s where they disagree', () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const [a] = statOffersOf(kdeLine('density', count(), false));
		const [b] = statOffersOf(kdeLine('density', count(), true));
		expect(resolveAdoptedCommon([a], (o) => o.common())).toBe(false);
		expect(resolveAdoptedCommon([a, b], (o) => o.common())).toBe(true);
		expect(resolveAdoptedCommon([], (o) => o.common())).toBe(true);
		warn.mockRestore();
	});

	it('ChartConfig: a bare histogram adopts; one stating a stat reads no sibling', () => {
		const config = new ChartConfig();
		let reads = 0;
		config.registerMark('line-k', 'line', {
			table: () => 'f',
			x: () => bin('delay', { steps: 150 }),
			y: () => count(),
			transforms: () => {
				reads++;
				return [kde({ common: false })];
			}
		});
		const histogram = { x1: bin('delay'), x2: bin('delay', { offset: 1 }), y2: count() };
		expect(config.statAdoptionFor('f', histogram, undefined)).toBe('density');
		expect(config.adoptedCommonFor('f', histogram)).toBe(false);
		const before = reads;
		expect(config.statAdoptionFor('f', histogram, 'count')).toBe('');
		expect(config.statAdoptionFor('f', { x1: bin('delay'), y2: avg('w') }, undefined)).toBe('');
		expect(reads).toBe(before);
		// Another value: a density of weights is another distribution.
		expect(config.statAdoptionFor('f', { x1: bin('delay'), y2: sum('w') }, undefined)).toBe('');
		expect(config.statAdoptionFor('other', histogram, undefined)).toBe('');
	});

	it.each([
		// The curve's transforms and its own default, the reader's pick, then
		// the total of a stacked histogram beside it, and of an unstacked one.
		['overlaid', undefined, false, null, true, false],
		['overlaid', undefined, false, true, true, true],
		['overlaid', undefined, false, false, true, false],
		['stacked', undefined, true, null, true, false],
		['stacked', undefined, true, true, true, false],
		['stacked', undefined, true, false, false, false],
		// Authored: both histograms follow the curve, and the pick over it.
		['overlaid', true, true, null, true, true],
		['overlaid', true, true, false, false, false],
		['overlaid', false, false, null, false, false],
		['overlaid', false, false, true, true, true]
	])(
		'ChartConfig: a histogram beside %s curves, common %s (default %s), picked %s',
		(layout, common, base, pick, stacked, unstacked) => {
			const config = new ChartConfig();
			const curve = kde({ common });
			const transforms = layout === 'stacked' ? [curve, stackY()] : [curve];
			// The base MarkLifecycleV2 gives the palette for this mark.
			expect(kdeCommon(curve, combinesSeries(transforms))).toBe(base);
			config.registerMark('line-k', 'line', {
				table: () => 'f',
				x: () => bin('delay', { steps: 150 }),
				y: () => count(),
				transforms: () => transforms
			});
			if (pick !== null) {
				config.setParam('line-k', 'kde.common', kdeCommonParam(pick), kdeCommonParam(base));
			}
			const histogram = { x1: bin('delay'), y2: count() };
			expect(config.adoptedCommonFor('f', histogram, true)).toBe(stacked);
			expect(config.adoptedCommonFor('f', histogram, false)).toBe(unstacked);
		}
	);

	it('binStat with a getter common: its spec and its common follow it', () => {
		let common = true;
		const t = binStat('density', { common: () => common });
		expect(t.spec).toEqual({ transform: 'binStat', stat: 'density' });
		expect(t.binStat.common).toBe(true);
		common = false;
		expect(t.spec).toEqual({ transform: 'binStat', stat: 'density', common: false });
		expect(t.binStat.common).toBe(false);
	});

	it('a kde() of density or rate titles its value axis', () => {
		const select = { x: bin('delay'), y: count() };
		expect(kdeAxisTitle(select, [kde()], 'y')).toBe('density');
		expect(kdeAxisTitle(select, [kde({ stat: 'rate' })], 'y')).toBe('rate');
		expect(kdeAxisTitle(select, [kde({ stat: 'count' })], 'y')).toBeUndefined();
		expect(kdeAxisTitle(select, [kde()], 'x')).toBeUndefined();
	});
});
