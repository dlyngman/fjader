import { describe, expect, it } from 'vitest';
import { count } from '@uwdata/mosaic-sql';
import { scaleBand } from 'd3-scale';
import { bin } from '$lib/sql/bin';
import { SUB_BAND_PADDING, SUB_BAND_WGSL, subBandEdges } from '$lib/gpu/sub-band';
import { groupPlan, subBandProblem, subBandSlots, type GroupProp } from './sub-band-slots';

const plan = (group: GroupProp, color: unknown = 'species', band: unknown = 'island') =>
	groupPlan({ group, color, colorProp: 'fill', band, name: 'BarMarkY' });

describe('what a group prop asks for', () => {
	it('true: the colour’s field, whose ids the rows carry', () => {
		expect(plan(true)).toEqual({ field: 'species', onColor: true, problem: null });
		expect(plan('species')).toEqual({ field: 'species', onColor: true, problem: null });
	});

	it('another field: its own', () => {
		expect(plan('year')).toEqual({ field: 'year', onColor: false, problem: null });
		expect(plan('species', null)).toEqual({ field: 'species', onColor: false, problem: null });
	});

	it('nothing for no group, and for the band’s own field', () => {
		for (const none of [false, null, undefined]) expect(plan(none).field).toBeNull();
		expect(plan(true, 'island')).toEqual({ field: null, onColor: false, problem: null });
		expect(plan('island').field).toBeNull();
	});

	it('refuses true without a colour that is a category, and a group that is none', () => {
		expect(plan(true, null).problem).toContain('group="species"');
		expect(plan(true, count()).problem).toContain('no category');
		expect(plan(bin('mass')).problem).toContain('takes a category');
	});

	it('refuses more categories than a band can hold', () => {
		expect(subBandProblem('BarMarkY', 20)).toBeNull();
		expect(subBandProblem('BarMarkY', 21)).toContain('21 categories');
	});
});

describe('each row’s sub-band', () => {
	it('by the id’s place in the scale’s order, whichever rows there are', () => {
		// Legend order 2, 0, 1; the brush left no row of 0.
		expect([...subBandSlots([1, 2, 1], [2, 0, 1], null)]).toEqual([2, 0, 2]);
	});

	it('NaN, drawn nowhere, for an id of no category (a padded row of -1)', () => {
		expect([...subBandSlots([-1, 0], [0, 1], null)]).toEqual([NaN, 0]);
	});

	it('is the same array while it says the same, so a brush uploads nothing', () => {
		const first = subBandSlots([-1, 0, 1], [0, 1], null);
		expect(subBandSlots(new Float32Array([-1, 0, 1]), [0, 1], first)).toBe(first);
		expect(subBandSlots([-1, 1, 0], [0, 1], first)).not.toBe(first);
		expect(subBandSlots([-1, 0], [0, 1], first)).toHaveLength(2);
	});
});

describe('a band split into sub-bands', () => {
	it('is d3’s band scale over the band, padded inside only', () => {
		const d3 = scaleBand<number>()
			.domain([0, 1, 2])
			.range([40, 100])
			.paddingInner(SUB_BAND_PADDING);
		for (const slot of [0, 1, 2]) {
			const [lo, hi] = subBandEdges(40, 100, slot, 3);
			expect(lo).toBeCloseTo(d3(slot)!, 9);
			expect(hi - lo).toBeCloseTo(d3.bandwidth(), 9);
		}
	});

	it('fills the band from edge to edge, one sub-band all of it', () => {
		expect(subBandEdges(40, 100, 0, 3)[0]).toBe(40);
		expect(subBandEdges(40, 100, 2, 3)[1]).toBeCloseTo(100, 9);
		expect(subBandEdges(40, 100, 0, 1)).toEqual([40, expect.closeTo(100, 9)]);
	});

	it('the shader’s formula is the same one', () => {
		// The WGSL's own arithmetic, run as JavaScript.
		const body = /\{([\s\S]*)\}/.exec(SUB_BAND_WGSL)![1].replace('vec2<f32>(', 'Array.of(');
		const shader = new Function('lo', 'hi', 'slot', 'count', body);
		for (const slot of [0, 1, 4]) {
			expect(shader(12, 80, slot, 5)).toEqual(subBandEdges(12, 80, slot, 5));
		}
	});
});
