import { describe, expect, it } from 'vitest';
import { count } from '@uwdata/mosaic-sql';
import { bin } from '$lib/sql/bin';
import { kde } from '$lib/transforms/kde';
import { stackX } from '$lib/transforms';
import {
	binnedValueAxis,
	distributionAxisOf,
	fittedAxisOf,
	kdeAxisTitle,
	spreadUnitIsBins
} from '../lifecycle/distribution-axis';
import { SPREAD_SIDE } from '$lib/gpu/sub-band';
import { bandSpreadPlan, noBandProblem, splitGroups, widestOf } from './band-spread';

const plan = (over: Partial<Parameters<typeof bandSpreadPlan>[0]> = {}) =>
	bandSpreadPlan({
		name: 'AreaMarkX',
		axis: 'x',
		dim: bin('mass'),
		lo: undefined,
		hi: undefined,
		mirror: undefined,
		side: undefined,
		stack: undefined,
		order: undefined,
		transforms: [kde()],
		...over
	});

describe('what a violin draws', () => {
	it('both ways from the middle of its band, unless it says a side', () => {
		const both = { side: SPREAD_SIDE.mirror, mirrored: true, problem: null };
		expect(plan()).toEqual(both);
		expect(plan({ mirror: true })).toEqual(both);
	});

	it('one side: its base on the middle, its curve that way on screen', () => {
		expect(plan({ side: 'right' })).toMatchObject({
			side: SPREAD_SIDE.end,
			mirrored: false
		});
		expect(plan({ side: 'left' }).side).toBe(SPREAD_SIDE.start);
		// Screen y runs down.
		expect(plan({ axis: 'y', side: 'top' }).side).toBe(SPREAD_SIDE.start);
		expect(plan({ axis: 'y', side: 'bottom' }).side).toBe(SPREAD_SIDE.end);
	});

	it('refuses what it cannot draw, saying what to write', () => {
		expect(plan({ mirror: false }).problem).toContain('side="right"');
		expect(plan({ mirror: true, side: 'left' }).problem).toContain('one of them');
		expect(plan({ side: 'top' }).problem).toContain('"left" or "right"');
		expect(plan({ stack: true }).problem).toContain('stack');
		expect(plan({ transforms: [kde(), stackX()] }).problem).toContain('stack');
		expect(plan({ hi: 'mass' }).problem).toContain('x2');
		expect(plan({ order: 'year' }).problem).toContain('order');
		expect(plan({ dim: 'mass' }).problem).toContain('y={bin(');
		// One half is a mirror off that says which.
		expect(plan({ mirror: false, side: 'left' }).problem).toBeNull();
	});

	it('its props are refused with no category on the axis', () => {
		const of = (props: object) =>
			noBandProblem({
				name: 'AreaMarkX',
				axis: 'x',
				spread: undefined,
				mirror: undefined,
				side: undefined,
				group: undefined,
				...props
			});
		expect(of({})).toBeNull();
		expect(of({ side: 'left' })).toContain('side is for a category on x');
		expect(of({ spread: count(), mirror: true })).toContain('spread and mirror are');
		expect(of({ group: 'sex' })).toContain('group is for a category on x');
		expect(of({ group: false })).toBeNull();
	});

	it('split: one outline a half, and neither a side nor any other word with it', () => {
		expect(plan({ mirror: 'split' })).toEqual({
			side: SPREAD_SIDE.split,
			mirrored: false,
			problem: null
		});
		expect(plan({ mirror: 'split', side: 'left' }).problem).toContain('Leave out side');
		expect(plan({ mirror: 'both' as never }).problem).toContain('mirror="both" is not a way');
	});

	describe('the two groups of a split one', () => {
		const of = (ids: number[], nullId: number | null = null, dropsNull = false) =>
			splitGroups({ name: 'AreaMarkX', ids, nullId, dropsNull });

		it('the first in legend order goes to the start; one alone may too', () => {
			expect(of([4, 2])).toEqual({ ids: [4, 2], problem: null });
			expect(of([4])).toEqual({ ids: [4], problem: null });
		});

		it('a NULL group is a third, and says how to leave it out', () => {
			expect(of([0, 1, 2], 2).problem).toContain('nulls="drop"');
			// The field's scale lists NULL still, first or last: no half is given to it.
			expect(of([2, 0, 1], 2, true)).toEqual({ ids: [0, 1], problem: null });
			expect(of([0, 1, 2], 2, true)).toEqual({ ids: [0, 1], problem: null });
		});

		it('more than two are refused, NULL dropped or not', () => {
			expect(of([0, 1, 2]).problem).toContain('there are 3. Draw them side by side');
			expect(of([0, 1, 2, 3], 3, true).problem).toContain('there are 3.');
			expect(of([0, 1, 2, 3], 3).problem).not.toContain('drop');
		});
	});

	it('its widest value, gaps left out', () => {
		expect(widestOf([0, NaN, 3, 2])).toBe(3);
		expect(widestOf([NaN])).toBe(0);
	});
});

describe('a violin’s band', () => {
	const select = { x: 'species', y: bin('mass'), spread: count() };

	it('is measured in its bins’ units only where a value is a total a bin', () => {
		expect(spreadUnitIsBins(count(), [])).toBe(true);
		expect(spreadUnitIsBins(count(), [kde({ stat: 'count' })])).toBe(true);
		expect(spreadUnitIsBins(count(), [kde()])).toBe(false);
		expect(spreadUnitIsBins('weight', [])).toBe(false);
	});

	it('is no value axis: not held, fitted or titled as one', () => {
		expect(binnedValueAxis(select)).toBeNull();
		expect(distributionAxisOf(select, [kde()])).toBeNull();
		expect(fittedAxisOf(select, [])).toBeNull();
		expect(kdeAxisTitle(select, [kde()], 'x')).toBeUndefined();
		// As the axis across from the bins is on any other mark.
		const { spread, ...area } = select;
		expect(distributionAxisOf({ ...area, x: spread }, [kde()])).toBe('x');
	});
});
