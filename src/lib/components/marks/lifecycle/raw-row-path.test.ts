import { describe, it, expect } from 'vitest';
import { maxResidentRows, rawRowPath, type RawRowFacts } from './raw-row-path';

/**
 * A mark draws its table's rows from resident columns only when every
 * condition holds; otherwise it stays a query result, and says why.
 */

const scatter = (over: Partial<RawRowFacts> = {}): RawRowFacts => ({
	aggregated: false,
	grouped: false,
	windowed: false,
	sqlTransforms: false,
	jsTransforms: false,
	limited: false,
	filteredBySelection: false,
	channels: { x: '"bill_length"', y: '"bill_depth" * 2', fill: '"species"' },
	xScaleType: 'linear',
	yScaleType: 'log',
	table: { ok: true, rows: 344 },
	maxRows: 1 << 20,
	...over
});

const why = (over: Partial<RawRowFacts>) => {
	const path = rawRowPath(scatter(over));
	return path.ok === false ? path.why : null;
};

describe('rawRowPath', () => {
	it('takes a plain scatter, with its row count', () => {
		expect(rawRowPath(scatter())).toEqual({ ok: true, rows: 344 });
	});

	it('takes a mark whose channels are all constants', () => {
		expect(rawRowPath(scatter({ channels: {} })).ok).toBe(true);
	});

	it.each<[string, Partial<RawRowFacts>, RegExp]>([
		['an aggregate', { aggregated: true }, /aggregates/],
		['a group', { grouped: true }, /aggregates/],
		['a window', { windowed: true }, /window/],
		['a SQL transform or a sort', { sqlTransforms: true }, /transform or a sort/],
		['a JS transform', { jsTransforms: true }, /JS transform/],
		['a limit', { limited: true }, /limit/],
		['a band x axis', { xScaleType: 'band' }, /band axis/],
		['a point y axis', { yScaleType: 'point' }, /band axis/],
		['a filtering selection', { filteredBySelection: true }, /selection filters/],
		[
			'a subquery in a channel',
			{ channels: { x: '(SELECT max(v) FROM t)' } },
			/x channel is not one row/
		],
		[
			'a window in a channel',
			{ channels: { y: 'sum("v") OVER (ORDER BY "d")' } },
			/y channel is not one row/
		]
	])('refuses %s, and says so', (_name, over, reason) => {
		expect(why(over)).toMatch(reason);
	});

	it.each([
		['time', { xScaleType: 'time' }],
		['utc', { yScaleType: 'utc' }]
	])('takes a %s axis: its column counts from an origin near the view', (_name, over) => {
		expect(why(over)).toBeNull();
	});

	it("refuses a table that cannot be resident, with the table's reason", () => {
		expect(why({ table: { ok: false, why: '"v" has no rowid' } })).toBe('"v" has no rowid');
	});

	it('refuses more rows than a buffer holds, and takes exactly that many', () => {
		expect(why({ table: { ok: true, rows: 101 }, maxRows: 100 })).toMatch(/101 rows/);
		expect(rawRowPath(scatter({ table: { ok: true, rows: 100 }, maxRows: 100 })).ok).toBe(true);
	});

	it('does not mistake a column name for a subquery or a window', () => {
		expect(rawRowPath(scatter({ channels: { x: '"selected"', y: '"overlap" (1)' } })).ok).toBe(
			true
		);
	});

	it('takes an empty table', () => {
		expect(rawRowPath(scatter({ table: { ok: true, rows: 0 } }))).toEqual({ ok: true, rows: 0 });
	});
});

describe('maxResidentRows', () => {
	it('is the smaller of the two limits, in f32 rows', () => {
		expect(
			maxResidentRows({ maxBufferSize: 268435456, maxStorageBufferBindingSize: 134217728 })
		).toBe(33554432);
	});
});
