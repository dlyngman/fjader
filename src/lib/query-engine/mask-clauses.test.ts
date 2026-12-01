import { describe, it, expect } from 'vitest';
import { f32AtLeast, f32AtMost, isMaskable, maskIntervals, predicateSql } from './mask-clauses';
import type { Clause } from './CrossfilterSelection.svelte';

/**
 * A brush clause becomes intervals the GPU evaluates, with bounds rounded
 * inwards so an f32 value passes on the GPU exactly when it passes in SQL.
 */

const numeric = () => true;
const range = (schema: Record<string, unknown>, over: Partial<Clause> = {}): Clause => ({
	predicate: 'p',
	value: null,
	schema: { kind: 'range', ...schema },
	...over
});

describe('bounds rounded inwards', () => {
	it('keeps a bound that is an f32', () => {
		for (const v of [0, 1, -1, 0.5, 16777216, -3.25]) {
			expect(f32AtLeast(v)).toBe(v);
			expect(f32AtMost(v)).toBe(v);
		}
	});

	it('takes the f32 above for a lower bound, the one below for an upper', () => {
		for (const v of [0.1, -0.1, 12.37, -12.37, 1e-30, -1e-30, 123456789.123, -123456789.123]) {
			const up = f32AtLeast(v);
			const down = f32AtMost(v);
			expect(up).toBeGreaterThanOrEqual(v);
			expect(down).toBeLessThanOrEqual(v);
			// Neighbours: both are f32, and no f32 lies between them.
			expect(Math.fround(up)).toBe(up);
			expect(Math.fround(down)).toBe(down);
			expect(up).toBeGreaterThan(down);
			expect(Math.fround((up + down) / 2) === up || Math.fround((up + down) / 2) === down).toBe(
				true
			);
		}
	});

	it('makes an f32 value pass exactly when it passes against the double', () => {
		// The f32 values around 0.1, against the bound 0.1 (not an f32).
		const below = f32AtMost(0.1);
		const above = f32AtLeast(0.1);
		for (const v of [below, above]) {
			expect(v >= f32AtLeast(0.1)).toBe(v >= 0.1);
			expect(v <= f32AtMost(0.1)).toBe(v <= 0.1);
		}
	});
});

describe('maskIntervals', () => {
	it('is one interval for a 1D brush', () => {
		const got = maskIntervals('brush', range({ column: 'delay', values: [5, 10] }), numeric);
		expect(got).toEqual([{ id: 'brush', column: 'delay', lo: 5, hi: 10 }]);
	});

	it('is two for a 2D brush, named by axis', () => {
		const got = maskIntervals(
			'rect',
			range({ xColumn: 'delay', xValues: [0, 1], yColumn: 'distance', yValues: [2, 3] }),
			numeric
		);
		expect(got).toEqual([
			{ id: 'rect/x', column: 'delay', lo: 0, hi: 1 },
			{ id: 'rect/y', column: 'distance', lo: 2, hi: 3 }
		]);
	});

	it('rounds the bounds inwards', () => {
		const [got] = maskIntervals('b', range({ column: 'x', values: [0.1, 0.7] }), numeric)!;
		expect(got.lo).toBe(f32AtLeast(0.1));
		expect(got.hi).toBe(f32AtMost(0.7));
		expect(got.lo).toBeGreaterThan(0.1);
		expect(got.hi).toBeLessThan(0.7);
	});

	it.each<[string, Clause]>([
		[
			'a category set',
			range({ column: 'c', values: ['a'] }, { categorical: { key: 'c', values: new Set(['a']) } })
		],
		[
			'a bin',
			{ predicate: 'p', value: null, schema: { kind: 'bin', column: 'x', values: [0, 1] } }
		],
		['a clause with no schema', { predicate: 'p', value: null }],
		[
			'a column that is an expression node',
			range({ column: { toString: () => 'a + b' }, values: [0, 1] })
		],
		['bounds that are not numbers', range({ column: 'x', values: ['2024-01-01', '2024-02-01'] })],
		['no bounds', range({ column: 'x', values: [] })],
		['an infinite bound', range({ column: 'x', values: [0, Infinity] })],
		[
			'a 2D brush with one axis missing',
			range({ xColumn: 'x', xValues: [0, 1], yColumn: null, yValues: [0, 1] })
		]
	])('is null for %s', (_name, clause) => {
		expect(maskIntervals('s', clause, numeric)).toBeNull();
		expect(isMaskable(clause, numeric)).toBe(false);
	});

	it('isMaskable says the same without building the intervals', () => {
		const one = range({ column: 'delay', values: [5, 10] });
		const two = range({ xColumn: 'a', xValues: [0, 1], yColumn: 'when', yValues: [2, 3] });
		expect(isMaskable(one, numeric)).toBe(true);
		expect(isMaskable(two, numeric)).toBe(true);
		expect(isMaskable(two, (c) => c !== 'when')).toBe(false);
		expect(isMaskable(one, () => false)).toBe(false);
	});

	it("a set of one field's categories is maskable when its ids can be tested", () => {
		const set = range({}, { categorical: { key: 'carrier', values: new Set(['AA', 'DL']) } });
		const asked: [string, unknown[]][] = [];
		const yes = (key: string, values: ReadonlySet<unknown>) => (
			asked.push([key, [...values]]),
			true
		);
		expect(isMaskable(set, numeric, yes)).toBe(true);
		expect(asked).toEqual([['carrier', ['AA', 'DL']]]);
		// A field of another table, a dim not registered, an Other bucket: the database's.
		expect(isMaskable(set, numeric, () => false)).toBe(false);
		// And with nobody to say: the database's.
		expect(isMaskable(set, numeric)).toBe(false);
		// It is not an interval, whatever its schema says.
		expect(maskIntervals('s', set, numeric)).toBeNull();
	});

	it('is null when a column is not a number in the table', () => {
		const clause = range({ xColumn: 'x', xValues: [0, 1], yColumn: 'when', yValues: [0, 1] });
		expect(maskIntervals('s', clause, (c) => c !== 'when')).toBeNull();
	});
});

describe('predicateSql', () => {
	it("is the clause's predicate as text, made once a clause", () => {
		let made = 0;
		const node = { toString: () => (made++, '"when" BETWEEN 1 AND 2') };
		const clause = { predicate: node, value: null } as unknown as Clause;
		expect(predicateSql(clause)).toBe('"when" BETWEEN 1 AND 2');
		expect(predicateSql(clause)).toBe('"when" BETWEEN 1 AND 2');
		expect(made).toBe(1);
	});

	it('takes a string and a boolean as they are', () => {
		expect(predicateSql({ predicate: "a = 'x'", value: null })).toBe("a = 'x'");
		expect(predicateSql({ predicate: true, value: null })).toBe('true');
	});
});
