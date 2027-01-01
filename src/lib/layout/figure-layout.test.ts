import { describe, expect, it } from 'vitest';
import {
	alignedMargins,
	coveredAxes,
	figureRects,
	naturalHeight,
	parseTrack,
	valueEnds,
	type FigureAxes,
	type FigureNode,
	type Track
} from './figure-layout';

const chart = (id: string): FigureNode<string> => ({ kind: 'chart', id });
type Of = { widths?: Track[]; heights?: Track[]; gap?: number };
const grid = (
	columns: number,
	children: FigureNode<string>[],
	of: Of = {}
): FigureNode<string> => ({
	kind: 'grid',
	columns,
	children,
	gap: 10,
	...of
});
const col = (children: FigureNode<string>[], of?: Of) => grid(1, children, of);
const row = (children: FigureNode<string>[], of?: Of) => grid(children.length, children, of);
/** Each chart as [x, y, width, height]. */
const rects = (node: FigureNode<string>, width: number, height: number) =>
	Object.fromEntries(
		[...figureRects(node, width, height)].map(([id, r]) => [id, [r.x, r.y, r.width, r.height]])
	);

describe('a track', () => {
	it('is a share as a number or in fr, and pixels only in px', () => {
		expect(parseTrack(80)).toEqual({ share: 80 });
		expect(parseTrack('1.5fr')).toEqual({ share: 1.5 });
		expect(parseTrack('80px')).toEqual({ px: 80 });
		expect(parseTrack('0px')).toEqual({ px: 0 });
	});
	it('is nothing else', () => {
		for (const t of ['80', '20%', 'auto', '', '-2px', 0, -1, NaN, Infinity, '0fr', null, undefined])
			expect(parseTrack(t)).toBeNull();
	});
});

describe('the rectangles', () => {
	it('stack, dividing the height by share after the gaps', () => {
		expect(rects(col([chart('a'), chart('b')], { heights: [3, 1] }), 600, 410)).toEqual({
			a: [0, 0, 600, 300],
			b: [0, 310, 600, 100]
		});
	});

	it('keep a fixed track, and give the rest to the others', () => {
		for (const heights of [['80px', '1fr'], ['80px', 1], ['80px']] as Track[][])
			expect(rects(col([chart('a'), chart('b')], { heights }), 600, 410)).toEqual({
				a: [0, 0, 600, 80],
				b: [0, 90, 600, 320]
			});
	});

	it('nest: an overview over a detail and a narrower one', () => {
		const node = col([chart('o'), row([chart('d'), chart('b')], { widths: [2, 1] })], {
			heights: ['80px', '1fr']
		});
		expect(rects(node, 610, 390)).toEqual({
			o: [0, 0, 610, 80],
			d: [0, 90, 400, 300],
			b: [410, 90, 200, 300]
		});
	});

	it('fill a grid row by row, its last one short', () => {
		const node = grid(2, ['a', 'b', 'c'].map(chart));
		expect(rects(node, 210, 210)).toEqual({
			a: [0, 0, 100, 100],
			b: [110, 0, 100, 100],
			c: [0, 110, 100, 100]
		});
	});

	it('are whole pixels, with no gap or overlap where tracks divide unevenly', () => {
		const r = rects(row(['a', 'b', 'c'].map(chart), { gap: 0 }), 1000, 100);
		expect(r).toEqual({ a: [0, 0, 333, 100], b: [333, 0, 334, 100], c: [667, 0, 333, 100] });
	});

	it('are never negative, in a figure smaller than its fixed tracks', () => {
		const r = rects(col([chart('a'), chart('b')], { heights: ['80px', 1] }), 50, 40);
		expect(r.b[3]).toBe(0);
	});
});

describe('the height of a figure given none', () => {
	it('is 250 px a row, fixed tracks as they are', () => {
		expect(naturalHeight(col([chart('a'), chart('b')], { heights: [3, 1] }))).toBe(510);
		expect(naturalHeight(col([chart('a'), chart('b')], { heights: ['80px', 1] }))).toBe(340);
		expect(naturalHeight(grid(2, ['a', 'b', 'c'].map(chart)))).toBe(510);
	});

	it('gives every row of charts 250 px, nested ones too', () => {
		const node = col([chart('a'), row([chart('b'), col([chart('c'), chart('d')])])]);
		const height = naturalHeight(node);
		expect(height).toBe(250 + 10 + 510);
		const r = rects(node, 1000, height);
		expect([r.a[3], r.b[3], r.c[3], r.d[3]]).toEqual([250, 510, 250, 250]);
	});

	it('of nothing is 0', () => {
		expect(naturalHeight(col([]))).toBe(0);
		expect(rects(col([]), 100, 100)).toEqual({});
	});
});

describe('the margins', () => {
	const m = (left: number, right = 10, top = 20, bottom = 30) => ({ top, right, bottom, left });

	it('are the widest of the charts at an edge', () => {
		const r = figureRects(col([chart('a'), chart('b')]), 600, 410);
		const out = alignedMargins(
			r,
			new Map([
				['a', m(40, 50, 5)],
				['b', m(90, 10, 60)]
			])
		);
		expect(out.get('a')).toEqual(m(90, 50, 5));
		expect(out.get('b')).toEqual(m(90, 50, 60));
	});

	it('line a wide chart up with the one under each of its ends, and the one between with none', () => {
		const node = col([chart('o'), row([chart('l'), chart('c'), chart('r')])]);
		const asked = new Map([
			['o', m(40, 40)],
			['l', m(70, 11)],
			['c', m(200, 200)],
			['r', m(12, 80)]
		]);
		const out = alignedMargins(figureRects(node, 1000, 410), asked);
		expect([out.get('o')!.left, out.get('o')!.right]).toEqual([70, 80]);
		expect([out.get('l')!.left, out.get('l')!.right]).toEqual([70, 11]);
		expect([out.get('c')!.left, out.get('c')!.right]).toEqual([200, 200]);
		expect([out.get('r')!.left, out.get('r')!.right]).toEqual([12, 80]);
	});

	it('come back in when the widest asks for less: what was asked is left as it is', () => {
		const r = figureRects(col([chart('a'), chart('b')]), 600, 410);
		const asked = new Map([
			['a', m(40)],
			['b', m(90)]
		]);
		alignedMargins(r, asked);
		expect(asked.get('a')).toEqual(m(40));
		asked.set('b', m(50));
		expect(alignedMargins(r, asked).get('a')!.left).toBe(50);
	});

	it('leave out a chart that asks for none, or has no place', () => {
		const r = figureRects(col([chart('a'), chart('facets')]), 600, 410);
		const out = alignedMargins(
			r,
			new Map([
				['a', m(40)],
				['gone', m(500)]
			])
		);
		expect([...out]).toEqual([['a', m(40)]]);
	});
});

describe('the axes a neighbour says', () => {
	const on = (x: string | null, y: string | null = null, format: unknown = null): FigureAxes => ({
		x: x === null ? null : { scale: x, format },
		y: y === null ? null : { scale: y, format }
	});
	const left = (node: FigureNode<string>, axes: Record<string, FigureAxes>) => {
		const out = coveredAxes(figureRects(node, 1000, 1000), new Map(Object.entries(axes)));
		return Object.fromEntries(
			[...out].map(([id, c]) => [id, `${c.x ? 'x' : ''}${c.y ? 'y' : ''}`]).filter(([, c]) => c)
		);
	};
	const stack = col(['a', 'b', 'c'].map(chart));

	it('are the x axes of a whole stack but its last', () => {
		expect(left(stack, { a: on('t'), b: on('t'), c: on('t') })).toEqual({ a: 'x', b: 'x' });
	});

	it('are the y axes of a whole row but its first', () => {
		const node = row(['a', 'b', 'c'].map(chart));
		expect(left(node, { a: on('t', 'v'), b: on('t', 'v'), c: on('t', 'v') })).toEqual({
			b: 'y',
			c: 'y'
		});
	});

	it('are both in a grid, but for its outer ones, and the bottom one of each column in a short last row', () => {
		const node = grid(2, ['a', 'b', 'c'].map(chart));
		expect(left(node, { a: on('t', 'v'), b: on('t', 'v'), c: on('t', 'v') })).toEqual({
			a: 'x',
			b: 'y'
		});
	});

	it('stop at another scale, another format, and a chart that declares none', () => {
		expect(left(stack, { a: on('t'), b: on('u'), c: on('u') })).toEqual({ b: 'x' });
		expect(left(stack, { a: on('t'), b: on('t', null, '%b'), c: on('t', null, '%b') })).toEqual({
			b: 'x'
		});
		expect(left(stack, { a: on('t', null, '%b'), b: on('t'), c: on(null) })).toEqual({});
		// Not past the one between: its plot is in the way.
		expect(left(stack, { a: on('t'), b: on(null), c: on('t') })).toEqual({});
	});

	it('leave a facet grid out, both ways', () => {
		expect(left(stack, { a: on('t'), c: on('t') })).toEqual({});
	});

	it('need plots that span the same', () => {
		const node = col([chart('o'), row([chart('l'), chart('r')]), chart('u')]);
		const t = on('t');
		expect(left(node, { o: t, l: t, r: t, u: t })).toEqual({});
	});

	it('are drawn over a chart with no room', () => {
		const node = col([chart('a'), chart('b')], { heights: [1, '0px'] });
		expect(left(node, { a: on('t'), b: on('t') })).toEqual({});
	});
});

describe('where the pointer’s value on a shared axis is said', () => {
	const ends = (node: FigureNode<string>, shared: Record<string, [unknown, unknown]>) =>
		Object.fromEntries(
			[
				...valueEnds(
					figureRects(node, 1000, 1000),
					new Map(Object.entries(shared).map(([id, [x, y]]) => [id, { x, y }]))
				)
			]
				.map(([id, e]) => [id, `${e.x ? 'x' : ''}${e.y ? 'y' : ''}`])
				.filter(([, e]) => e)
		);
	const abc = ['a', 'b', 'c'].map(chart);

	it('is above a stack and right of a row, opposite the axis', () => {
		expect(ends(col(abc), { a: ['t', null], b: ['t', null], c: ['t', null] })).toEqual({ a: 'x' });
		expect(ends(row(abc), { a: [null, 'v'], b: [null, 'v'], c: [null, 'v'] })).toEqual({ c: 'y' });
	});

	it('is over each column and beside each row of a grid', () => {
		const node = grid(2, ['a', 'b', 'c', 'd'].map(chart));
		const all: [unknown, unknown] = ['t', 'v'];
		expect(ends(node, { a: all, b: all, c: all, d: all })).toEqual({ a: 'x', b: 'xy', d: 'y' });
	});

	it('is over each of two charts side by side on one x', () => {
		expect(ends(row([chart('a'), chart('b')]), { a: ['t', null], b: ['t', null] })).toEqual({
			a: 'x',
			b: 'x'
		});
	});

	it('is over both parts of a stack another scale comes between, and nowhere for an axis not shared', () => {
		const stack = col(abc);
		expect(ends(stack, { a: ['t', null], b: [null, null], c: ['t', null] })).toEqual({
			a: 'x',
			c: 'x'
		});
		expect(ends(stack, { a: [null, null], b: [null, null], c: [null, null] })).toEqual({});
	});

	it('is not said by a facet grid, nor by a chart with no room', () => {
		expect(ends(col(abc), { b: ['t', null], c: ['t', null] })).toEqual({ b: 'x' });
		const node = col([chart('a'), chart('b')], { heights: ['0px', 1] });
		expect(ends(node, { a: ['t', null], b: ['t', null] })).toEqual({ b: 'x' });
	});
});
