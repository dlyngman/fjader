import { describe, it, expect } from 'vitest';
import { hasDateRows, rowsOfSpecifier } from './date-rows';
import { utcFormatter } from './format-date';
import { TimeScaleState } from './TimeScaleState.svelte';

const DAY = 86400;
const HOUR = 3600;

function axis(): TimeScaleState {
	const s = new TimeScaleState('t', [0, 1], 'time', [1, 1e12], {}, null);
	s.entered = true;
	const extent: [Date, Date] = [new Date('1990-01-01T00:00Z'), new Date('2040-01-01T00:00Z')];
	s.addDatetimeExtent(extent, 'm', { instant: true });
	return s;
}

/** Both rows of the view of `span` seconds from `from`: the ticks, and the periods, each with its first tick's label. */
function rows(s: TimeScaleState, from: string, span: number, format: string | null = null) {
	const lo = s.dateToOffset(from)!;
	s.domain.set([lo, lo + span], { instant: true });
	const ticks = s.getTicks(5);
	const { format: write, periods } = s.tickRows(ticks, 5, format);
	const first = ticks.map(write);
	const second = periods.map((p) => p.text);
	/** Of those that begin in view, the tick each is under. */
	const under = periods.filter((p) => p.begins).map((p) => first[p.tick]);
	return { first, second, under, periods, ticks, lo };
}

describe('a time axis in two rows', () => {
	it('years alone', () => {
		const { first, periods } = rows(axis(), '2020-02-01T00:00Z', 5 * 365 * DAY);
		expect(first).toEqual(['2021', '2022', '2023', '2024', '2025']);
		expect(periods).toEqual([]);
	});

	it('months over years', () => {
		const { first, second, under } = rows(axis(), '2023-11-15T00:00Z', 120 * DAY);
		expect(first).toEqual(['Dec', 'Jan', 'Feb', 'Mar']);
		expect(under).toEqual(['Jan']);
		expect(second).toEqual(['2023', '2024']);
	});

	it('days and weeks over months, with no leading zero', () => {
		const { first, second } = rows(axis(), '2024-02-27T12:00Z', 5 * DAY);
		expect(first).toEqual(['28', '29', '1', '2', '3']);
		expect(second).toEqual(['Feb 2024', 'Mar 2024']);
		// Weeks: March under its first tick, not at March 1, where there is none.
		const weeks = rows(axis(), '2024-02-20T00:00Z', 35 * DAY);
		expect(weeks.second).toEqual(['Feb 2024', 'Mar 2024']);
		expect(weeks.under).toEqual(['3']);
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
				(_, i) => `${first[i]} ${periods.findLast((p) => p.tick <= i)?.text ?? ''}`
			);
			expect(new Set(both).size, `${span} s: ${both}`).toBe(ticks.length);
		}
	});

	it('begins a period at its first tick and no other, wherever the view is', () => {
		const s = axis();
		const at = (offset: number) => s.offsetToDate(offset)!.toISOString();
		// The view, how far it is panned each time, and what the ticks that begin a period are.
		const views: [number, number, RegExp][] = [
			[540 * DAY, 5 * DAY, /-01-01T00:00/],
			[300 * DAY, 5 * DAY, /-01-01T00:00/],
			[120 * DAY, DAY, /-01-01T00:00/],
			[35 * DAY, DAY / 2, /-0[1-7]T00:00/],
			// Every other day, counted on through the months: the 1st or the 2nd.
			[10 * DAY, DAY / 4, /-0[12]T00:00/],
			[5 * DAY, DAY / 4, /-01T00:00/],
			[36 * HOUR, HOUR / 2, /T00:00/],
			[2 * HOUR, HOUR / 8, /T00:00/]
		];
		for (const [span, by, start] of views) {
			for (let i = 0; i < 400; i++) {
				const from = new Date(Date.UTC(2023, 0, 20) + i * by * 1000).toISOString();
				const { periods, ticks } = rows(s, from, span);
				for (const p of periods) if (p.begins) expect(at(ticks[p.tick]), from).toMatch(start);
			}
		}
	});

	it('has the period before the first one that begins in view, for a pan to bring in', () => {
		const { periods } = rows(axis(), '2024-01-01T00:00Z', 120 * DAY);
		expect(periods).toEqual([
			{ tick: 0, text: '2023', begins: false },
			{ tick: 0, text: '2024', begins: true }
		]);
	});
});

describe('a new time axis', () => {
	it('has a tick at each end, for nearly every range of data', () => {
		let onTicks = 0;
		const ranges = 500;
		for (let i = 0; i < ranges; i++) {
			const from = Date.UTC(2023, 0, 1) + ((i * 7919) % 700) * DAY * 1000 + (i % 24) * HOUR * 1000;
			const span = HOUR * 1000 * (20 * 365 * 24) ** (((i * 104729) % 1000) / 1000);
			const s = new TimeScaleState('t', [0, 1], 'time', [1, 1e12], {}, null);
			s.entered = true;
			s.addDatetimeExtent([new Date(from), new Date(from + span)], 'm', { instant: true });
			const ticks = s.getTicks(5);
			const [min, max] = s.domain.current;
			if (Math.abs(ticks[0] - min) < 1e-3 && Math.abs(ticks.at(-1)! - max) < 1e-3) onTicks++;
		}
		expect(onTicks / ranges).toBeGreaterThan(0.9);
	});
});

describe('an author’s two rows', () => {
	it('say their second line once a period of its own', () => {
		const { first, second } = rows(axis(), '2023-11-15T00:00Z', 120 * DAY, '%B\n%Y');
		expect(first).toEqual(['December', 'January', 'February', 'March']);
		expect(second).toEqual(['2023', '2024']);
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
