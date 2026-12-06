import { describe, it, expect } from 'vitest';
import { MarkSeries } from './MarkSeries.svelte';

/**
 * The field a mark groups its series by. A colour given as an object (`fill={{
 * field, domain, range }}`) is that field, as a bare one is: read as no series,
 * an area's transitions merged every band into one shape while it travelled.
 */
describe('a mark’s series field', () => {
	const series = (fill: unknown, channel = 'fill') =>
		new MarkSeries(
			() => fill as string | object | null,
			channel,
			() => null as never,
			null as never,
			{} as never
		).selectField;

	it('is a bare field', () => {
		expect(series('level')).toBe('level');
	});

	it('is an object colour’s field', () => {
		expect(series({ field: 'level', domain: ['0', '1–4'], range: ['#eee', '#333'] })).toBe('level');
		expect(series({ field: 'level', scheme: 'blues' })).toBe('level');
	});

	it('is none for a constant colour, or nothing', () => {
		expect(series('steelblue')).toBeNull();
		expect(series(null)).toBeNull();
		expect(series({ scheme: 'blues' })).toBeNull();
	});
});

/**
 * The series column a mark hands its renderer. A renderer takes a column for
 * "this mark groups by a series" and then waits for the series scale to say
 * how many there are; with no series there is no scale, and it waited for
 * good: a line or an area with no series never travelled between results
 * (a smoothing overlay snapped from one period to the next).
 */
describe('a mark’s series column', () => {
	const rows = { data: { length: 5 } };
	const column = (fill: unknown) =>
		new MarkSeries(
			() => fill as string | object | null,
			'fill',
			() => rows as never,
			null as never,
			{} as never
		).data;

	it('is none for a mark with no series: the renderer draws its one series itself', () => {
		expect(column('steelblue')).toBeNull();
		expect(column(null)).toBeNull();
	});
});
