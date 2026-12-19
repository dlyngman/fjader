import { describe, it, expect } from 'vitest';
import { setInitialContinuousDomains, registerDataDerivedDomains } from './domain-registration';
import { constantEnds, includeIn } from './domain-computation';
import { ColumnDataAccessor } from '$lib/data/DataAccessor';
import type { ContinuousScaleState } from '$lib/types';

/**
 * A mark with a constant end (a bar from y1={50}, an area from y1={50}, a rule
 * from x1={0}) draws from it, so its value axis must reach it: with values from
 * 60 to 100, a bar from 50 to 60 lay wholly below an axis that began at 60, and
 * was not drawn until the view moved. The constant joins the extent the axis
 * already has from the data, wherever that extent is made.
 */

/** A scale that records what each mark registered on it. */
function recordingScale(scaleType = 'linear') {
	const extents: number[][] = [];
	const scale = {
		scaleType,
		addMark: (extent: number[]) => extents.push([...extent])
	} as unknown as ContinuousScaleState;
	return { scale, extents };
}

describe('constantEnds: the numbers a mark draws from, by axis', () => {
	it('takes a numeric end, and only numbers', () => {
		expect(constantEnds({ y1: 50 }, false)).toEqual({ y: [50] });
		expect(constantEnds({ x1: 0, x2: 10, y: 5 }, false)).toEqual({ x: [0, 10], y: [5] });
		expect(constantEnds(undefined, false)).toEqual({});
	});

	it('takes none from a stacked mark: a stack replaces its ends with its own', () => {
		expect(constantEnds({ y1: 50 }, true)).toEqual({});
	});
});

describe('includeIn: an extent widened to hold the constants', () => {
	it('below, above, and already inside', () => {
		expect(includeIn([60, 100], [50], 'linear')).toEqual([50, 100]);
		expect(includeIn([60, 100], [120], 'linear')).toEqual([60, 120]);
		expect(includeIn([60, 100], [80], 'linear')).toEqual([60, 100]);
		expect(includeIn([60, 100], [], 'linear')).toEqual([60, 100]);
	});

	it('on a log axis, a value it cannot show is left out', () => {
		expect(includeIn([10, 100], [0], 'log')).toEqual([10, 100]);
		expect(includeIn([10, 100], [5], 'log')).toEqual([5, 100]);
		expect(includeIn([-10, 100], [-50], 'symlog')).toEqual([-50, 100]);
	});

	it('leaves a time axis as it is: a numeric end against dates is refused', () => {
		expect(includeIn([60, 100], [50], 'time')).toEqual([60, 100]);
	});
});

describe('a constant end reaches the value axis', () => {
	it('from a raw column at setup: y1={50} y2="v", v from 60 to 100', () => {
		const { scale, extents } = recordingScale();
		setInitialContinuousDomains(
			{ v: { column: 'v', min: 60, max: 100 } },
			{ x: null, y: scale },
			{ x: 'k', y2: 'v' },
			'band',
			'linear',
			'bar-1',
			() => true,
			() => true,
			{ y: [50] }
		);
		expect(extents).toEqual([[50, 100]]);
	});

	it('from a result: an aggregate from 60 to 100, drawn from 50', () => {
		const { scale, extents } = recordingScale();
		const data = new ColumnDataAccessor({ y2: Float32Array.from([60, 80, 100]) }, 3);
		registerDataDerivedDomains(
			data,
			new Set(['y']),
			[],
			null,
			undefined,
			'band',
			'linear',
			null,
			scale,
			false,
			null,
			null,
			'bar-1',
			() => true,
			null,
			null,
			false,
			undefined,
			{ y: [50] }
		);
		expect(extents).toEqual([[50, 100]]);
	});

	it('and changes nothing for a mark without one', () => {
		const { scale, extents } = recordingScale();
		setInitialContinuousDomains(
			{ v: { column: 'v', min: 60, max: 100 } },
			{ x: null, y: scale },
			{ x: 'k', y: 'v' },
			'band',
			'linear',
			'bar-1',
			() => true,
			() => true
		);
		expect(extents).toEqual([[60, 100]]);
	});
});
