/**
 * A time scale's query origin is keyed to the view it is heading to (the
 * target), not to the view as drawn each frame: an animated jump of any
 * length moves it once, so every exact-time mark re-queries once. And when
 * t0 moves, what the scale holds in offsets moves with it, so a held view
 * stays on its instants and a linked chart is not set again.
 */
import { describe, it, expect } from 'vitest';
import { TimeScaleState } from './TimeScaleState.svelte';
import { BrushWindow } from './BrushWindow.svelte';
import { ChartScales, linkSelectionBackward, linkSelectionForward } from './ChartScales.svelte';
import { ScaleRegistry } from './ScaleRegistry.svelte';
import { SCALE_PRIORITIES } from './ScalePriorities';
import type { LinearScaleState } from './LinearScaleState.svelte';

const YEAR = 365 * 86400;
const HOUR = 3600;
const T0 = Date.parse('2015-01-01T00:00:00Z');

function tenYears(): TimeScaleState {
	const scale = new TimeScaleState('t', [0, 1], 'time', [1, 1e12], {}, null);
	scale.entered = true;
	scale.addDatetimeExtent([new Date(T0), new Date(T0 + 10 * YEAR * 1000)], 'm', {
		instant: true
	});
	return scale;
}

function show(scale: LinearScaleState, from: number, span: number): void {
	scale.domain.set([from, from + span], { instant: true });
}

/**
 * Counts each move of the query origin, as the coordinator would see it: read
 * after every input and every frame.
 */
class OriginMoves {
	count = 0;
	#last: number;
	constructor(private scale: TimeScaleState) {
		this.#last = scale.queryOriginNow;
	}
	look(): void {
		const now = this.scale.queryOriginNow;
		if (now !== this.#last) this.count++;
		this.#last = now;
		// The reactive one agrees with the frame's own read.
		expect(this.scale.queryOrigin).toBe(now);
	}
}

/** Frames until the scale rests, as the loop runs them (a step a frame is plenty here). */
function settle(scales: LinearScaleState[], moves: OriginMoves[] = [], cap = 20000): number {
	for (let i = 0; i < cap; i++) {
		for (const s of scales) {
			s._applyInput();
			s.step();
			s.updateRenderState(0);
		}
		for (const m of moves) m.look();
		if (scales.every((s) => s.isAtRest())) {
			for (const s of scales) s._markAtRest();
			for (const m of moves) m.look();
			return i;
		}
	}
	throw new Error('did not settle');
}

describe('the query origin keyed to the target', () => {
	it('moves once on an animated 8-year jump', () => {
		const scale = tenYears();
		show(scale, YEAR, HOUR);
		const moves = new OriginMoves(scale);
		scale.domain.set([9 * YEAR, 9 * YEAR + HOUR]);
		moves.look();
		expect(moves.count).toBe(1);
		const frames = settle([scale], [moves]);
		expect(frames).toBeGreaterThan(10); // it did animate
		expect(moves.count).toBe(1);
		expect(Math.abs(scale.queryOriginNow - (9 * YEAR + HOUR / 2))).toBeLessThanOrEqual(HOUR);
	});

	it('moves once on a jump a brush drives (the detail held from outside)', () => {
		const overview = tenYears();
		const detail = tenYears();
		const brush = new BrushWindow();
		brush.set(overview, YEAR, YEAR + HOUR, 'brush');
		linkSelectionForward(brush, detail);
		settle([detail]);
		const moves = new OriginMoves(detail);

		brush.set(overview, 9 * YEAR, 9 * YEAR + HOUR, 'brush');
		linkSelectionForward(brush, detail);
		settle([detail], [moves]);
		expect(Array.from(detail.domain.current)).toEqual([9 * YEAR, 9 * YEAR + HOUR]);
		expect(moves.count).toBe(1);
	});

	it('moves about once per 64 screens on a drag-pan, as before', () => {
		const scale = tenYears();
		show(scale, 3 * YEAR, HOUR);
		const moves = new OriginMoves(scale);
		const width = 1000; // px
		scale.setPanContext({ screenSize: width, axis: 'x', initialScreenPos: 0 });
		// 200 screens, a 10 px step a frame.
		for (let x = 0; x >= -200 * width; x -= 10) {
			scale.updatePanPosition(x, 0);
			scale.step();
			scale.updateRenderState(0);
			moves.look();
		}
		scale.endPan();
		settle([scale], [moves]);
		expect(moves.count).toBeGreaterThanOrEqual(2);
		expect(moves.count).toBeLessThanOrEqual(4);
	});

	it('does not move on a zoom-out from a minute at year 10 to the whole', () => {
		const scale = tenYears();
		show(scale, 10 * YEAR - 120, 60);
		expect(scale.queryOriginNow).not.toBe(0);
		const moves = new OriginMoves(scale);
		scale.domain.set([0, 10 * YEAR]);
		settle([scale], [moves]);
		expect(moves.count).toBe(0);
	});

	it('goes back to 0 once, on a jump to a narrow view near t0', () => {
		const scale = tenYears();
		show(scale, 5 * YEAR, HOUR);
		expect(scale.queryOriginNow).not.toBe(0);
		const moves = new OriginMoves(scale);
		scale.domain.set([86400, 86400 + HOUR]);
		settle([scale], [moves]);
		expect(moves.count).toBe(1);
		expect(scale.queryOriginNow).toBe(0);
	});

	it('follows a grab mid-jump back to the view under the pointer', () => {
		const scale = tenYears();
		show(scale, YEAR, HOUR);
		const moves = new OriginMoves(scale);
		scale.domain.set([9 * YEAR, 9 * YEAR + HOUR]);
		for (let i = 0; i < 8; i++) {
			scale.step();
			scale.updateRenderState(0);
		}
		moves.look();
		expect(moves.count).toBe(1);
		// Somewhere between: the grab makes it the target, and the origin follows.
		const [lo] = scale.domain.current;
		expect(lo).toBeGreaterThan(YEAR + 64 * HOUR);
		expect(lo).toBeLessThan(9 * YEAR - 64 * HOUR);
		scale.setPanContext({ screenSize: 1000, axis: 'x', initialScreenPos: 0 });
		moves.look();
		expect(moves.count).toBe(2);
		const [a, b] = scale.domain.target;
		expect(Math.abs(scale.queryOriginNow - (a + b) / 2)).toBeLessThanOrEqual(b - a);
		scale.endPan();
	});
});

describe('one time scale shared by two charts', () => {
	it('moves its origin once for both, whichever chart drives it', () => {
		const registry = new ScaleRegistry();
		const chart = (id: string) =>
			new ChartScales({
				gpuCoordinator: {} as never,
				scaleRegistry: registry,
				layout: { chartId: id } as never
			});
		const onTime = (scales: ChartScales, markId: string) => {
			scales.registerScaleType('x', 'time', SCALE_PRIORITIES.MANDATE, markId, {}, 'when', {
				table: 'events'
			});
			return scales.xScaleState as TimeScaleState;
		};
		const a = onTime(chart('a'), 'ma');
		const b = onTime(chart('b'), 'mb');
		expect(a).toBe(b);
		a.entered = true;
		a.addDatetimeExtent([new Date(T0), new Date(T0 + 10 * YEAR * 1000)], 'ma', {
			instant: true
		});
		show(a, YEAR, HOUR);
		const moves = new OriginMoves(b);
		a.domain.set([9 * YEAR, 9 * YEAR + HOUR]);
		settle([a], [moves]);
		expect(moves.count).toBe(1);
		expect(b.queryOrigin).toBe(a.queryOriginNow);
	});
});

describe('a t0 move', () => {
	it('keeps a held view on its instants: no sweep, no second origin move', () => {
		const scale = tenYears();
		show(scale, 9 * YEAR, HOUR);
		scale.setExternalDomain(9 * YEAR, 9 * YEAR + HOUR);
		settle([scale]);
		const instant = scale.offsetToDate(scale.domain.current[0])!.getTime();
		const origin = scale.originSeconds! + scale.queryOriginNow;

		scale.addDatetimeExtent([new Date(T0 - YEAR * 1000), new Date(T0)], 'n', { instant: true });
		expect(scale.offsetToDate(scale.domain.current[0])!.getTime()).toBe(instant);
		expect(scale.offsetToDate(scale.domain.target[0])!.getTime()).toBe(instant);
		// The query origin names an instant within a view of the old one's.
		expect(Math.abs(scale.originSeconds! + scale.queryOriginNow - origin)).toBeLessThanOrEqual(
			HOUR
		);
		const moves = new OriginMoves(scale);
		expect(scale.isAtRest()).toBe(true);
		settle([scale], [moves]);
		expect(moves.count).toBe(0);
		expect(scale.offsetToDate(scale.domain.current[0])!.getTime()).toBe(instant);
	});

	it('moves a drag in progress with it: the next pan step does not jump', () => {
		const scale = tenYears();
		show(scale, 5 * YEAR, HOUR);
		scale.setPanContext({ screenSize: 1000, axis: 'x', initialScreenPos: 0 });
		scale.updatePanPosition(-100, 0);
		const before = scale.offsetToDate(scale.domain.target[0])!.getTime();
		scale.addDatetimeExtent([new Date(T0 - YEAR * 1000), new Date(T0)], 'n', { instant: true });
		scale.updatePanPosition(-100, 0);
		expect(scale.offsetToDate(scale.domain.target[0])!.getTime()).toBeCloseTo(before, -1);
		scale.endPan();
	});

	it('resets an unheld view to a new extent of the same width (the extent moved with t0)', () => {
		const scale = tenYears();
		// A reload: the data now a year later, [2016, 2026]. t0 moves a year on.
		scale.addDatetimeExtent([new Date(T0 + YEAR * 1000), new Date(T0 + 11 * YEAR * 1000)], 'm', {
			instant: true
		});
		expect(scale.t0!.getTime()).toBe(T0 + YEAR * 1000);
		// The new extent (niced), not the old one held on its instants: [2015, 2025].
		const [lo, hi] = scale.domain.current;
		expect(scale.offsetToDate(lo)!.getTime()).toBeLessThanOrEqual(T0 + YEAR * 1000);
		expect(scale.offsetToDate(lo)!.getTime()).toBeGreaterThan(T0);
		expect(scale.offsetToDate(hi)!.getTime()).toBeGreaterThanOrEqual(T0 + 11 * YEAR * 1000);
	});

	it('leaves an overview and its linked detail on the same instants, the link not set again', () => {
		const overview = tenYears();
		const detail = tenYears();
		const window = new BrushWindow();
		window.set(overview, 9 * YEAR, 9 * YEAR + HOUR, 'brush');
		linkSelectionForward(window, detail);
		settle([detail]);
		linkSelectionBackward(detail, window);
		const brushed = () => overview.offsetToDate(window.rangeOn(overview)![0])!.getTime();
		const brush = brushed();
		const view = detail.offsetToDate(detail.domain.target[0])!.getTime();
		const moves = new OriginMoves(detail);

		let sets = 0;
		const set = detail.setExternalDomain.bind(detail);
		detail.setExternalDomain = (lo, hi) => {
			sets++;
			set(lo, hi);
		};
		// The overview's t0 a year earlier, the brush held.
		overview.addDatetimeExtent([new Date(T0 - YEAR * 1000), new Date(T0)], 'n', {
			instant: true
		});
		// What effects A and B find when they rerun on it.
		linkSelectionForward(window, detail);
		linkSelectionBackward(detail, window);
		settle([detail], [moves]);

		expect(sets).toBe(0);
		expect(moves.count).toBe(0);
		expect(brushed()).toBe(brush);
		expect(detail.offsetToDate(detail.domain.target[0])!.getTime()).toBe(view);
	});
});
