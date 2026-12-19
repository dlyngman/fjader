import { describe, it, expect, vi } from 'vitest';
import { scaleLinear, scaleLog, scaleSymlog } from 'd3-scale';
import { CellPixels, IntervalDrag1D, IntervalDrag2D, type DragScale } from './interval-drag.svelte';
import type { ChartContext } from '$lib/types';

/** 0–100 in data over 0–200 px: data = px / 2. */
const scale = scaleLinear().domain([0, 100]).range([0, 200]) as unknown as DragScale;
/** y, inverted as on screen: 0–100 over 200–0 px. */
const yScale = scaleLinear().domain([0, 100]).range([200, 0]) as unknown as DragScale;
/** A brush's data range, rounded past float noise. */
const rangeOf = (b: { dataMin: unknown; dataMax: unknown }) =>
	[b.dataMin, b.dataMax].map((v) => Math.round((v as number) * 1e9) / 1e9);

function drag1D() {
	const sink = { range: vi.fn((_min: number, _max: number) => true), clear: vi.fn() };
	return { drag: new IntervalDrag1D(sink), sink };
}

describe('IntervalDrag1D', () => {
	const A = {};
	const B = {};

	it('draws a range in data space and writes it once per change', () => {
		const { drag, sink } = drag1D();
		expect(drag.press(A, 1, 40, null)).toBe(true);
		drag.move(A, 1, 100, scale);
		drag.move(A, 1, 100, scale); // unchanged: no second write
		expect(drag.release(A, 1)).toBe(true);

		expect(sink.range.mock.calls).toEqual([[20, 50]]);
		expect(drag.brush.phase).toBe('idle');
		expect([drag.brush.dataMin, drag.brush.dataMax]).toEqual([20, 50]);
	});

	it('belongs to the cell that pressed: another cell is declined, and its moves are not the drag', () => {
		const { drag, sink } = drag1D();
		drag.press(A, 1, 40, null);
		drag.move(A, 1, 100, scale);

		expect(drag.press(B, 2, 10, null)).toBe(false);
		expect(drag.move(B, 2, 180, scale)).toBe(false);
		expect(drag.release(B, 2)).toBe(false);
		expect(drag.owns(A)).toBe(true);

		drag.release(A, 1);
		expect(sink.range.mock.calls).toEqual([[20, 50]]);
		// Released: the next press, in any cell, may start a drag.
		expect(drag.press(B, 2, 10, null)).toBe(true);
	});

	it('declines a press before the threshold is crossed, too', () => {
		const { drag } = drag1D();
		drag.press(A, 1, 40, null);
		expect(drag.press(B, 2, 10, null)).toBe(false);
	});

	it('a click on the plot clears an active brush', () => {
		const { drag, sink } = drag1D();
		drag.press(A, 1, 40, null);
		drag.move(A, 1, 100, scale);
		drag.release(A, 1);

		drag.press(B, 2, 150, null);
		drag.release(B, 2);
		expect(sink.clear).toHaveBeenCalledTimes(1);
		expect(drag.brush.active).toBe(false);
	});

	it('moves by the handle and resizes by an edge, keeping min below max', () => {
		const { drag, sink } = drag1D();
		drag.press(A, 1, 40, null);
		drag.move(A, 1, 100, scale);
		drag.release(A, 1);

		drag.press(A, 1, 60, 'move');
		drag.move(A, 1, 80, scale); // +20 px = +10
		drag.release(A, 1);
		expect([drag.brush.dataMin, drag.brush.dataMax]).toEqual([30, 60]);

		// The start edge dragged past the end: the end stays fixed and becomes the min.
		drag.press(A, 1, 60, 'left');
		drag.move(A, 1, 160, scale);
		drag.release(A, 1);
		expect(sink.range.mock.lastCall).toEqual([60, 80]);
	});

	describe('resizing keeps the edge opposite the handle on screen', () => {
		/** A brush at data [20, 50], made through `s`. */
		function brushed(s: DragScale) {
			const made = drag1D();
			made.drag.setExternal(20, 50);
			return made;
		}

		it('inverted y: the top handle moves the top (the max), the bottom stays', () => {
			const { drag } = brushed(yScale);
			// data 50 is at y = 100 px (the top edge); drag it up to 60 px = data 70.
			drag.press(A, 1, 100, 'top');
			drag.move(A, 1, 60, yScale);
			drag.release(A, 1);
			expect([drag.brush.dataMin, drag.brush.dataMax]).toEqual([20, 70]);
		});

		it('inverted y: the bottom handle moves the bottom (the min)', () => {
			const { drag } = brushed(yScale);
			// data 20 is at y = 160 px (the bottom edge); drag it down to 180 px = data 10.
			drag.press(A, 1, 160, 'bottom');
			drag.move(A, 1, 180, yScale);
			drag.release(A, 1);
			expect(rangeOf(drag.brush)).toEqual([10, 50]);
		});

		it('x: the left handle moves the min, the right stays', () => {
			const { drag } = brushed(scale);
			drag.press(A, 1, 40, 'left');
			drag.move(A, 1, 20, scale); // data 10
			drag.release(A, 1);
			expect([drag.brush.dataMin, drag.brush.dataMax]).toEqual([10, 50]);
		});

		it('dragged past the fixed edge and on, the same edge stays', () => {
			const { drag } = brushed(scale);
			drag.press(A, 1, 40, 'left'); // data 20 moves, 50 stays
			drag.move(A, 1, 120, scale); // data 60: past 50, min and max swap
			expect([drag.brush.dataMin, drag.brush.dataMax]).toEqual([50, 60]);
			drag.move(A, 1, 160, scale); // data 80: 50 still stays
			drag.move(A, 1, 60, scale); // data 30: back across it
			drag.release(A, 1);
			expect([drag.brush.dataMin, drag.brush.dataMax]).toEqual([30, 50]);
		});
	});

	it('ignores shift+wheel while a drag is under way', () => {
		const { drag } = drag1D();
		drag.setExternal(20, 50);
		drag.press(A, 1, 40, 'left');
		drag.zoom(2, scale);
		expect([drag.brush.dataMin, drag.brush.dataMax]).toEqual([20, 50]);
		drag.release(A, 1);
		drag.zoom(2, scale);
		// About its centre, 35: twice as wide.
		expect(rangeOf(drag.brush)).toEqual([5, 65]);
	});

	it('a range the sink could not write (no column yet) is written by the next emit', () => {
		const { drag, sink } = drag1D();
		sink.range.mockReturnValueOnce(false);
		drag.press(A, 1, 40, null);
		drag.move(A, 1, 100, scale); // not written
		drag.release(A, 1); // the same range: written now, not skipped as a duplicate
		expect(sink.range.mock.calls).toEqual([
			[20, 50],
			[20, 50]
		]);
	});

	it('belongs to the pointer that pressed: a second pointer in the same cell is not the drag', () => {
		const { drag, sink } = drag1D();
		drag.press(A, 1, 40, null);
		drag.move(A, 1, 100, scale);
		// A second finger or pen in the same cell: its moves and release are not this drag's.
		expect(drag.move(A, 7, 180, scale)).toBe(false);
		expect(drag.release(A, 7)).toBe(false);
		expect(drag.owns(A)).toBe(true);
		expect(drag.owns(A, 7)).toBe(false);
		drag.release(A, 1);
		expect(sink.range.mock.calls).toEqual([[20, 50]]);
		expect(drag.held).toBe(false);
	});

	it('is held while a cell owns a drag', () => {
		const { drag } = drag1D();
		expect(drag.held).toBe(false);
		drag.press(A, 1, 40, null);
		expect(drag.held).toBe(true);
		drag.release(A, 1);
		expect(drag.held).toBe(false);
	});

	it('an abandoned drag writes nothing more', () => {
		const { drag, sink } = drag1D();
		drag.press(A, 1, 40, null);
		drag.move(A, 1, 100, scale);
		sink.range.mockClear();
		drag.abandon(A);
		expect(sink.range).not.toHaveBeenCalled();
	});

	it('a drag its cell abandons (pan mode, unmount) keeps what it drew', () => {
		const { drag, sink } = drag1D();
		drag.press(A, 1, 40, null);
		drag.move(A, 1, 100, scale);
		drag.abandon(B); // not B's
		expect(drag.owns(A)).toBe(true);
		drag.abandon(A);
		expect(drag.owns(A)).toBe(false);
		expect(drag.brush.phase).toBe('idle');
		expect(sink.clear).not.toHaveBeenCalled();
		expect(drag.brush.active).toBe(true);
	});

	it('an external range is drawn and remembered, not written back', () => {
		const { drag, sink } = drag1D();
		drag.setExternal(10, 30);
		drag.emit();
		expect(sink.range).not.toHaveBeenCalled();
		expect(drag.brush.active).toBe(true);
	});

	it('clears when the domain no longer holds it', () => {
		const { drag, sink } = drag1D();
		drag.setExternal(10, 30);
		drag.validate(() => [0, 100]);
		expect(sink.clear).not.toHaveBeenCalled();
		drag.validate(() => [50, 100]);
		expect(sink.clear).toHaveBeenCalledTimes(1);
	});

	it('reads no domain while no brush is drawn: an effect then tracks the brush alone', () => {
		const { drag } = drag1D();
		const domain = vi.fn(() => [0, 100]);
		drag.validate(domain);
		expect(domain).not.toHaveBeenCalled();
		drag.setExternal(10, 30);
		drag.validate(domain);
		expect(domain).toHaveBeenCalledTimes(1);
	});
});

describe('a brush on an axis that is not linear', () => {
	const A = {};
	/** 1 to 1000 over 300 px: a decade every 100 px. */
	const log = scaleLog().domain([1, 1000]).range([0, 300]) as unknown as DragScale;
	const symlog = scaleSymlog().domain([-1000, 1000]).range([0, 300]) as unknown as DragScale;
	const screen = (drag: IntervalDrag1D, s: DragScale) =>
		[s(drag.brush.dataMin as number), s(drag.brush.dataMax as number)].map(
			(px) => Math.round((px as number) * 1e6) / 1e6
		);
	/** A brush drawn from 100 px to 200 px through `s`. */
	function drawn(s: DragScale) {
		const made = drag1D();
		made.drag.press(A, 1, 100, null);
		made.drag.move(A, 1, 200, s);
		made.drag.release(A, 1);
		return made;
	}

	it.each([
		['log', log],
		['symlog', symlog]
	])('%s: its body moves with the pointer, and keeps its width on screen', (_name, s) => {
		const { drag } = drawn(s);
		drag.press(A, 1, 150, 'move');
		drag.move(A, 1, 170, s);
		drag.move(A, 1, 200, s);
		drag.release(A, 1);
		expect(screen(drag, s)).toEqual([150, 250]);

		drag.press(A, 1, 200, 'move');
		drag.move(A, 1, 100, s);
		drag.release(A, 1);
		expect(screen(drag, s)).toEqual([50, 150]);
	});

	it('log: shift+wheel resizes it about its centre on screen, and stays above 0', () => {
		const { drag } = drawn(log);
		drag.zoom(1.5, log);
		expect(screen(drag, log)).toEqual([75, 225]);
		expect(drag.brush.dataMin as number).toBeGreaterThan(0);
		// Far enough out that a linear resize crossed 0, where a log axis has nothing.
		drag.zoom(4, log);
		expect(drag.brush.dataMin as number).toBeGreaterThan(0);
	});

	it('2D: a rectangle on a log x moves and resizes the same way', () => {
		const sink = { range: vi.fn(() => true), clear: vi.fn() };
		const drag = new IntervalDrag2D(sink);
		drag.press(A, 1, 100, 100, null);
		drag.move(A, 1, 200, 160, log, yScale);
		drag.release(A, 1);
		drag.press(A, 1, 150, 130, 'move');
		drag.move(A, 1, 200, 130, log, yScale);
		drag.release(A, 1);
		const px = (v: unknown) => Math.round(log(v as number) * 1e6) / 1e6;
		expect([px(drag.brush.x.dataMin), px(drag.brush.x.dataMax)]).toEqual([150, 250]);

		drag.zoom(1.5, log, yScale);
		expect([px(drag.brush.x.dataMin), px(drag.brush.x.dataMax)]).toEqual([125, 275]);
		expect(rangeOf(drag.brush.y)).toEqual([12.5, 57.5]);
	});
});

describe('a slow drag of the brush body', () => {
	// Every pointermove smaller than the drag threshold (3 px), as a hand or a
	// script moving a brush slowly at 120 Hz makes: a drag all the same, by how
	// far it has come from the press, so its release keeps the brush.
	const A = {};

	it('1D: moves the brush, and its release keeps it', () => {
		const { drag, sink } = drag1D();
		drag.setExternal(20, 30);
		drag.press(A, 1, 50, 'move');
		for (let px = 52; px <= 90; px += 2) drag.move(A, 1, px, scale);
		drag.release(A, 1);
		expect(sink.clear).not.toHaveBeenCalled();
		expect(rangeOf(drag.brush)).toEqual([40, 50]);
	});

	it('1D: a press on the body that never moves is still a click, and clears it', () => {
		const { drag, sink } = drag1D();
		drag.setExternal(20, 30);
		drag.press(A, 1, 50, 'move');
		drag.move(A, 1, 51, scale);
		drag.release(A, 1);
		expect(sink.clear).toHaveBeenCalledTimes(1);
	});

	it('2D: moves the rectangle, and its release keeps it', () => {
		const sink = {
			range: vi.fn((_x0: number, _x1: number, _y0: number, _y1: number) => true),
			clear: vi.fn()
		};
		const drag = new IntervalDrag2D(sink);
		drag.press(A, 1, 40, 160, null);
		drag.move(A, 1, 100, 100, scale, yScale);
		drag.release(A, 1);
		drag.press(A, 1, 70, 130, 'move');
		for (let step = 1; step <= 20; step++) drag.move(A, 1, 70 + 2 * step, 130, scale, yScale);
		drag.release(A, 1);
		expect(sink.clear).not.toHaveBeenCalled();
		expect(rangeOf(drag.brush.x)).toEqual([40, 70]);
	});
});

describe('IntervalDrag2D', () => {
	const A = {};
	const B = {};

	it('draws a rectangle, declines other cells, and resizes by a corner', () => {
		const sink = {
			range: vi.fn((_x0: number, _x1: number, _y0: number, _y1: number) => true),
			clear: vi.fn()
		};
		const drag = new IntervalDrag2D(sink);
		drag.press(A, 1, 40, 160, null);
		expect(drag.press(B, 2, 0, 0, null)).toBe(false);
		drag.move(A, 1, 100, 100, scale, yScale);
		drag.release(A, 1);
		const round = (call: number[]) => call.map((v) => Math.round(v * 1e9) / 1e9);
		expect(sink.range.mock.calls.map(round)).toEqual([[20, 50, 20, 50]]);

		// The north-east corner: x max and y max move, the opposite corner stays.
		drag.press(A, 1, 100, 100, 'ne');
		drag.move(A, 1, 140, 60, scale, yScale);
		drag.release(A, 1);
		expect(round(sink.range.mock.lastCall!)).toEqual([20, 70, 20, 70]);
	});

	it('belongs to the pointer that pressed: a second pointer in the same cell is not the drag', () => {
		const sink = { range: vi.fn((..._: number[]) => true), clear: vi.fn() };
		const drag = new IntervalDrag2D(sink);
		drag.press(A, 1, 40, 160, null);
		drag.move(A, 1, 100, 100, scale, yScale);
		expect(drag.move(A, 7, 180, 20, scale, yScale)).toBe(false);
		expect(drag.release(A, 7)).toBe(false);
		expect(drag.owns(A, 7)).toBe(false);
		drag.release(A, 1);
		expect(sink.range).toHaveBeenCalledTimes(1);
		expect(drag.held).toBe(false);
	});

	it('resizes by screen side: the top edge on an inverted y, kept when dragged past', () => {
		const sink = { range: vi.fn((..._: number[]) => true), clear: vi.fn() };
		const drag = new IntervalDrag2D(sink);
		drag.brush.x.setExtent(20, 50);
		drag.brush.y.setExtent(20, 50); // the top edge (data 50) is at y = 100 px
		drag.press(A, 1, 60, 100, 'top');
		drag.move(A, 1, 60, 60, scale, yScale); // data 70: the top moves up
		expect([drag.brush.y.dataMin, drag.brush.y.dataMax]).toEqual([20, 70]);
		drag.move(A, 1, 60, 180, scale, yScale); // data 10: past the bottom, which stays
		drag.release(A, 1);
		expect(rangeOf(drag.brush.y)).toEqual([10, 20]);
		expect([drag.brush.x.dataMin, drag.brush.x.dataMax]).toEqual([20, 50]);
	});

	it('reads no domain while no brush is drawn, and clears when one no longer holds it', () => {
		const sink = { range: vi.fn((..._: number[]) => true), clear: vi.fn() };
		const drag = new IntervalDrag2D(sink);
		const x = vi.fn(() => [0, 100]);
		const y = vi.fn((): number[] | null => [0, 100]);
		drag.validate(x, y);
		expect(x).not.toHaveBeenCalled();
		expect(y).not.toHaveBeenCalled();

		drag.brush.x.setExtent(20, 50);
		drag.brush.y.setExtent(20, 50);
		drag.validate(x, y);
		expect([x.mock.calls.length, y.mock.calls.length]).toEqual([1, 1]);
		expect(sink.clear).not.toHaveBeenCalled();
		// A y scale that is not linear gives no domain: x alone decides.
		y.mockReturnValue(null);
		drag.validate(x, y);
		expect(sink.clear).not.toHaveBeenCalled();
		x.mockReturnValue([60, 100]);
		drag.validate(x, y);
		expect(sink.clear).toHaveBeenCalledTimes(1);
	});
});

describe('CellPixels', () => {
	const cell = (w: number, h: number) => ({ innerWidth: w, innerHeight: h }) as ChartContext;

	it('measures in the cell in use, and keeps its size when it goes away', () => {
		const pixels = new CellPixels();
		expect([pixels.width, pixels.height]).toEqual([0, 0]);
		const a = cell(200, 100);
		const b = cell(300, 150);
		pixels.use(a);
		expect([pixels.width, pixels.height]).toEqual([200, 100]);
		pixels.release(b); // not the one in use
		pixels.use(b);
		pixels.release(b);
		expect([pixels.width, pixels.height]).toEqual([300, 150]);
	});
});
