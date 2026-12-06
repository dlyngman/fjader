import { describe, it, expect } from 'vitest';
import {
	column,
	sum,
	avg,
	sql,
	frameRows,
	preceding,
	following,
	count,
	isAggregateExpression,
	isNode,
	type ExprNode
} from '@uwdata/mosaic-sql';
import {
	channelExprKind,
	isChannelRecipe,
	isComputedChannel,
	isWindowExpression,
	isVerbatimWindowExpression
} from './expression-utils';
import { bin } from './bin';
import { RollingAvgNode } from './rolling-avg';

// A structured window node, the shape the query engine can analyze.
// Matches the helper in sufficient-statistics.test.ts.
function windowExpr(agg: ExprNode, orderCol: string): ExprNode {
	return (agg as unknown as { orderby: (c: unknown) => { frame: (f: unknown) => ExprNode } })
		.orderby(column(orderCol))
		.frame(frameRows([preceding(3), following(3)]));
}

describe('isWindowExpression', () => {
	it('is true for a structured window node', () => {
		expect(isWindowExpression(windowExpr(sum(column('v')), 'date'))).toBe(true);
	});

	it('is false for plain columns and aggregates', () => {
		expect(isWindowExpression(column('species'))).toBe(false);
		expect(isWindowExpression(sum(column('v')))).toBe(false);
	});

	it('is false for a verbatim fragment containing a window', () => {
		// The gap this whole module exists to close: a tagged fragment is not a
		// WINDOW node, so type-based detection cannot see the window inside it.
		expect(isWindowExpression(sql`SUM(${column('v')}) OVER (PARTITION BY ${column('g')})`)).toBe(
			false
		);
	});
});

describe('isVerbatimWindowExpression', () => {
	it('detects a window inside a verbatim fragment', () => {
		const frag = sql`SUM(${column('v')}) OVER (PARTITION BY ${column('g')})`;
		expect(isVerbatimWindowExpression(frag)).toBe(true);
	});

	it('detects a window inside a FILTER + OVER fragment (the stack transform shape)', () => {
		const notNaN = sql`NOT isnan(${column('v')})`;
		const frag = sql`SUM(${column('v')}) FILTER (WHERE ${notNaN}) OVER (PARTITION BY ${column('g')} ORDER BY ${column('s')})`;
		expect(isVerbatimWindowExpression(frag)).toBe(true);
	});

	it('detects a window nested inside a wrapping fragment', () => {
		const cumulative = sql`SUM(${column('v')}) OVER (PARTITION BY ${column('g')})`;
		const wrapped = sql`CASE WHEN TRUE THEN ${cumulative} ELSE 'NaN'::REAL END`;
		expect(isVerbatimWindowExpression(wrapped)).toBe(true);
	});

	it('is false for verbatim fragments with no window', () => {
		expect(isVerbatimWindowExpression(sql`${column('a')} + ${column('b')}`)).toBe(false);
		expect(isVerbatimWindowExpression(sql`SUM(${column('v')})`)).toBe(false);
		expect(isVerbatimWindowExpression(sql`CASE WHEN ${column('a')} > 0 THEN 1 ELSE 0 END`)).toBe(
			false
		);
	});

	it('is false for structured nodes, including real window nodes', () => {
		// Structured windows have their own branch upstream; this predicate is
		// only about fragments the analyzer cannot see into.
		expect(isVerbatimWindowExpression(windowExpr(avg(column('v')), 'date'))).toBe(false);
		expect(isVerbatimWindowExpression(column('species'))).toBe(false);
		expect(isVerbatimWindowExpression(sum(column('v')))).toBe(false);
	});

	it('is false for non-nodes', () => {
		expect(isVerbatimWindowExpression(null)).toBe(false);
		expect(isVerbatimWindowExpression(undefined)).toBe(false);
		expect(isVerbatimWindowExpression('SUM(x) OVER ()')).toBe(false);
		expect(isVerbatimWindowExpression(42)).toBe(false);
	});

	it('ignores window text that only appears inside a scalar subquery', () => {
		// Mirrors mosaic's walker, which strips subquery content before testing.
		const frag = sql`${column('a')} + (SELECT SUM(x) OVER (PARTITION BY y) FROM t)`;
		expect(isVerbatimWindowExpression(frag)).toBe(false);
	});
});

describe('the conflation this guard exists to break', () => {
	it('mosaic reports the same aggregate flag for a plain column and a verbatim window', () => {
		// This is the whole problem: 0 means both "provably a dimension" and
		// "stopped early on something I do not understand". Callers that read 0
		// as "pure dimension" put a window into GROUP BY.
		const plain = column('species');
		const verbatimWindow = sql`SUM(${column('v')}) OVER (PARTITION BY ${column('g')})`;

		expect(isAggregateExpression(plain as ExprNode)).toBe(0);
		expect(isAggregateExpression(verbatimWindow as unknown as ExprNode)).toBe(0);

		// The new predicate is what separates them.
		expect(isVerbatimWindowExpression(plain)).toBe(false);
		expect(isVerbatimWindowExpression(verbatimWindow)).toBe(true);
	});
});

describe('channelExprKind', () => {
	const rolling = new RollingAvgNode('mass', 'day', 'species', 2);

	it('names a column, by name or as a plain reference', () => {
		expect(channelExprKind('species')).toBe('column');
		expect(channelExprKind(column('species'))).toBe('column');
	});

	it('names any other row-level expression', () => {
		expect(channelExprKind(sql`upper(${column('species')})`)).toBe('expression');
		expect(channelExprKind(sql`CASE WHEN mass < 3700 THEN 'Light' ELSE 'Heavy' END`)).toBe(
			'expression'
		);
	});

	it('names an aggregate, and an expression over aggregates', () => {
		expect(channelExprKind(count())).toBe('aggregate');
		expect(channelExprKind(sql`${sum('a')} / ${sum('b')}`)).toBe('aggregate');
	});

	it('names a window, over an aggregate too, and a verbatim fragment holding one', () => {
		expect(channelExprKind(avg('mass').orderby('day'))).toBe('window');
		expect(channelExprKind(sql`sum(x) OVER (ORDER BY day)`)).toBe('window');
	});

	it('asks a recipe what it becomes: neither is a Mosaic node', () => {
		expect(isNode(bin('mass'))).toBe(false);
		expect(isNode(rolling)).toBe(false);
		expect(channelExprKind(bin('mass'))).toBe('bin');
		expect(channelExprKind(rolling)).toBe('window');
		// What a recipe becomes is what it said.
		expect(channelExprKind(rolling.resolve())).toBe('window');
	});

	it('takes any object that says what it becomes for a recipe, and no node', () => {
		expect(isChannelRecipe({ resolvesTo: 'window' })).toBe(true);
		expect(isChannelRecipe({ resolvesTo: 'table' })).toBe(false);
		expect(isChannelRecipe(Object.assign(column('a'), { resolvesTo: 'bin' }))).toBe(false);
	});

	it('is null for what is no expression', () => {
		for (const value of [null, undefined, 3, true, [1, 2], { field: 'species', scheme: 'set1' }]) {
			expect(channelExprKind(value)).toBeNull();
		}
	});

	it('says which are computed from many rows', () => {
		expect(isComputedChannel(count())).toBe(true);
		expect(isComputedChannel(rolling)).toBe(true);
		expect(isComputedChannel(bin('mass'))).toBe(false);
		expect(isComputedChannel('species')).toBe(false);
		expect(isComputedChannel(3)).toBe(false);
	});
});
