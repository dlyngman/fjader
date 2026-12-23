import { describe, it, expect } from 'vitest';
import { TimeScaleState } from './TimeScaleState.svelte';

/**
 * Where a period's label stands: at the plot's edge while its axis moves, under
 * the first tick in it at rest (periodGlide), and with the tick its period
 * begins at (tickRows).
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
	/** The labels as an axis writes them now: the period, its first tick and whether it begins there. */
	const labels = () => {
		const ticks = s.getTicks(5);
		const month = (at: number) => s.offsetToDate(at)!.toISOString().slice(0, 7);
		return s.tickRows(ticks, 5, null).periods.map((p) => ({
			text: p.text,
			first: month(ticks[p.tick]),
			begins: p.begins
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
		expect(labels()).toEqual([{ text: '2024', first: '2024-03', begins: false }]);
		expect(s.periodGlide).toBe(1);
	});

	it('glides to the edge as a drag moves the axis, and back after it', () => {
		const { s, loop, drag, settle } = axis();
		drag(60);
		// The view rests, but the drag is not over.
		expect(loop.animating.size).toBe(0);
		expect(s.periodGlide).toBe(0);
		s.endPan();
		// 150 ms, at 120 frames a second.
		for (let i = 0; i < 18; i++) loop.frame();
		expect(s.periodGlide).toBeGreaterThan(0.97);
		settle();
		expect(s.periodGlide).toBe(1);
	});

	it('does not move for a press that moves nothing', () => {
		const { s, loop, settle } = axis();
		s.setPanContext({ screenSize: PLOT, axis: 'x', initialScreenPos: 0 });
		for (let i = 0; i < 10; i++) loop.frame();
		expect(s.periodGlide).toBe(1);
		s.endPan();
		settle();
		expect(s.periodGlide).toBe(1);
	});

	it('goes on from where it is, grabbed as it glides back', () => {
		const { s, loop, drag } = axis();
		drag(60);
		s.endPan();
		for (let i = 0; i < 4; i++) loop.frame();
		const before = s.periodGlide;
		s.setPanContext({ screenSize: PLOT, axis: 'x', initialScreenPos: 0 });
		s.updatePanPosition(5, 0);
		loop.frame();
		expect(Math.abs(s.periodGlide - before)).toBeLessThan(0.2);
	});

	it('goes with the tick its period begins at, panned either way', () => {
		const { labels, drag } = axis();
		drag(-40);
		expect(labels()).toEqual([{ text: '2024', first: '2024-01', begins: true }]);
		drag(-40);
		expect(labels()).toEqual([
			{ text: '2023', first: '2023-12', begins: false },
			{ text: '2024', first: '2024-01', begins: true }
		]);
	});

	it('does not glide on a scale with no axis in two rows', () => {
		const loop = new Loop();
		const s = new TimeScaleState('t', [0, 1], 'time', [1, 1e12], {}, loop as never);
		s.entered = true;
		s.addDatetimeExtent([new Date(0), new Date(1e12)], 'm', { instant: true });
		s.accumulateZoom(0.5, 0.5);
		for (let i = 0; i < 5; i++) loop.frame();
		expect(s.periodGlide).toBe(1);
	});
});
