import { describe, it, expect, vi } from 'vitest';
import { count } from '@uwdata/mosaic-sql';
import { bin, isBinExpression } from '$lib/sql/bin';
import { kde } from '$lib/transforms/kde';
import { ChartConfig } from './ChartConfig.svelte';
import {
	binClaimsOf,
	gridOptions,
	inheritSelectBins,
	resolveBinInheritance,
	takesPartInBins
} from './same-chart-bins';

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
		const out = inheritSelectBins(line, grids({ 'x:v': { step: 5 } }), true);
		expect(optionsOf(out.x)).toEqual({ step: 5, offset: 0.5 });
		const bare = inheritSelectBins(
			{ x1: bin('v'), x2: bin('v', { offset: 1 }) },
			grids({ 'x:v': { step: 5 } }),
			true
		);
		expect(optionsOf(bare.x1)).toEqual({ step: 5 });
		expect(optionsOf(bare.x2)).toEqual({ step: 5, offset: 1 });
	});

	it('an explicit bin() keeps its own; a mark that does not take part is left as it is', () => {
		const own = { x: bin('v', { steps: 50 }) };
		expect(inheritSelectBins(own, grids({ 'x:v': { step: 5 } }), true)).toBe(own);
		const kdeLine = { x: bin('v') };
		expect(inheritSelectBins(kdeLine, grids({ 'x:v': { step: 5 } }), false)).toBe(kdeLine);
	});

	it('the same inherited node each time: a derived select settles', () => {
		const node = bin('v');
		const g = grids({ 'x:v': { step: 5 } });
		expect(inheritSelectBins({ x: node }, g, true).x).toBe(
			inheritSelectBins({ x: node }, g, true).x
		);
	});

	it('a conflict: the bare bin() keeps its own, said once', () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const sel = { x: bin('conflicted') };
		const g = grids({ 'x:conflicted': null });
		expect(inheritSelectBins(sel, g, true)).toBe(sel);
		inheritSelectBins(sel, g, true);
		expect(warn).toHaveBeenCalledTimes(1);
		warn.mockRestore();
	});

	it('nothing to inherit: the select itself', () => {
		const sel = { x: bin('v') };
		expect(inheritSelectBins(sel, '{}', true)).toBe(sel);
		expect(inheritSelectBins(sel, grids({ 'y:v': { step: 2 } }), true)).toBe(sel);
	});
});

describe('ChartConfig.binInheritance', () => {
	it('from its visible marks: a hidden or derived one does not count, one leaving takes its grid', () => {
		const config = new ChartConfig();
		config.registerMark('recty-1', 'recty', {
			table: () => 'f',
			x: () => bin('delay', { step: 5 })
		});
		config.registerMark('line-1', 'line', { table: () => 'f', x: () => bin('delay') });
		config.registerMark('line-2', 'line', {
			table: () => 'f',
			x: () => bin('delay', { steps: 99 }),
			derived: () => true
		});
		expect(JSON.parse(config.binInheritance('f'))).toEqual({ 'x:delay': { step: 5 } });
		expect(config.binInheritance('other')).toBe('{}');
		config.setMarkProp('recty-1', 'hidden', true);
		expect(config.binInheritance('f')).toBe('{}');
		config.setMarkProp('recty-1', 'hidden', false);
		config.unregisterMark('recty-1');
		expect(config.binInheritance('f')).toBe('{}');
	});
});
