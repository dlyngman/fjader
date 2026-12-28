import { describe, expect, it } from 'vitest';
import { DEFAULT_MARGIN, figureMargin, type Surroundings } from './figure-margin';

const nothing: Surroundings = {
	bottomAxis: false,
	leftAxis: false,
	topTitle: false,
	topLegend: false,
	rightLegend: false,
	xLabel: false,
	yLabel: false
};
const of = (has: Partial<Surroundings>) => figureMargin({ ...nothing, ...has });

describe('a chart’s margins in a figure', () => {
	it('are a narrow edge where it draws nothing', () => {
		expect(of({})).toEqual({ top: 14, right: 14, bottom: 14, left: 14 });
	});
	it('are a chart’s usual ones where an axis is, and half a label past an x axis’ ends', () => {
		expect(of({ bottomAxis: true })).toEqual({ top: 14, right: 24, bottom: 35, left: 24 });
		expect(of({ bottomAxis: true, leftAxis: true })).toEqual({
			top: 14,
			right: 24,
			bottom: 35,
			left: 75
		});
	});
	it('are the usual ones on the side of a legend, a title or the pointer’s value', () => {
		for (const above of ['topTitle', 'topLegend', 'xLabel'] as const)
			expect(of({ [above]: true })).toEqual({ ...of({}), top: DEFAULT_MARGIN.top });
		for (const beside of ['rightLegend', 'yLabel'] as const)
			expect(of({ [beside]: true })).toEqual({ ...of({}), right: DEFAULT_MARGIN.right });
	});
});
