import { describe, it, expect, vi } from 'vitest';
import * as d3Format from 'd3-format';
import { LinearScaleState } from './LinearScaleState.svelte';
import { LogScaleState } from './LogScaleState.svelte';
import { SymlogScaleState } from './SymlogScaleState.svelte';

vi.mock('d3-format', async (original) => {
	const d3 = await original<typeof import('d3-format')>();
	return { ...d3, format: vi.fn(d3.format), formatSpecifier: vi.fn(d3.formatSpecifier) };
});

/**
 * Zoomed in, an axis's ticks never read alike, whatever precision its
 * tickFormat sets: that is the least it is written with.
 */
function view<T extends LinearScaleState>(scale: T, lo: number, hi: number): T {
	scale.entered = true;
	scale.domain.set([lo, hi], { instant: true });
	return scale;
}
const linear = (lo: number, hi: number) => view(new LinearScaleState('x', [lo, hi]), lo, hi);
/** The labels an axis draws: its ticks at `count`, the thinned ones left out. */
const labels = (s: LinearScaleState, format: string, count: number) =>
	s.getTicks(count).map(s.tickFormatFor(count, format)).filter(Boolean);
const repeats = (all: string[]) => all.length - new Set(all).size;

const FORMATS = ['$,.0f', ',d', '.0%', '.1%', '.2s', '.1e', '.2r', '.1p', '.2g', '.2'];

describe('a linear axis with a precision of its own', () => {
	it('gains decimals only where its ticks take them', () => {
		expect(labels(linear(0, 20), '$,.0f', 5)).toEqual(['$0', '$5', '$10', '$15', '$20']);
		expect(labels(linear(3, 5), '$,.0f', 5)).toEqual(['$3.0', '$3.5', '$4.0', '$4.5', '$5.0']);
		expect(labels(linear(3, 5), ',d', 5)).toEqual(['3.0', '3.5', '4.0', '4.5', '5.0']);
		expect(labels(linear(0.01, 0.03), '.0%', 5)).toEqual(['1.0%', '1.5%', '2.0%', '2.5%', '3.0%']);
		expect(labels(linear(0, 20), '$,.2f', 5)[1]).toBe('$5.00');
	});

	it('at another tick count, by that count’s step', () => {
		expect(labels(linear(0, 10), '.0f', 20).slice(0, 3)).toEqual(['0.0', '0.5', '1.0']);
	});

	it.each(FORMATS)('%s: no two ticks alike, however far in', (format) => {
		for (let span = 5000; span > 0.001; span /= 1.7) {
			for (const lo of [0, 1234.5, -span / 2]) {
				const all = labels(linear(lo, lo + span), format, 5);
				expect(repeats(all), `${lo} + ${span}: ${all}`).toBe(0);
			}
		}
	});

	it('one value is written as finely as the ticks', () => {
		expect(linear(3, 5).formatValue(3.5, '$,.0f')).toBe('$3.5');
		// A resolution coarser than the ticks' step makes it no coarser than they are.
		expect(linear(3, 5).formatValue(3.5, '$,.0f', 1)).toBe('$3.5');
		expect(linear(3, 5).formatValue(3.5, ',d', 1)).toBe('3.5');
		expect(linear(0.01, 0.03).formatValue(0.015, '.0%', 0.1)).toBe('1.5%');
		expect(linear(0, 20).formatValue(3.5, '$,.0f', 1)).toBe('$4');
	});
});

describe('a log and a symlog axis', () => {
	const log = (lo: number, hi: number) => view(new LogScaleState('x', [lo, hi]), lo, hi);
	const symlog = (lo: number, hi: number) => view(new SymlogScaleState('x', [lo, hi]), lo, hi);

	it('as the author wrote it while its ticks differ', () => {
		expect(labels(log(1, 100000), '$,.0f', 5)).toContain('$1,000');
		expect(labels(log(1, 100000), '.2s', 5)).toContain('1.0k');
		expect(labels(symlog(-100000, 100000), '+,.0f', 10)).toContain('+1,000');
	});

	it('ticks under 1: decimals, trimmed on the rest', () => {
		const all = labels(log(0.01, 100), '$,.0f', 5);
		expect(all).toContain('$0.01');
		expect(all).toContain('$100');
	});

	it('one value is written as finely as the ticks', () => {
		expect(log(0.01, 100).formatValue(0.05, '$,.0f')).toBe('$0.05');
		expect(log(0.01, 100).formatValue(50, '$,.0f')).toBe('$50');
		expect(log(1, 100000).formatValue(3000.4, '$,.0f')).toBe('$3,000');
		expect(symlog(-3, -1).formatValue(-1.5, '$,.0f')).toBe('−$1.5');
	});

	it('a hover compiles and parses nothing after its first value', () => {
		for (const s of [log(0.01, 100), symlog(1, 3)]) {
			s.formatValue(1, '$,.0f');
			vi.mocked(d3Format.format).mockClear();
			vi.mocked(d3Format.formatSpecifier).mockClear();
			for (let v = 1; v < 3; v += 0.1) s.formatValue(v, '$,.0f');
			expect(d3Format.format).not.toHaveBeenCalled();
			expect(d3Format.formatSpecifier).not.toHaveBeenCalled();
		}
	});

	it.each(FORMATS)('%s: no two ticks alike, however far in', (format) => {
		for (let ratio = 1e6; ratio > 1.001; ratio = 1 + (ratio - 1) / 2.3) {
			for (const lo of [0.01, 1, 1234.5]) {
				for (const s of [log(lo, lo * ratio), symlog(lo, lo * ratio), symlog(-lo * ratio, -lo)]) {
					const all = labels(s, format, 5);
					expect(repeats(all), `${s.scaleType} ${lo} × ${ratio}: ${all}`).toBe(0);
				}
			}
		}
	});
});
