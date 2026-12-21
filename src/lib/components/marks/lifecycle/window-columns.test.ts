import { describe, expect, it } from 'vitest';
import { column, count, frameRows, preceding, currentRow, sql, sum } from '@uwdata/mosaic-sql';
import { bin } from '$lib/sql/bin';
import {
	binColumnsOf,
	splitWindowSelect,
	windowColumnChannels
} from '$lib/query-engine/query-builder';
import { rewriteForPreagg } from '$lib/query-engine/sufficient-statistics';

/**
 * A window is written over the table's columns and runs over the mark's
 * grouped rows, which hold only its channels: each column it names is read
 * as the channel that carries it, as it is or binned.
 */
const rolling = (order: string, partition = 'grp') =>
	sum('value')
		.partitionby(partition)
		.orderby(order)
		.frame(frameRows([preceding(167), currentRow()]));

/** The select of a line of a rolling sum over binned time, its bins resolved. */
const binnedSelect = (y: unknown) => ({
	x1: sql`date_trunc('hour', ${column('ts')})`,
	x2: sql`date_trunc('hour', ${column('ts')}) + INTERVAL 1 hour`,
	y,
	stroke: column('grp')
});

describe('binColumnsOf', () => {
	it('is each binned column with the channel of its lower edge', () => {
		const select = { x2: bin('ts', { offset: 1 }), x1: bin('ts'), y: count() };
		expect([...binColumnsOf(select)]).toEqual([['ts', 'x1']]);
	});

	it('is the position where a column is binned onto one channel', () => {
		expect([...binColumnsOf({ x: bin('ts'), y: count() })]).toEqual([['ts', 'x']]);
	});

	it('is a column a channel for each binned axis', () => {
		const select = {
			x1: bin('a'),
			x2: bin('a', { offset: 1 }),
			y1: bin('b'),
			y2: bin('b', { offset: 1 })
		};
		expect([...binColumnsOf(select)]).toEqual([
			['a', 'x1'],
			['b', 'y1']
		]);
	});

	it('is nothing for a mark with no bin, or a bin of an expression', () => {
		expect(binColumnsOf({ x: 'ts', y: count() }).size).toBe(0);
		expect(binColumnsOf({ x1: bin(sql`a + b` as never), y: count() }).size).toBe(0);
	});
});

describe('windowColumnChannels', () => {
	it('reads a column as the channel that is it, or that bins it', () => {
		const channels = windowColumnChannels(new Map([['stroke', 'grp']]), new Map([['ts', 'x1']]));
		expect(channels.get('grp')).toBe('stroke');
		expect(channels.get('ts')).toBe('x1');
		expect(channels.get('other')).toBeUndefined();
	});

	it('prefers the channel that is the column', () => {
		const channels = windowColumnChannels(new Map([['x', 'ts']]), new Map([['ts', 'x1']]));
		expect(channels.get('ts')).toBe('x');
	});

	it('is empty without either', () => {
		expect(windowColumnChannels(undefined, undefined).size).toBe(0);
	});
});

describe('a window over a binned column (splitWindowSelect)', () => {
	const passthrough = new Map([['stroke', 'grp']]);

	it('orders by the bins’ channel, which the grouped rows hold', () => {
		const split = splitWindowSelect(
			binnedSelect(rolling('ts')),
			passthrough,
			null,
			new Map([['ts', 'x1']])
		);
		const outer = String(split.windowChannels.y);
		expect(outer).toContain('PARTITION BY "stroke"');
		expect(outer).toContain('ORDER BY "x1"');
		expect(outer).not.toContain('"ts"');
	});

	it('refuses a column no channel carries, saying which and what to do', () => {
		expect(() => splitWindowSelect(binnedSelect(rolling('ts')), passthrough, null)).toThrow(
			/window on its y channel orders or partitions by "ts".*not one of its channels \(x1, x2, y, stroke\).*give "ts" a channel/s
		);
	});

	it('refuses the first such column of several', () => {
		expect(() => splitWindowSelect(binnedSelect(rolling('when', 'who')), new Map(), null)).toThrow(
			/by "who"/
		);
	});

	it('reads a column named as one of the mark’s channels as that channel', () => {
		const split = splitWindowSelect(binnedSelect(rolling('x1', 'stroke')), new Map(), null);
		expect(String(split.windowChannels.y)).toContain('ORDER BY "x1"');
	});

	it('reads channels that are expressions by their names, the only names they have', () => {
		// A day of "at" and a folded "region" are columns of nothing: a window
		// over them names the channels, and none of the table's columns.
		const split = splitWindowSelect(
			{
				x: sql`date_trunc('day', ${column('at')})`,
				y: rolling('x', 'stroke'),
				stroke: sql`lower(${column('region')})`
			},
			new Map(),
			null
		);
		const outer = String(split.windowChannels.y);
		expect(outer).toContain('PARTITION BY "stroke"');
		expect(outer).toContain('ORDER BY "x"');
		expect(split.innerGroupChannels).toEqual(['x', 'stroke']);
	});

	it('refuses a window that names what such an expression is over', () => {
		expect(() =>
			splitWindowSelect(
				{ x: sql`date_trunc('day', ${column('at')})`, y: rolling('at', 'x') },
				new Map(),
				null
			)
		).toThrow(/orders or partitions by "at"/);
	});
});

describe('a window read from the base table and from a preagg table', () => {
	// A column named like another channel: the table's "x" is drawn as the
	// stroke, and the x channel is its "d". A window names the table's columns,
	// so PARTITION BY "x" is by the stroke, on either read.
	const channels = {
		x: column('d'),
		stroke: column('x'),
		y: sum('value')
			.partitionby('x')
			.orderby('d')
			.frame(frameRows([preceding(1), currentRow()]))
	};
	const passthrough = new Map([
		['x', 'd'],
		['stroke', 'x']
	]);
	const { x, stroke, y } = channels;
	// The preagg read once left a name alone where a channel of that name came
	// before the window in the select: every order must read the same.
	it.each([
		['the window last', { x, stroke, y }],
		['the series first', { stroke, x, y }],
		['the window first', { y, x, stroke }]
	])('name a column the same way, with %s', (_name, selectDef) => {
		const base = String(splitWindowSelect(selectDef, passthrough, null).windowChannels.y);
		expect(base).toContain('PARTITION BY "stroke"');
		expect(base).toContain('ORDER BY "x"');
		const preagg = rewriteForPreagg(selectDef, passthrough);
		expect(String(preagg!.windowChannels!.y)).toBe(base);
	});

	it('refuse a column no channel carries: the base read says so, the preagg read builds no table', () => {
		const selectDef = { x: column('d'), y: sum('value').orderby('other') };
		const carried = new Map([['x', 'd']]);
		expect(() => splitWindowSelect(selectDef, carried, null)).toThrow(
			/orders or partitions by "other"/
		);
		expect(rewriteForPreagg(selectDef, carried)).toBeNull();
	});
});
