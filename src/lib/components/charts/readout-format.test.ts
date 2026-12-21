import { describe, it, expect } from 'vitest';
import {
	binIntervalText,
	binRangeText,
	binStepText,
	brushWidthText,
	formatDuration
} from './readout-format';
import { LinearScaleState } from '$lib/scales/LinearScaleState.svelte';
import type { BinPadding, ScaleStateInstance } from '$lib/types';

/** An axis whose ticks are whole numbers. */
function wholeAxis(): LinearScaleState {
	const s = new LinearScaleState('x', [-100, 100]);
	s.entered = true;
	s.domain.set([-100, 100], { instant: true });
	return s;
}
const axisFormat = (format: string | null = null) => {
	const s = wholeAxis();
	return (v: unknown, resolution?: number) => s.formatValue(v as number, format, resolution);
};

describe('formatDuration', () => {
	it.each([
		[45, '45 s'],
		[750, '12.5 min'],
		[6 * 3600, '6 h'],
		[7 * 86400, '7 d'],
		[14 * 86400, '14 d'],
		[45 * 86400, '1.48 mo'],
		[1.5 * 365.2425 * 86400, '1.5 y'],
		[0.25, '250 ms'],
		[0, '0 s']
	])('%s s is %s', (seconds, text) => {
		expect(formatDuration(seconds)).toBe(text);
	});
});

describe('brushWidthText', () => {
	const state = (scaleType: string, extra: Record<string, unknown> = {}) =>
		({
			scaleType,
			formatValue: (v: number) => v.toFixed(1),
			...extra
		}) as never as ScaleStateInstance;

	it('a time axis: a duration, its offsets `unit` seconds each', () => {
		expect(brushWidthText(state('time', { unit: 1 }), 100, 100 + 7 * 86400, 500)).toBe('7 d');
		expect(brushWidthText(state('time', { unit: 60 }), 0, 90, 500)).toBe('1.5 h');
	});

	it('a linear axis: Δ and the axis format, whichever way round', () => {
		expect(brushWidthText(wholeAxis(), 130, 10, 200)).toBe('Δ 120');
	});

	it('a linear axis: to a pixel, finer than its ticks', () => {
		expect(brushWidthText(wholeAxis(), 1, 3.52, 500)).toBe('Δ 2.5');
		expect(brushWidthText(wholeAxis(), 1, 3.52, 100)).toBe('Δ 3');
	});

	it('a log axis: the ratio', () => {
		expect(brushWidthText(state('log'), 10, 32, 500)).toBe('× 3.2');
		expect(brushWidthText(state('log'), 0, 32, 500)).toBeNull();
	});

	it('nothing for a band axis, or no range', () => {
		expect(brushWidthText(state('band'), 0, 1, 500)).toBeNull();
		expect(brushWidthText(state('linear'), NaN, 1, 500)).toBeNull();
		expect(brushWidthText(null, 0, 1, 500)).toBeNull();
	});
});

describe('binIntervalText', () => {
	const time = (interval: string) => ({ kind: 'time', interval }) as BinPadding;

	it.each([
		['INTERVAL 1 hour', '1 h bins'],
		['INTERVAL 6 hours', '6 h bins'],
		['INTERVAL 1 week', '7 d bins'],
		['INTERVAL 3 month', '3 mo bins'],
		['INTERVAL 1 quarter', '3 mo bins'],
		['INTERVAL 15 minute', '15 min bins']
	])('%s is %s', (interval, text) => {
		expect(binIntervalText(time(interval), String)).toBe(text);
	});

	const number = (alpha: number) => ({ kind: 'number', alpha }) as BinPadding;

	it('numeric bins: the step in the axis format, with the decimals it has', () => {
		expect([10, 5, 2.5, 1.25, 0.625].map((s) => binIntervalText(number(s), axisFormat()))).toEqual([
			'bins of 10',
			'bins of 5',
			'bins of 2.5',
			'bins of 1.25',
			'bins of 0.625'
		]);
		expect(binIntervalText(number(0.05), axisFormat('.0%'))).toBe('bins of 5%');
		expect(binIntervalText(number(2.5), axisFormat('$,.0f'))).toBe('bins of $2.5');
		// The step as the query has it, a rounding off (numericBins).
		expect(binIntervalText(number(1.1999999999999997), axisFormat())).toBe('bins of 1.2');
	});

	it('the step alone, in the same words', () => {
		expect(binStepText(number(0.5), axisFormat())).toBe('0.5');
		expect(binStepText(time('INTERVAL 6 hours'), String)).toBe('6 h');
		expect(binStepText(time('INTERVAL 1 fortnight'), String)).toBeNull();
	});

	it('null for an interval it does not read', () => {
		expect(binIntervalText(time('INTERVAL 1 fortnight'), String)).toBeNull();
	});
});

describe('binRangeText', () => {
	it('the edges as finely as the bin is wide', () => {
		expect(binRangeText(3, 3.5, axisFormat())).toBe('3–3.5');
		expect(binRangeText(10, 20, axisFormat())).toBe('10–20');
		expect(binRangeText(2.5, 5, axisFormat('$,.0f'))).toBe('$2.5–$5');
	});

	it('`to` where an edge is negative', () => {
		expect(binRangeText(-3, -2, axisFormat())).toBe('−3 to −2');
		expect(binRangeText(-0.5, 0, axisFormat())).toBe('−0.5 to 0');
		expect(binRangeText(0, 1, axisFormat())).toBe('0–1');
	});

	it('edges as 32-bit floats: no decimals of their rounding', () => {
		const edge = Math.fround;
		expect(binRangeText(edge(1000.1), edge(1000.2), axisFormat())).toBe('1,000.1–1,000.2');
		expect(binRangeText(edge(-0.3), edge(-0.2), axisFormat())).toBe('−0.3 to −0.2');
	});

	it('a time axis’s edges, already in words, and a missing one', () => {
		const words = (v: unknown) => String(v ?? '');
		expect(binRangeText('Jan 1', 'Jan 2', words)).toBe('Jan 1–Jan 2');
		expect(binRangeText(null, 2, words)).toBe('–2');
	});
});
