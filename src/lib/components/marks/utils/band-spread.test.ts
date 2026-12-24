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
import { bandSpreadPlan, noBandProblem, oneCurve, widestOf } from './band-spread';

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
		const both = { sides: { bottom: -1, top: 1 }, mirrored: true, problem: null };
		expect(plan()).toEqual(both);
		expect(plan({ mirror: true })).toEqual(both);
	});

	it('one side: its base on the middle, its curve that way on screen', () => {
		expect(plan({ side: 'right' })).toMatchObject({
			sides: { bottom: 0, top: 1 },
			mirrored: false
		});
		expect(plan({ side: 'left' }).sides).toEqual({ bottom: 0, top: -1 });
		// Screen y runs down.
		expect(plan({ axis: 'y', side: 'top' }).sides).toEqual({ bottom: 0, top: -1 });
		expect(plan({ axis: 'y', side: 'bottom' }).sides).toEqual({ bottom: 0, top: 1 });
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
				...props
			});
		expect(of({})).toBeNull();
		expect(of({ side: 'left' })).toContain('side is for a category on x');
		expect(of({ spread: count(), mirror: true })).toContain('spread and mirror are');
	});

	it('has one curve a band where its series is the band’s field', () => {
		expect(oneCurve('species', 'species')).toBe(true);
		expect(oneCurve('species', 'sex')).toBe(false);
		expect(oneCurve('species', count())).toBe(false);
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
