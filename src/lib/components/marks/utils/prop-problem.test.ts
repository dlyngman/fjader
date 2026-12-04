import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChartConfig } from '$lib/config';
import type { ChartContext } from '$lib/types';
import { reportPropProblem } from './prop-problem';

const chart = (config: ChartConfig | undefined = new ChartConfig()) =>
	({ config }) as unknown as ChartContext;

describe('reportPropProblem', () => {
	afterEach(() => vi.restoreAllMocks());

	it('says a refused mark draws nothing, on its chart and in the console', () => {
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		const context = chart();
		reportPropProblem(context, 'bary-1', 'BarMarkY: y1 and y2 need both ends.');
		expect(context.config.problems).toEqual([
			{
				markId: 'bary-1',
				kind: 'props',
				severity: 'fatal',
				message: 'draws nothing: BarMarkY: y1 and y2 need both ends.'
			}
		]);
		expect(error).toHaveBeenCalledTimes(1);
	});

	it('says it once: the mark’s effect runs again with the same props', () => {
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		const context = chart();
		reportPropProblem(context, 'bary-1', 'needs both ends.');
		const before = context.config.problems;
		reportPropProblem(context, 'bary-1', 'needs both ends.');
		expect(context.config.problems).toBe(before);
		expect(error).toHaveBeenCalledTimes(1);
	});

	it('takes it back when the props are right', () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const context = chart();
		reportPropProblem(context, 'bary-1', 'needs both ends.');
		reportPropProblem(context, 'bary-1', null);
		expect(context.config.problems).toEqual([]);
	});

	it('releases the mark’s hold on the chart’s entrance: it will never have data', () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const context = chart();
		context.config.entrance.hold('bary-1');
		reportPropProblem(context, 'bary-1', 'needs both ends.');
		expect(context.config.entrance.opened).toBe(true);
	});

	it('still says it in the console outside a chart', () => {
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		reportPropProblem(chart(undefined as never), 'bary-1', 'needs both ends.');
		expect(error).toHaveBeenCalledTimes(1);
	});
});

describe('a refusal whose words end another’s', () => {
	afterEach(() => vi.restoreAllMocks());

	it('is said: it is another message, not the one already known', () => {
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		const context = chart();
		reportPropProblem(context, 'bary-1', 'y1 and y2 need both ends.');
		reportPropProblem(context, 'bary-1', 'need both ends.');
		expect(error).toHaveBeenCalledTimes(2);
		expect(context.config.problems[0].message).toBe('draws nothing: need both ends.');
	});
});
