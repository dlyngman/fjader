import { describe, it, expect } from 'vitest';
import { TimeScaleState } from './TimeScaleState.svelte';

/**
 * What a period's label rides with while its axis moves (tickRows' anchor), and
 * its glide under the first tick once the axis rests (periodGlide).
 */
const DAY = 86400;
const PLOT = 1000;

interface Animated {
	step(): void;
	updateRenderState(dt: number): void;
	isAtRest(): boolean;
	_markAtRest(): void;
}

/** The coordinator's loop, by hand: frames of what animates, as GPUCoordinator runs them. */
class Loop {
	animating = new Set<Animated>();
	addAnimatingScale(scale: Animated) {
		this.animating.add(scale);
	}
	addAnimatedSource(clock: Animated) {
		this.animating.add(clock);
	}
	removeAnimatedSource(clock: Animated) {
		this.animating.delete(clock);
	}
	removeAnimatingScale(scale: Animated) {
		this.animating.delete(scale);
	}
	invalidateChart() {}
	frame() {
		for (const a of [...this.animating]) {
			for (let i = 0; i < 3; i++) a.step();
			a.updateRenderState(0);
			if (a.isAtRest()) {
				this.animating.delete(a);
				a._markAtRest();
			}
		}
	}
}

function axis() {
	const loop = new Loop();
	const s = new TimeScaleState('t', [0, 1], 'time', [1, 1e12], {}, loop as never);
	s.entered = true;
	const extent: [Date, Date] = [new Date('1990-01-01T00:00Z'), new Date('2040-01-01T00:00Z')];
	s.addDatetimeExtent(extent, 'm', { instant: true });
	const lo = s.dateToOffset('2024-02-10T00:00Z')!;
	s.domain.set([lo, lo + 150 * DAY], { instant: true });
	/** The labels as an axis writes them now: the period, its first tick and its anchor, as months. */
	const labels = () => {
		const ticks = s.getTicks(5);
		const month = (at: number) => s.offsetToDate(at)!.toISOString().slice(0, 7);
		return s.tickRows(ticks, 5, null).periods.map((p) => ({
			text: p.text,
			first: month(ticks[p.tick]),
			anchor: month(p.anchor)
		}));
	};
	/** Drag by `days`, frame by frame, the axis writing its labels on each. */
	const drag = (days: number) => {
		s.setPanContext({ screenSize: PLOT, axis: 'x', initialScreenPos: 0 });
		for (let i = 1; i <= 60; i++) {
			s.updatePanPosition(((-days / 150) * PLOT * i) / 60, 0);
			loop.frame();
			labels();
		}
		for (let i = 0; i < 400; i++) loop.frame();
		labels();
	};
	const settle = () => {
		for (let i = 0; i < 2000 && loop.animating.size > 0; i++) loop.frame();
	};
	labels();
	return { s, loop, labels, drag, settle };
}

describe('a period’s label while its axis moves', () => {
	it('is under the first tick at rest', () => {
		const { s, labels } = axis();
		expect(labels()).toEqual([{ text: '2024', first: '2024-03', anchor: '2024-03' }]);
		expect(s.periodGlide).toBe(1);
	});

	it('rides with the tick it was under, and glides to the first one after the drag', () => {
		const { s, labels, drag, settle, loop } = axis();
		drag(60);
		expect(labels()).toEqual([{ text: '2024', first: '2024-05', anchor: '2024-03' }]);
		// The view rests, but the drag is not over.
		expect(loop.animating.size).toBe(0);
		expect(s.periodGlide).toBe(0);
		s.endPan();
		loop.frame();
		expect(s.periodGlide).toBeGreaterThan(0);
		expect(s.periodGlide).toBeLessThan(1);
		// 150 ms, at 120 frames a second.
		for (let i = 1; i < 18; i++) loop.frame();
		expect(s.periodGlide).toBeGreaterThan(0.97);
		settle();
		expect(s.periodGlide).toBe(1);
		expect(labels()).toEqual([{ text: '2024', first: '2024-05', anchor: '2024-05' }]);
	});

	it('has nothing to glide after a drag that keeps its tick', () => {
		const { s, drag, loop } = axis();
		drag(10);
		s.endPan();
		expect(s.periodGlide).toBe(1);
		expect(loop.animating.size).toBe(0);
	});

	it('rides on when dragged back past earlier ticks', () => {
		const { labels, drag } = axis();
		drag(-35);
		expect(labels()).toEqual([{ text: '2024', first: '2024-02', anchor: '2024-03' }]);
	});

	it('of a new period rides with the first tick it came with', () => {
		const { labels, drag } = axis();
		drag(200);
		expect(labels()).toEqual([
			{ text: '2024', first: '2024-09', anchor: '2024-03' },
			{ text: '2025', first: '2025-01', anchor: '2025-01' }
		]);
	});

	it('grabbed as it glides rides on from where it is', () => {
		const { s, labels, drag, loop } = axis();
		drag(60);
		s.endPan();
		for (let i = 0; i < 4; i++) loop.frame();
		s.setPanContext({ screenSize: PLOT, axis: 'x', initialScreenPos: 0 });
		expect(s.periodGlide).toBe(0);
		// Between the view's start, April 10, and the first tick, May 1.
		expect(labels()[0].anchor).toBe('2024-04');
	});
});
