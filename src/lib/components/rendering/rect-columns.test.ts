import { describe, expect, it } from 'vitest';
import { rectColumns, type RectChannel } from './rect-columns';

const ALL: RectChannel[] = ['x0', 'x1', 'y0', 'y1'];

describe('which of a rect’s channels travel between results', () => {
	it('a bar’s two ends, never its band’s ids or its bin’s edges', () => {
		expect(rectColumns('x', false).travels).toEqual(['y0', 'y1']);
		expect(rectColumns('y', false).travels).toEqual(['x0', 'x1']);
		expect(rectColumns('x', false).edges).toEqual(['x0', 'x1']);
	});

	it('of a violin’s bar the spread alone: its lane is an id', () => {
		// Upright: bins on y, bands on x, whose first channel is the lane.
		expect(rectColumns('y', true)).toEqual({
			travels: ['x1'],
			fixed: ['y0', 'y1', 'x0'],
			edges: ['y0', 'y1']
		});
		expect(rectColumns('x', true)).toEqual({
			travels: ['y1'],
			fixed: ['x0', 'x1', 'y0'],
			edges: ['x0', 'x1']
		});
	});

	it('nothing where the rows are not told apart by a band', () => {
		for (const spreads of [true, false]) {
			expect(rectColumns(null, spreads)).toMatchObject({ travels: [], fixed: ALL, edges: null });
		}
	});

	it('every channel is written, each once', () => {
		for (const axis of ['x', 'y', null] as const) {
			for (const spreads of [true, false]) {
				const { travels, fixed } = rectColumns(axis, spreads);
				expect([...travels, ...fixed].sort()).toEqual(ALL);
			}
		}
	});
});
