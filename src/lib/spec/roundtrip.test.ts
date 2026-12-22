/**
 * What export writes for a channel, a tip or a transform, read back in, is
 * what the mark had: Copy spec must not change what a chart computes.
 */

import { describe, it, expect } from 'vitest';
import {
	add,
	AggregateNode,
	avg,
	column,
	count,
	literal,
	max,
	median,
	min,
	mul,
	sql,
	sum
} from '@uwdata/mosaic-sql';
import { bin, isBinExpression } from '$lib/sql/bin';
import { quantile } from '$lib/sql/quantile';
import { channelExprKind } from '$lib/sql/expression-utils';
import type { ChartConfig, MarkEntry } from '$lib/config/ChartConfig.svelte';
import { kde, normalize } from '$lib/transforms';
import { fieldRefToSpec, resolveFieldSpec, resolveTipSpec, tipToSpec } from './ExpressionParser';
import { entryToMarkSpec } from './export';
import { parseTransforms } from './TransformParser';
import type { TransformSpec } from './types';

/** A channel's value through export and back, by way of JSON as the clipboard is. */
const roundTrip = (value: unknown) =>
	resolveFieldSpec(JSON.parse(JSON.stringify(fieldRefToSpec(value))));

describe('a channel through export and back', () => {
	it.each([
		['count()', count()],
		['sum of a column', sum('v')],
		['avg of a column', avg('v')],
		['min', min('v')],
		['max', max('v')],
		['median', median('v')],
		['a quantile', quantile('v', 0.25)],
		['a quantile of a column with a comma', quantile('v, w', 0.9)],
		['a quantile of an expression', quantile(mul(column('a'), column('b')), 0.5)],
		['an aggregate of an expression', sum(mul(column('a'), column('b')))],
		['count DISTINCT', count('u').distinct()],
		['an aggregate with a FILTER', sum('v').where(sql`"k" > 3`)],
		['an expression of aggregates', add(sum('a'), 10)],
		['a column whose name has a parenthesis', sum('rate (%)')],
		['a row expression', sql`EXTRACT(HOUR FROM "ts")`]
	])('%s is the same SQL', (_name, expr) => {
		const back = roundTrip(expr);
		expect(String(back)).toBe(String(expr));
		// An expression, not a string: a string is read as a column's name.
		expect(typeof back).toBe('object');
	});

	it('a plain aggregate keeps its shorthand, and anything more is written as SQL', () => {
		expect(fieldRefToSpec(sum('v'))).toBe('sum(v)');
		expect(fieldRefToSpec(count())).toBe('count()');
		expect(fieldRefToSpec(quantile('v', 0.25))).toBe('quantile(v, 0.25)');
		expect(fieldRefToSpec(quantile('rate (%)', 0.25))).toEqual({
			aggregate: 'quantile',
			field: 'rate (%)',
			p: 0.25
		});
		expect(fieldRefToSpec(count('u').distinct())).toEqual({ sql: 'count(DISTINCT "u")' });
		expect(fieldRefToSpec(sum('rate (%)'))).toEqual({ aggregate: 'sum', field: 'rate (%)' });
	});

	it('a quantile_cont that quantile() would not write goes as SQL', () => {
		const descending = new AggregateNode('quantile_cont', [column('v'), literal(-0.25)]);
		expect(fieldRefToSpec(descending)).toEqual({ sql: String(descending) });
		expect(String(roundTrip(descending))).toBe(String(descending));
	});

	it('an aggregate written as SQL is still read as an aggregate', () => {
		expect(channelExprKind(roundTrip(sum(mul(column('a'), column('b')))))).toBe('aggregate');
	});

	it('a column stays a column, by name', () => {
		expect(fieldRefToSpec('v')).toBe('v');
		expect(fieldRefToSpec(column('v'))).toBe('v');
	});

	it.each([
		['its step count', { steps: 30 }],
		['a fixed step', { step: 5 }],
		['an interval', { interval: 'day' }],
		['an interval and its step', { interval: 'hour', step: 6 }],
		['nothing', {}]
	])('a bin keeps %s', (_name, options) => {
		const back = roundTrip(bin('x', options as never));
		expect(isBinExpression(back)).toBe(true);
		if (!isBinExpression(back)) return;
		expect(back.field).toBe('x');
		expect(back.options).toEqual(options);
	});
});

describe('a tip through export and back', () => {
	const tipRoundTrip = (entry: unknown) =>
		resolveTipSpec(JSON.parse(JSON.stringify(tipToSpec(entry))));

	it('a field, and every field, stay as they are', () => {
		expect(tipRoundTrip('species')).toBe('species');
		expect(tipRoundTrip('*')).toBe('*');
	});

	it('an aggregate stays that aggregate', () => {
		expect(String(tipRoundTrip(min('v')))).toBe(String(min('v')));
		expect(String(tipRoundTrip(count('u').distinct()))).toBe(String(count('u').distinct()));
	});

	it('a labelled entry keeps its value and its label', () => {
		const labelled = tipRoundTrip({ value: max('v'), label: 'Peak' }) as {
			value: unknown;
			label: string;
		};
		expect(labelled.label).toBe('Peak');
		expect(String(labelled.value)).toBe(String(max('v')));
		expect(tipRoundTrip({ value: 'month_start', label: 'Month' })).toEqual({
			value: 'month_start',
			label: 'Month'
		});
	});
});

describe('a transform through export and back', () => {
	it('normalize keeps the channel it divides', () => {
		const spec = JSON.parse(JSON.stringify(normalize({ by: 'y2' }).spec)) as TransformSpec;
		expect(spec).toEqual({ transform: 'normalize', by: 'y2' });
		expect(parseTransforms([spec])[0].spec).toEqual({ transform: 'normalize', by: 'y2' });
	});
});

describe('stack through export', () => {
	const config = { getParam: (_id: string, _key: string, base: unknown) => base };
	const exported = (stack: boolean | undefined) =>
		entryToMarkSpec(
			{
				id: 'a',
				markType: 'areay',
				table: 't',
				x: 'v',
				y: 'n',
				stack,
				transforms: [kde()]
			} as never as MarkEntry,
			config as never as ChartConfig
		) as { stack?: boolean; transforms?: TransformSpec[] };

	it('is written where it was given, and not otherwise', () => {
		expect(exported(false).stack).toBe(false);
		expect(exported(true).stack).toBe(true);
		expect(exported(undefined)).not.toHaveProperty('stack');
	});

	it('leaves no stack in the transforms that the mark did not have', () => {
		expect(exported(true).transforms).toEqual([{ transform: 'kde' }]);
	});
});
