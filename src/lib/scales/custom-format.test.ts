import { describe, it, expect } from 'vitest';
import { LinearScaleState } from './LinearScaleState.svelte';
import { LogScaleState } from './LogScaleState.svelte';
import { SymlogScaleState } from './SymlogScaleState.svelte';
import { TimeScaleState } from './TimeScaleState.svelte';

/**
 * An axis's tickFormat, passed to its scale by whoever formats for the chart
 * (the axis, its margin label, its tooltip), is applied by every continuous
 * scale type, to its ticks and to one value: decided once, in
 * LinearScaleState, so a scale type cannot leave it out. The scale keeps no
 * format of its own: charts sharing it may each format it their own way.
 */
const MINUS = '−';

function onScreen<T extends LinearScaleState>(scale: T, lo: number, hi: number): T {
	scale.entered = true;
	scale.domain.set([lo, hi], { instant: true });
	return scale;
}

function year2024(): TimeScaleState {
	const s = new TimeScaleState('t', [0, 1], 'time', [1, 1e12], {}, null);
	s.entered = true;
	s.addDatetimeExtent([new Date(Date.UTC(2024, 0, 1)), new Date(Date.UTC(2025, 0, 1))], 'm', {
		instant: true
	});
	return s;
}

describe('a format string', () => {
	it('on a linear axis: ticks and one value (the control)', () => {
		const s = onScreen(new LinearScaleState('x', [0, 200]), 0, 200);
		expect(s.tickFormat(undefined, '$,.0f')(150)).toBe('$150');
		expect(s.formatValue(1234, '$,.0f')).toBe('$1,234');
	});

	it('on a log axis: ticks thinned as d3 does, one value always shown', () => {
		const s = onScreen(new LogScaleState('x', [1, 100000]), 1, 100000);
		const tick = s.tickFormat(undefined, '$,.0f');
		expect(tick(1000)).toBe('$1,000');
		expect(tick(10000)).toBe('$10,000');
		expect(s.formatValue(3000, '$,.0f')).toBe('$3,000');
	});

	it("on a symlog axis: the sign is the value's, zero too", () => {
		const s = onScreen(new SymlogScaleState('x', [-100000, 100000]), -100000, 100000);
		const tick = s.tickFormat(undefined, '+,.0f');
		expect(tick(1000)).toBe('+1,000');
		expect(tick(-1000)).toBe(`${MINUS}1,000`);
		expect(tick(0)).toBe('+0');
		expect(s.formatValue(-2500, '+,.0f')).toBe(`${MINUS}2,500`);
	});

	it('on a time axis: a d3 time specifier, ticks and one value', () => {
		const s = year2024();
		const april = (Date.UTC(2024, 3, 12) - s.t0!.getTime()) / 1000;
		expect(s.tickFormat(undefined, '%b %Y')(april)).toBe('Apr 2024');
		expect(s.formatValue(april, '%b %Y')).toBe('Apr 2024');
		expect(s.formatTooltipValue(april, '%b %Y')).toBe('Apr 2024');
	});
});

describe('a format function', () => {
	const unit = (v: unknown) => `${v} u`;

	it('on a log axis: one value too, not only the ticks', () => {
		const s = onScreen(new LogScaleState('x', [1, 1000]), 1, 1000);
		expect(s.tickFormat(undefined, unit)(100)).toBe('100 u');
		expect(s.formatValue(250, unit)).toBe('250 u');
	});

	it('on a time axis: is handed the instant, as a Date', () => {
		const s = year2024();
		const seen: unknown[] = [];
		const format = (d: unknown) => {
			seen.push(d);
			return 'x';
		};
		const at = (Date.UTC(2024, 5, 1) - s.t0!.getTime()) / 1000;
		s.tickFormat(undefined, format)(at);
		s.formatValue(at, format);
		expect(seen).toHaveLength(2);
		for (const d of seen) expect((d as Date).getTime()).toBe(Date.UTC(2024, 5, 1));
	});
});

describe('one scale, two charts formatting it', () => {
	it('each gets its own format, and keeps it, not the last one set', () => {
		const s = onScreen(new LogScaleState('x', [1, 100000]), 1, 100000);
		const unit = (v: unknown) => `${v} u`;
		const dollars = s.tickFormatFor(undefined, '$,.0f');
		const units = s.tickFormatFor(undefined, unit);
		expect(dollars(1000)).toBe('$1,000');
		expect(units(1000)).toBe('1000 u');
		// Asked again, as each chart's axis does every frame: the same formatter.
		expect(s.tickFormatFor(undefined, '$,.0f')).toBe(dollars);
		expect(s.tickFormatFor(undefined, unit)).toBe(units);
		expect(s.formatValue(3000, '$,.0f')).toBe('$3,000');
		expect(s.formatValue(3000)).not.toContain('u');
	});
});

describe('charts sharing a scale, by their axis formats (setAxisFormat)', () => {
	const unit = (v: unknown) => `${v} u`;

	it('a chart with no format of its own reads like the one that set one', () => {
		const s = onScreen(new LogScaleState('x', [1, 100000]), 1, 100000);
		s.setAxisFormat('overview', '$,.0f');
		expect(s.formatValue(3000)).toBe('$3,000');
		expect(s.tickFormatFor()(1000)).toBe('$1,000');
	});

	it('two that disagree each keep theirs, and a third with none reads the default', () => {
		const s = onScreen(new LogScaleState('x', [1, 100000]), 1, 100000);
		s.setAxisFormat('a', '$,.0f');
		s.setAxisFormat('b', unit);
		expect(s.formatValue(3000, '$,.0f')).toBe('$3,000');
		expect(s.formatValue(3000, unit)).toBe('3000 u');
		const plain = s.formatValue(3000);
		expect(plain).not.toContain('$');
		expect(plain).not.toContain('u');
		// Whatever order they set it in.
		const t = onScreen(new LogScaleState('x', [1, 100000]), 1, 100000);
		t.setAxisFormat('b', unit);
		t.setAxisFormat('a', '$,.0f');
		expect(t.formatValue(3000)).toBe(plain);
	});

	it('the format goes with the chart that set it', () => {
		const s = onScreen(new LogScaleState('x', [1, 100000]), 1, 100000);
		const plain = s.formatValue(3000);
		s.setAxisFormat('overview', '$,.0f');
		s.setAxisFormat('overview', null);
		expect(s.formatValue(3000)).toBe(plain);
		// And when one of two that disagreed goes, the other's is shared again.
		s.setAxisFormat('a', '$,.0f');
		s.setAxisFormat('b', unit);
		s.setAxisFormat('b', null);
		expect(s.formatValue(3000)).toBe('$3,000');
	});
});

describe('a symlog axis with no format', () => {
	it('labels an all-negative axis as its magnitudes, not raw numbers', () => {
		const s = onScreen(new SymlogScaleState('x', [-100000, -1]), -100000, -1);
		const tick = s.tickFormat();
		expect(tick(-1000)).toBe(`${MINUS}1k`);
		expect(tick(-10000)).toBe(`${MINUS}10k`);
	});
});
