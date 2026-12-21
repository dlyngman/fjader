import { describe, it, expect, vi } from 'vitest';
import * as d3Format from 'd3-format';
import { LinearScaleState } from './LinearScaleState.svelte';
import { LogScaleState } from './LogScaleState.svelte';
import { TimeScaleState } from './TimeScaleState.svelte';
import { binWidth, finerFormat, ownResolution, stepResolution } from './point-format';

vi.mock('d3-format', async (original) => {
	const d3 = await original<typeof import('d3-format')>();
	return { ...d3, format: vi.fn(d3.format), formatSpecifier: vi.fn(d3.formatSpecifier) };
});

/**
 * A value finer than the axis's ticks keeps its decimals: formatValue's
 * `resolution`, a pixel's worth of data or a bin step's (stepResolution).
 */
function axis(lo: number, hi: number): LinearScaleState {
	const s = new LinearScaleState('x', [lo, hi]);
	s.entered = true;
	s.domain.set([lo, hi], { instant: true });
	return s;
}

describe('formatValue with a resolution', () => {
	it('finer than the ticks: the decimals it takes', () => {
		const s = axis(0, 100);
		expect(s.formatValue(3.5)).toBe('4');
		expect(s.formatValue(3.5, null, 0.5)).toBe('3.5');
		expect(s.formatValue(1234.567, null, 0.02)).toBe('1,234.57');
		expect(s.formatValue(-3.5, null, 0.5)).toBe('−3.5');
	});

	it('coarser than the ticks: as the ticks are', () => {
		const s = axis(0, 1);
		expect(s.formatValue(0.5)).toBe('0.5');
		expect(s.formatValue(0.5, null, 10)).toBe('0.5');
		expect(s.formatValue(0.5, '%', 10)).toBe(s.formatValue(0.5, '%'));
	});

	it('none, 0 or not a number: as without one', () => {
		const s = axis(0, 100);
		for (const none of [undefined, 0, NaN, Infinity]) {
			expect(s.formatValue(3.5, null, none)).toBe('4');
			expect(s.formatValue(3.5, '$,.0f', none)).toBe('$4');
		}
	});

	it('a fixed specifier gains decimals and keeps the rest', () => {
		const s = axis(0, 100);
		expect(s.formatValue(3.5, '$,.0f', 0.5)).toBe('$3.5');
		expect(s.formatValue(3.5, '$,.0f', 0.01)).toBe('$3.50');
		expect(s.formatValue(1234.5, '$,.0f', 0.5)).toBe('$1,234.5');
		expect(s.formatValue(3.5, '$,.0f', 1)).toBe('$4');
		expect(s.formatValue(3.5, '$,.2f', 0.5)).toBe('$3.50');
		expect(s.formatValue(2.5, ',d', 0.1)).toBe('2.5');
		expect(s.formatValue(1234, ',d', 1)).toBe('1,234');
	});

	it('a % specifier: two places fewer', () => {
		const s = axis(0, 1);
		expect(s.formatValue(0.005, '.0%', 0.005)).toBe('0.5%');
		expect(s.formatValue(0.05, '.0%', 0.01)).toBe('5%');
		expect(s.formatValue(0.025, '.0%', stepResolution(0.025))).toBe('2.5%');
	});

	it('other specifier types and format functions are left as they are', () => {
		const s = axis(0, 100);
		expect(s.formatValue(1250, '.2s', 1)).toBe(s.formatValue(1250, '.2s'));
		const custom = vi.fn((v: unknown) => `${v} u`);
		expect(s.formatValue(3.5, custom, 0.001)).toBe('3.5 u');
		expect(custom).toHaveBeenCalledWith(3.5);
	});

	it('the format the charts agree on, too', () => {
		const s = axis(0, 100);
		s.setAxisFormat('a', '$,.0f');
		expect(s.formatValue(3.5, null, 0.5)).toBe('$3.5');
	});

	it('a time axis is untouched; a log axis refines a specifier only', () => {
		const t = new TimeScaleState('t', [0, 1], 'time', [1, 1e12], {}, null);
		t.addDatetimeExtent([new Date(Date.UTC(2024, 0, 1)), new Date(Date.UTC(2025, 0, 1))], 'm', {
			instant: true
		});
		expect(t.formatValue(3600, null, 0.001)).toBe(t.formatValue(3600));
		const log = new LogScaleState('x', [1, 1000]);
		expect(log.formatValue(2.5, null, 0.001)).toBe(log.formatValue(2.5));
		expect(log.formatValue(2.5, '$,.0f', 0.5)).toBe('$2.5');
	});
});

describe('stepResolution', () => {
	it.each([
		[10, '10'],
		[5, '5'],
		[2.5, '2.5'],
		[1.25, '1.25'],
		[0.25, '0.25'],
		[0.5, '0.5'],
		[0.625, '0.625'],
		[102.5, '102.5'],
		[0.0005, '0.0005'],
		[1.1999999999999997, '1.2'],
		[209 / 30, '6.97'],
		[1234567.25, '1,234,567']
	])('a step of %s is written %s on whole-number ticks', (step, text) => {
		expect(axis(0, 100).formatValue(step, null, stepResolution(step))).toBe(text);
	});

	it('none for a step that is not one', () => {
		for (const step of [0, NaN, Infinity]) expect(stepResolution(step)).toBe(0);
	});
});

describe('ownResolution', () => {
	it('the decimals an edge has, up to those of its bin', () => {
		expect(ownResolution(3, 0.1)).toBe(1);
		expect(ownResolution(3.5, 0.1)).toBe(0.1);
		expect(ownResolution(1000.5, 0.01)).toBe(0.1);
		expect(ownResolution(Math.fround(1000.1), 0.001)).toBe(0.1);
		expect(ownResolution(0, 0.001)).toBe(1);
		expect(ownResolution(20, 1)).toBe(1);
		expect(ownResolution(20, 0)).toBe(0);
	});
});

describe('binWidth', () => {
	it('without the rounding of 32-bit edges', () => {
		for (const at of [0, 3, 180, 1000, -5000]) {
			expect(binWidth(Math.fround(at + 0.1), Math.fround(at + 0.2))).toBe(0.1);
		}
		expect(binWidth(3, 5.5)).toBe(2.5);
		expect(binWidth(4, 4)).toBe(0);
	});
});

describe('pixelResolution', () => {
	it('a pixel of a linear axis; 0 where a pixel is no one width', () => {
		expect(axis(-50, 50).pixelResolution(200)).toBe(0.5);
		expect(axis(-50, 50).pixelResolution(0)).toBe(0);
		expect(new LogScaleState('x', [1, 1000]).pixelResolution(200)).toBe(0);
	});
});

describe('a hover', () => {
	it('compiles and parses nothing after the first value', () => {
		const s = axis(0, 100);
		const hover = (v: number) => {
			s.formatValue(v, null, s.pixelResolution(400));
			s.formatValue(v, '$,.0f', s.pixelResolution(400));
		};
		hover(1);
		vi.mocked(d3Format.format).mockClear();
		vi.mocked(d3Format.formatSpecifier).mockClear();
		for (let v = 2; v < 50; v++) hover(v);
		expect(d3Format.format).not.toHaveBeenCalled();
		expect(d3Format.formatSpecifier).not.toHaveBeenCalled();
		expect(finerFormat('$,.0f', 0.25, 20)).toBe(finerFormat('$,.0f', 0.3, 10));
	});
});
