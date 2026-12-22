import { afterEach, describe, it, expect, vi } from 'vitest';
import { BandScaleState } from './BandScaleState.svelte';
import { categoryFormatter } from './category-format';
import { FieldIdentity } from '$lib/query-engine/categorical-identity';
import { formatDate, formatInstant, formatTimeOfDay } from './format-date';

const DAY = Date.UTC(2024, 2, 1);
const HOUR_US = 3600e6;

describe('a category of a date or a time', () => {
	it('is written in full: the day, and the time when it has one', () => {
		const day = categoryFormatter('DATE')(DAY);
		expect(day).toBe(formatDate(new Date(DAY)));
		expect(day).toMatch(/2024/);
		expect(day).not.toMatch(/:/);
		for (const type of ['TIMESTAMP', 'TIMESTAMP_S', 'TIMESTAMP_NS', 'TIMESTAMP WITH TIME ZONE']) {
			expect(categoryFormatter(type)(DAY + 8.5 * 3600e3)).toMatch(/2024.*8:30/);
		}
		const time = categoryFormatter('TIME')(8.5 * HOUR_US);
		expect(time).toMatch(/8:30/);
		expect(time).not.toMatch(/1970|2024/);
	});

	it('leaves no detail out: two a microsecond apart read apart, before 1970 as well', () => {
		expect(formatInstant(DAY + 15_000)).not.toMatch(/\./);
		expect(formatInstant(DAY + 15_120)).toMatch(/15\.12\b/);
		expect(formatInstant(DAY + 15_000.001)).toMatch(/15\.000001/);
		expect(formatInstant(Date.UTC(1912, 3, 14, 23, 40) + 0.001)).toMatch(/1912.*40:00\.000001/);
		expect(formatTimeOfDay(8.5 * HOUR_US + 1)).toMatch(/30:00\.000001/);
		expect(formatTimeOfDay(8.5 * HOUR_US + 5e6)).toMatch(/30:05/);
	});

	it('is written in the axis’s format: a d3 time specifier, or a function given a Date', () => {
		expect(categoryFormatter('DATE', '%b %d')(DAY)).toBe('Mar 01');
		expect(categoryFormatter('TIME', '%H.%M')(8.5 * HOUR_US)).toBe('08.30');
		const format = vi.fn((d: unknown) => (d as Date).toISOString().slice(0, 10));
		expect(categoryFormatter('TIMESTAMP', format)(DAY)).toBe('2024-03-01');
		expect(format).toHaveBeenCalledWith(new Date(DAY));
	});

	it('never hands NULL or an Other bucket to a format', () => {
		const format = vi.fn(() => 'formatted');
		for (const f of [null, '%Y', format]) {
			expect(categoryFormatter('DATE', f)(null)).toBe('(null)');
			expect(categoryFormatter('DATE', f)('Other')).toBe('Other');
		}
		expect(format).not.toHaveBeenCalled();
	});
});

describe('a category of any other type', () => {
	const warned = () => vi.spyOn(console, 'warn').mockImplementation(() => {});
	afterEach(() => vi.restoreAllMocks());

	it('reads as itself with no format, a year without a comma', () => {
		for (const type of ['VARCHAR', 'INTEGER', 'INTERVAL', null]) {
			expect(categoryFormatter(type)(2021)).toBe('2021');
			expect(categoryFormatter(type)('a')).toBe('a');
			expect(categoryFormatter(type)(true)).toBe('true');
			expect(categoryFormatter(type)(null)).toBe('(null)');
		}
	});

	it('is written by a d3 specifier when it is a number, and text is left alone', () => {
		expect(categoryFormatter('DOUBLE', '.1f')(2.25)).toBe('2.3');
		expect(categoryFormatter('BIGINT', ',d')(2021n)).toBe('2,021');
		expect(categoryFormatter('VARCHAR', '.1f')('2.25')).toBe('2.25');
		expect(categoryFormatter('BOOLEAN', '.1f')(true)).toBe('true');
	});

	it('is handed to a function as it is, but NULL is not', () => {
		const format = vi.fn((v: unknown) => `<${v}>`);
		expect(categoryFormatter('VARCHAR', format)('a')).toBe('<a>');
		expect(categoryFormatter('INTEGER', format)(2021)).toBe('<2021>');
		expect(categoryFormatter('VARCHAR', format)(null)).toBe('(null)');
		expect(format).toHaveBeenCalledTimes(2);
	});

	it('reads as itself under a format for dates, which says so once', () => {
		const warn = warned();
		for (const format of ['%b %d', (d: unknown) => (d as Date).toISOString()]) {
			const write = categoryFormatter('INTEGER', format);
			expect([2020, 2021].map(write)).toEqual(['2020', '2021']);
		}
		expect(warn).toHaveBeenCalledTimes(2);
	});

	it('is not formatted while its type is not known', () => {
		const format = vi.fn(() => 'formatted');
		for (const f of ['.1f', format]) expect(categoryFormatter(null, f)(DAY)).toBe(String(DAY));
		expect(format).not.toHaveBeenCalled();
	});
});

describe('the formatter', () => {
	it('is one per type and format, so labels made with another are known to be stale', () => {
		const a = () => 'a';
		const b = () => 'b';
		expect(categoryFormatter('DATE', '%b')).toBe(categoryFormatter('TIMESTAMP', '%b'));
		expect(categoryFormatter('DATE', a)).toBe(categoryFormatter('DATE', a));
		const all = [
			categoryFormatter(null),
			categoryFormatter('DATE'),
			categoryFormatter('TIME'),
			categoryFormatter('DATE', '%b'),
			categoryFormatter('TIME', '%b'),
			categoryFormatter('DATE', '%Y'),
			categoryFormatter('DATE', a),
			categoryFormatter('DATE', b),
			categoryFormatter('TIME', a),
			categoryFormatter('INTEGER', a),
			categoryFormatter('INTEGER', '%b')
		];
		expect(new Set(all).size).toBe(all.length);
	});
});

describe('an Other bucket on a band axis', () => {
	it('keeps its label, told by its id from a category of that name', () => {
		const identity = new FieldIdentity(['Other', 'a', 'Other', null], 'f');
		identity.reset(['Other', 'a', 'Other', null], [2]);
		identity.type = 'VARCHAR';
		const s = new BandScaleState('f', [], { sourceField: 'f' });
		s.setIdentity(identity);
		const format = (v: unknown) => `<${v}>`;
		const written = identity.values.map((v, id) => s.formatCategory(id, v, format));
		expect(written).toEqual(['<Other>', '<a>', 'Other', '(null)']);
	});
});
