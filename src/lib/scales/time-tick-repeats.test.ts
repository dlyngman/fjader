import { describe, it, expect, vi } from 'vitest';
import { TimeScaleState } from './TimeScaleState.svelte';

/**
 * A time axis is written in its tickFormat's specifier while that tells its
 * ticks apart, and in d3's own format where two would read alike; a value under
 * the pointer goes with the ticks.
 */
const DAY = 86400;
const HOUR = 3600;
const utc = (...at: [number, number, number?, number?]) =>
	Date.UTC(at[0], at[1], at[2] ?? 1, at[3] ?? 0);

function axis(from = utc(2020, 0), to = utc(2030, 0)): TimeScaleState {
	const s = new TimeScaleState('t', [0, 1], 'time', [1, 1e12], {}, null);
	s.entered = true;
	s.addDatetimeExtent([new Date(from), new Date(to)], 'm', { instant: true });
	return s;
}
const at = (s: TimeScaleState, ms: number) => s.dateToOffset(ms)!;
function zoom(s: TimeScaleState, from: number, span: number): TimeScaleState {
	const lo = at(s, from);
	s.domain.set([lo, lo + span], { instant: true });
	return s;
}
const labels = (s: TimeScaleState, format: string | null, count = 5) =>
	s.getTicks(count).map(s.tickFormatFor(count, format));
const repeats = (all: string[]) => all.length - new Set(all).size;

describe('%b %Y, zoomed in', () => {
	it('months as the author wrote them; days as d3 does, and back', () => {
		const s = zoom(axis(), utc(2024, 0), 150 * DAY);
		expect(labels(s, '%b %Y')).toContain('Apr 2024');
		zoom(s, utc(2024, 3, 3), 10 * DAY);
		expect(labels(s, '%b %Y')).toEqual(labels(s, null));
		zoom(s, utc(2024, 0), 150 * DAY);
		expect(labels(s, '%b %Y')).toContain('Apr 2024');
	});

	it('a value under the pointer goes with the ticks', () => {
		const s = zoom(axis(), utc(2024, 0), 150 * DAY);
		const day = at(s, utc(2024, 3, 12));
		expect(s.formatValue(day, '%b %Y')).toBe('Apr 2024');
		zoom(s, utc(2024, 3, 3), 10 * DAY);
		expect(s.formatValue(day, '%b %Y')).toBe(s.formatValue(day));
		expect(s.formatTooltipValue(day, '%b %Y')).toBe(s.formatValue(day));
	});

	it('at a tick count of the axis’s own: the value as its ticks', () => {
		// Four years: %Y tells yearly ticks apart, not the quarters 20 ticks give.
		const s = zoom(axis(), utc(2024, 0), 4 * 365 * DAY);
		const day = at(s, utc(2024, 3, 12));
		expect(repeats(labels(s, '%Y', 4))).toBe(0);
		expect(s.formatValue(day, '%Y')).toBe('2024');
		expect(labels(s, '%Y', 20)).toEqual(labels(s, null, 20));
		expect(s.formatValue(day, '%Y')).toBe(s.formatValue(day));
	});
});

describe('a specifier that comes round again, zoomed out', () => {
	it.each([
		['%H:%M', utc(2024, 3, 3, 6), 12 * HOUR, 3 * DAY],
		['%b %d', utc(2024, 3, 3), 6 * DAY, 5 * 365 * DAY],
		['%b', utc(2024, 0), 300 * DAY, 3 * 365 * DAY]
	])('%s', (format, from, near, far) => {
		const s = zoom(axis(), from, near);
		expect(labels(s, format)).not.toEqual(labels(s, null));
		expect(repeats(labels(s, format))).toBe(0);
		zoom(s, from, far);
		expect(labels(s, format)).toEqual(labels(s, null));
		const value = at(s, utc(2024, 3, 12));
		expect(s.formatValue(value, format)).toBe(s.formatValue(value));
	});
});

describe('between ticks', () => {
	it('fewer than two ticks: the view’s ends decide', () => {
		// One tick asked for, and a view that holds none or one.
		const s = zoom(axis(), utc(2024, 3, 3, 1), 5 * HOUR);
		expect(s.getTicks(1).length).toBeLessThan(2);
		labels(s, '%b %Y', 1);
		const value = at(s, utc(2024, 3, 3, 2));
		expect(s.formatValue(value, '%b %Y')).toBe(s.formatValue(value));
		expect(s.tickFormat(1, '%b %Y')(value)).toBe(s.tickFormat(1)(value));
	});
});

it('no two ticks alike, however far in, at any count', () => {
	const s = axis();
	for (const format of ['%Y', '%b %Y', '%b %d', '%H:%M', '%a']) {
		for (let span = 3000 * DAY; span > 60; span /= 1.9) {
			for (const count of [3, 5, 12]) {
				zoom(s, utc(2024, 2, 28, 5), Math.min(span, 2000 * DAY));
				const all = labels(s, format, count);
				if (repeats(all) > 0) expect(all).toEqual(labels(s, null, count));
			}
		}
	}
});

it('an origin that moved: worked out for the dates it shows now', () => {
	const s = axis(utc(2024, 3), utc(2024, 9));
	s.domain.set([2 * DAY, 12 * DAY], { instant: true });
	const april = at(s, utc(2024, 3, 5));
	expect(s.formatValue(april, '%b %Y')).toBe(s.formatValue(april));
	s.addDatetimeExtent([new Date(utc(2024, 0)), new Date(utc(2024, 9))], 'n', { instant: true });
	zoom(s, utc(2024, 0), 200 * DAY);
	expect(s.formatValue(at(s, utc(2024, 3, 5)), '%b %Y')).toBe('Apr 2024');
});

it('a hover works the ticks out once a view', () => {
	const s = zoom(axis(), utc(2024, 3, 3), 10 * DAY);
	const ticks = vi.spyOn(s as never as { ticksFor: () => number[] }, 'ticksFor');
	for (let i = 0; i < 20; i++) s.formatValue(at(s, utc(2024, 3, 4)) + i * HOUR, '%b %Y');
	expect(ticks).toHaveBeenCalledTimes(1);
});
