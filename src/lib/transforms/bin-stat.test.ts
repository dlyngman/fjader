import { describe, it, expect } from 'vitest';
import { avg, count } from '@uwdata/mosaic-sql';
import { bin } from '$lib/sql/bin';
import { TransformCompiler } from './TransformCompiler';
import {
	binStat,
	isBinStatTransform,
	stackY,
	topN,
	withBinStat,
	withDenseCategories
} from './index';
import {
	binStatProblem,
	distributionAxisOf,
	rebinChangesUnit,
	rebinningAxisOf
} from '$lib/components/marks/lifecycle/distribution-axis';
import { distributionFit } from '$lib/components/marks/utils/distribution-fit';

const types = (ts: { type: string }[]) => ts.map((t) => t.type);

describe('withBinStat: where a stat goes', () => {
	it('after a topN and ahead of a stack; the padding ahead of it', () => {
		const placed = withBinStat([topN(3), stackY()], 'density');
		expect(types(placed)).toEqual(['topN', 'binStat', 'stack']);
		expect(types(withDenseCategories(placed))).toEqual(['topN', 'dense', 'binStat', 'stack']);
	});

	it('alone: last, padded ahead', () => {
		expect(types(withDenseCategories(withBinStat([], 'rate')))).toEqual(['dense', 'binStat']);
	});

	it('count, or none: the transforms as given', () => {
		const ts = [stackY()];
		expect(withBinStat(ts, 'count')).toBe(ts);
		expect(withBinStat(ts, undefined)).toBe(ts);
	});

	it('carries the mark’s value axis and common', () => {
		const t = withBinStat([], 'density', false, 'x')[0];
		expect(isBinStatTransform(t) && t.binStat).toEqual({
			stat: 'density',
			common: false,
			axis: 'x'
		});
	});
});

describe('the compiler and a binStat', () => {
	it('derives and titles its value axis, the binStat’s own', () => {
		const y = new TransformCompiler([binStat('density')]);
		expect(y.derivesAxis('y', 'y')).toBe(true);
		expect(y.axisTitle('y', 'y')).toBe('density');
		expect(y.axisTitle('x', 'y')).toBeUndefined();
		// A RectXMark's: x, whatever the config's value axis says.
		const x = new TransformCompiler([binStat('rate', { axis: 'x' })]);
		expect(x.derivesAxis('x', 'y')).toBe(true);
		expect(x.axisTitle('x', 'y')).toBe('rate');
		expect(x.axisTitle('y', 'y')).toBeUndefined();
	});

	it('a density needs the whole extent, a rate does not', () => {
		expect(new TransformCompiler([binStat('density')]).needsWholeExtent()).toBe(true);
		expect(new TransformCompiler([binStat('rate')]).needsWholeExtent()).toBe(false);
		expect(new TransformCompiler([]).needsWholeExtent()).toBe(false);
	});
});

describe('the axis of a histogram with a stat', () => {
	const select = { x1: bin('v'), x2: bin('v'), y2: count() };

	it('held, as a kde()’s, its units the same at any bins: no fade', () => {
		for (const stat of ['density', 'rate'] as const) {
			const ts = [binStat(stat)];
			expect(distributionAxisOf(select, ts)).toBe('y');
			expect(rebinChangesUnit(select, ts)).toBe(false);
			expect(rebinningAxisOf(select, ts)).toBeNull();
		}
	});

	it('fitted by default over bins that follow the view, not over fixed bins', () => {
		for (const stat of ['density', 'rate'] as const) {
			expect(distributionFit(undefined, select, [binStat(stat)], 'y')).toEqual({
				axis: 'y',
				mode: 'settle'
			});
			const fixed = { x1: bin('v', { step: 5 }), x2: bin('v', { step: 5 }), y2: count() };
			expect(distributionFit(undefined, fixed, [binStat(stat)], 'y')).toBeNull();
			expect(distributionFit(false, select, [binStat(stat)], 'y')).toBeNull();
		}
	});

	it('refused over an average, or without bins; count is no stat', () => {
		expect(binStatProblem('density', { x1: bin('v'), y2: avg('w') })).toMatch(
			/count\(\) or sum\(\)/
		);
		expect(binStatProblem('rate', { x1: 'v', y2: count() })).not.toBeNull();
		expect(binStatProblem('density', select)).toBeNull();
		expect(binStatProblem('count', { x1: bin('v'), y2: avg('w') })).toBeNull();
	});
});
