import { describe, expect, it } from 'vitest';
import { DEFAULT_MARGIN, figureMargin, type Surroundings } from './figure-margin';

const nothing: Surroundings = {
	bottomAxis: false,
	leftAxis: false,
	topTitle: false,
	topLegend: false,
	rightLegend: false,
	xValue: false,
	yValue: false
};
const of = (has: Partial<Surroundings>) => figureMargin({ ...nothing, ...has });

describe('a chart’s margins in a figure', () => {
	it('are a narrow edge where it draws nothing', () => {
		expect(of({})).toEqual({ top: 6, right: 8, bottom: 6, left: 8 });
	});
	it('are a chart’s usual ones where an axis is', () => {
		expect(of({ bottomAxis: true })).toEqual({ ...of({}), bottom: DEFAULT_MARGIN.bottom });
		expect(of({ leftAxis: true })).toEqual({ ...of({}), left: DEFAULT_MARGIN.left });
	});
	it('are the usual ones on the side of a legend, a title or the pointer’s value', () => {
		for (const above of ['topTitle', 'topLegend'] as const)
			expect(of({ [above]: true })).toEqual({ ...of({}), top: DEFAULT_MARGIN.top });
		for (const beside of ['rightLegend', 'yValue'] as const)
			expect(of({ [beside]: true })).toEqual({ ...of({}), right: DEFAULT_MARGIN.right });
	});
	it('are a line of text over the plot for the pointer’s x', () => {
		expect(of({ xValue: true })).toEqual({ ...of({}), top: 16 });
		expect(of({ xValue: true, topLegend: true }).top).toBe(DEFAULT_MARGIN.top);
	});
});
