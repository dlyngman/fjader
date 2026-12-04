import { describe, it, expect } from 'vitest';
import { binIntervalText, brushWidthText, formatDuration } from './readout-format';
import type { BinPadding, ScaleStateInstance } from '$lib/types';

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
		expect(brushWidthText(state('time', { unit: 1 }), 100, 100 + 7 * 86400)).toBe('7 d');
		expect(brushWidthText(state('time', { unit: 60 }), 0, 90)).toBe('1.5 h');
	});

	it('a linear axis: Δ and the axis format, whichever way round', () => {
		expect(brushWidthText(state('linear'), 130, 10)).toBe('Δ 120.0');
	});

	it('a log axis: the ratio', () => {
		expect(brushWidthText(state('log'), 10, 32)).toBe('× 3.2');
		expect(brushWidthText(state('log'), 0, 32)).toBeNull();
	});

	it('nothing for a band axis, or no range', () => {
		expect(brushWidthText(state('band'), 0, 1)).toBeNull();
		expect(brushWidthText(state('linear'), NaN, 1)).toBeNull();
		expect(brushWidthText(null, 0, 1)).toBeNull();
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

	it('numeric bins: the step in the axis format', () => {
		const bins = { kind: 'number', alpha: 2.5 } as BinPadding;
		expect(binIntervalText(bins, (v) => v.toFixed(2))).toBe('bins of 2.50');
	});

	it('null for an interval it does not read', () => {
		expect(binIntervalText(time('INTERVAL 1 fortnight'), String)).toBeNull();
	});
});
