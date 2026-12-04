/**
 * A window spec's `range`: a span of time over its orderBy column, signed
 * like `frame`, written as a RANGE frame of intervals.
 */

import { describe, it, expect } from 'vitest';
import duckdb from 'duckdb';
import { resolveFieldSpec } from './ExpressionParser';
import type { WindowFieldSpec } from './types';

const sqlOf = (spec: WindowFieldSpec) => String(resolveFieldSpec(spec));
const sumOver = (range: WindowFieldSpec['range']): WindowFieldSpec => ({
	window: 'sum',
	field: 'v',
	orderBy: 't',
	range
});

describe('a window range', () => {
	it.each([
		[['-7 days', 0], 'INTERVAL 7 day PRECEDING AND CURRENT ROW'],
		[['-3 days', '3 days'], 'INTERVAL 3 day PRECEDING AND INTERVAL 3 day FOLLOWING'],
		[['-14 days', '-7 days'], 'INTERVAL 14 day PRECEDING AND INTERVAL 7 day PRECEDING'],
		[[0, '+1 month'], 'CURRENT ROW AND INTERVAL 1 month FOLLOWING'],
		[[null, 0], 'UNBOUNDED PRECEDING AND CURRENT ROW'],
		[['-1 year', null], 'INTERVAL 1 year PRECEDING AND UNBOUNDED FOLLOWING'],
		[['-2 weeks', '0 days'], 'INTERVAL 14 day PRECEDING AND CURRENT ROW'],
		[['-90 Minutes', '-1 second'], 'INTERVAL 90 minute PRECEDING AND INTERVAL 1 second PRECEDING'],
		[['-6 hour', 0], 'INTERVAL 6 hour PRECEDING AND CURRENT ROW']
	] as [WindowFieldSpec['range'], string][])('%j is RANGE BETWEEN %s', (range, frame) => {
		expect(sqlOf(sumOver(range))).toBe(`sum("v") OVER (ORDER BY "t" RANGE BETWEEN ${frame})`);
	});

	it('keeps its partition', () => {
		expect(sqlOf({ ...sumOver(['-7 days', 0]), partitionBy: 'g' })).toBe(
			'sum("v") OVER (PARTITION BY "g" ORDER BY "t" RANGE BETWEEN INTERVAL 7 day PRECEDING AND CURRENT ROW)'
		);
	});

	it('leaves frame as it was', () => {
		expect(sqlOf({ window: 'sum', field: 'v', orderBy: 't', frame: [-6, 0] })).toBe(
			'sum("v") OVER (ORDER BY "t" ROWS BETWEEN 6 PRECEDING AND CURRENT ROW)'
		);
	});

	it.each([
		[{ ...sumOver(['-7 days', 0]), frame: [-6, 0] }, /one of frame .* and range/],
		[{ window: 'sum', field: 'v', range: ['-7 days', 0] }, /needs orderBy/],
		[sumOver(['-7 days'] as never), /\[start, end\]/],
		[sumOver([-7, 0] as never), /-7 is not a duration.*use frame/],
		[sumOver(['-7', 0]), /"-7" is not a duration/],
		[sumOver(['seven days', 0]), /"seven days" is not a duration/],
		[sumOver(['-1.5 days', 0]), /"-1.5 days" is not a duration/],
		[sumOver(['-7 fortnights', 0]), /unknown unit "fortnights".*second, minute, hour, day, week/],
		[sumOver(['3 days', 0]), /starts after it ends/],
		[sumOver(['-3 days', '-7 days']), /starts after it ends/],
		[sumOver(['-1 hour', '-2 days']), /starts after it ends/],
		[sumOver(['1 month', '-1 day']), /starts after it ends/],
		[sumOver([0, '-1 year']), /starts after it ends/]
	] as [WindowFieldSpec, RegExp][])('refuses %j', (spec, message) => {
		expect(() => resolveFieldSpec(spec)).toThrow(message);
	});

	it('leaves a month against days of the same sign to the database', () => {
		// 31 days or 28: not this parser's to say which is longer.
		expect(() => resolveFieldSpec(sumOver(['-1 month', '-30 days']))).not.toThrow();
	});

	it('runs in DuckDB, every bound kind', async () => {
		const db = new duckdb.Database(':memory:');
		const all = (q: string) =>
			new Promise<Record<string, unknown>[]>((res, rej) =>
				db.all(q, (e: Error | null, rows: Record<string, unknown>[]) => (e ? rej(e) : res(rows)))
			);
		// One row a day, days 3 and 4 missing.
		await all(`
			CREATE TABLE d AS SELECT DATE '2024-01-01' + INTERVAL (i) DAY AS t, 1.0 AS v
			FROM range(10) r(i) WHERE i NOT IN (3, 4)`);
		const ranges: WindowFieldSpec['range'][] = [
			['-2 days', 0],
			['-1 day', '1 day'],
			['-4 days', '-2 days'],
			[0, '+1 month'],
			[null, 0],
			['-1 year', null],
			['-1 week', 0]
		];
		const select = ranges.map((range, i) => `${sqlOf(sumOver(range))} AS r${i}`).join(', ');
		const rows = await all(`SELECT ${select} FROM d ORDER BY t`);
		db.close();
		const column = (i: number) =>
			rows.map((row) => (row[`r${i}`] == null ? null : Number(row[`r${i}`])));
		// The rows are days 0, 1, 2, 5, 6, 7, 8, 9: each value counts the days
		// with a row in its span, both ends included.
		expect(column(0)).toEqual([1, 2, 3, 1, 2, 3, 3, 3]);
		expect(column(1)).toEqual([2, 3, 2, 2, 3, 3, 3, 2]);
		// Lagged: no row in the span of the first two days.
		expect(column(2)).toEqual([null, null, 1, 2, 1, 1, 2, 3]);
		expect(column(3)).toEqual([8, 7, 6, 5, 4, 3, 2, 1]);
		expect(column(4)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
		expect(column(5)).toEqual([8, 8, 8, 8, 8, 8, 8, 8]);
		// A week back: eight days, both ends included.
		expect(column(6)).toEqual([1, 2, 3, 4, 5, 6, 6, 6]);
	});
});
