import { describe, it, expect } from 'vitest';
import { hasDateRows, periodStarts, rowsOfSpecifier } from './date-rows';
import { utcFormatter } from './format-date';
import { TimeScaleState } from './TimeScaleState.svelte';

const DAY = 86400;
const HOUR = 3600;
const iso = (starts: number[]) => starts.map((ms) => new Date(ms).toISOString().slice(0, 16));

function axis(): TimeScaleState {
	const s = new TimeScaleState('t', [0, 1], 'time', [1, 1e12], {}, null);
	s.entered = true;
	const extent: [Date, Date] = [new Date('1990-01-01T00:00Z'), new Date('2040-01-01T00:00Z')];
	s.addDatetimeExtent(extent, 'm', { instant: true });
	return s;
}

/** Both rows of the view of `span` seconds from `from`: the ticks, and the periods in view. */
function rows(s: TimeScaleState, from: string, span: number, format: string | null = null) {
	const lo = s.dateToOffset(from)!;
	s.domain.set([lo, lo + span], { instant: true });
	const ticks = s.getTicks(5);
	const { format: write, periods } = s.tickRows(ticks, 5, format);
	const inView = periods.filter((p) => p.end > lo && p.start < lo + span);
	return { first: ticks.map(write), second: inView.map((p) => p.text), periods, ticks, lo };
}

describe('a time axis in two rows', () => {
	it('years alone', () => {
		const { first, periods } = rows(axis(), '2020-02-01T00:00Z', 5 * 365 * DAY);
		expect(first).toEqual(['2021', '2022', '2023', '2024', '2025']);
		expect(periods).toEqual([]);
	});

	it('months over years', () => {
		const { first, second } = rows(axis(), '2023-11-15T00:00Z', 120 * DAY);
		expect(first).toEqual(['Dec', 'Jan', 'Feb', 'Mar']);
		expect(second).toEqual(['2023', '2024']);
	});

	it('days and weeks over months, with no leading zero', () => {
		const { first, second } = rows(axis(), '2024-02-27T12:00Z', 5 * DAY);
		expect(first).toEqual(['28', '29', '1', '2', '3']);
		expect(second).toEqual(['Feb 2024', 'Mar 2024']);
		expect(rows(axis(), '2024-02-20T00:00Z', 35 * DAY).second).toEqual(['Feb 2024', 'Mar 2024']);
	});

	it('times over dates, on a 24-hour clock', () => {
		const hours = rows(axis(), '2024-03-05T10:00Z', 26 * HOUR);
		expect(hours.first).toEqual(['12:00', '18:00', '00:00', '06:00', '12:00']);
		expect(hours.second).toEqual(['Mar 5, 2024', 'Mar 6, 2024']);
		expect(rows(axis(), '2024-03-05T07:00Z', 2 * HOUR).first).toContain('07:30');
	});

	it('seconds, and their fractions', () => {
		expect(rows(axis(), '2024-03-05T08:00Z', 20).first).toContain('08:00:05');
		const { first, second } = rows(axis(), '2024-03-05T08:00:05Z', 2);
		expect(first).toContain('08:00:05.500');
		expect(second).toEqual(['Mar 5, 2024']);
	});

	it('tells every tick from the others by its two rows, at every zoom', () => {
		const s = axis();
		for (let span = 2; span < 40 * 365 * DAY; span *= 1.37) {
			const { first, ticks, periods } = rows(s, '1996-11-23T21:17:03Z', span);
			const both = ticks.map(
				(t, i) => `${first[i]} ${periods.find((p) => t >= p.start && t < p.end)?.text ?? ''}`
			);
			expect(new Set(both).size, `${span} s: ${both}`).toBe(ticks.length);
		}
	});

	it('has a period past each end of the view, and each to the next one’s start', () => {
		const s = axis();
		for (let span = 60; span < 360 * DAY; span *= 1.7) {
			const { periods, lo } = rows(s, '2011-05-09T03:00Z', span);
			expect(periods[0].end).toBeLessThanOrEqual(lo);
			expect(periods.at(-1)!.start).toBeGreaterThan(lo + span);
			for (let i = 1; i < periods.length; i++) expect(periods[i].start).toBe(periods[i - 1].end);
		}
	});
});

describe('an author’s two rows', () => {
	it('say their second line once a period of its own', () => {
		const { first, second } = rows(axis(), '2023-11-15T00:00Z', 120 * DAY, '%B\n%Y');
		expect(first).toEqual(['December', 'January', 'February', 'March']);
		expect(second).toEqual(['2023', '2024']);
		expect(rowsOfSpecifier('%b\n%Y')?.unit).toBe('year');
		expect(rowsOfSpecifier('%d\n%B')?.unit).toBe('month');
		expect(rowsOfSpecifier('%b\nQ%q %Y')?.unit).toBe('quarter');
		expect(rowsOfSpecifier('%H\n%a %-d')?.unit).toBe('day');
		expect(rowsOfSpecifier('%b %Y')).toBeNull();
	});

	it('give way to the automatic two where they would repeat', () => {
		const s = axis();
		const own = rows(s, '2024-04-03T00:00Z', 5 * DAY, '%b\n%Y');
		const automatic = rows(s, '2024-04-03T00:00Z', 5 * DAY);
		expect(own.first).toEqual(automatic.first);
		expect(own.second).toEqual(['Apr 2024']);
	});

	it('are one line anywhere else', () => {
		expect(utcFormatter('%b\n%Y')(new Date('2024-04-03T00:00Z'))).toBe('Apr 2024');
		const s = axis();
		const { lo } = rows(s, '2023-11-15T00:00Z', 120 * DAY, '%b\n%Y');
		expect(s.formatValue(lo, '%b\n%Y')).toBe('Nov 2023');
	});
});

describe('periodStarts', () => {
	it('are the calendar’s', () => {
		const at = (t: string) => Date.parse(t);
		expect(iso(periodStarts(at('2024-02-10T00:00Z'), at('2024-02-20T00:00Z'), 'month'))).toEqual([
			'2024-01-01T00:00',
			'2024-02-01T00:00',
			'2024-03-01T00:00',
			'2024-04-01T00:00'
		]);
		expect(iso(periodStarts(at('2024-05-10T00:00Z'), at('2024-05-20T00:00Z'), 'quarter'))).toEqual([
			'2024-01-01T00:00',
			'2024-04-01T00:00',
			'2024-07-01T00:00',
			'2024-10-01T00:00'
		]);
	});

	it('before 1970, and in the first century', () => {
		const day = periodStarts(
			Date.parse('1969-12-31T12:00Z'),
			Date.parse('1969-12-31T13:00Z'),
			'day'
		);
		expect(iso(day)[1]).toBe('1969-12-31T00:00');
		const year = Date.parse('0050-06-01T00:00Z');
		expect(iso(periodStarts(year, year, 'year'))[1]).toBe('0050-01-01T00:00');
	});

	it('are none where there are too many to label', () => {
		expect(periodStarts(0, 1e12, 'minute')).toEqual([]);
		expect(periodStarts(NaN, NaN, 'day')).toEqual([]);
	});
});

describe('which time axes have two rows', () => {
	const has = (over: Partial<Parameters<typeof hasDateRows>[0]>) =>
		hasDateRows({ rows: undefined, format: null, margin: null, titled: true, ...over });

	it('all but those with one row, or a format of one', () => {
		expect(has({})).toBe(true);
		expect(has({ rows: 1 })).toBe(false);
		expect(has({ format: '%b %Y' })).toBe(false);
		expect(has({ format: () => 'x\ny' })).toBe(false);
		expect(has({ format: '%b\n%Y' })).toBe(true);
	});

	it('and those whose margin was given for one row', () => {
		expect(has({ margin: 35 })).toBe(false);
		expect(has({ margin: 35, titled: false })).toBe(true);
		expect(has({ margin: 47 })).toBe(true);
		expect(has({ margin: 25, titled: false })).toBe(false);
		expect(has({ margin: 25, rows: 2 })).toBe(true);
	});
});
