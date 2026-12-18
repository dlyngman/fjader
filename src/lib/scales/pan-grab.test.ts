import { describe, it, expect } from 'vitest';
import { LinearScaleState } from './LinearScaleState.svelte';
import { LogScaleState } from './LogScaleState.svelte';
import { DT } from '$lib/animation/Spring';

/**
 * A drag that grabs a zoom still settling takes over from the domain as
 * drawn, and stops the zoom there: the span stays the one under the pointer
 * from the first frame (a pure pan, which a pan image can show), and a pan's
 * momentum is kept.
 */

function onScreen<T extends LinearScaleState>(scale: T, lo: number, hi: number): T {
	scale.entered = true;
	scale.domain.set([lo, hi], { instant: true });
	return scale;
}

function frames(scale: LinearScaleState, n: number): void {
	for (let i = 0; i < n; i++) {
		scale._applyInput();
		scale.step();
		scale.updateRenderState(0);
	}
}

/** The span in the GPU params' units (one over p3): what a zoom changes. */
const span = (s: LinearScaleState) => s.gpuState.domainMax - s.gpuState.domainMin;

describe('a grab mid-zoom', () => {
	for (const [name, make, lo, hi] of [
		['linear', () => new LinearScaleState('x'), 0, 100],
		['log', () => new LogScaleState('x'), 1, 1000]
	] as const) {
		it(`stops the zoom where it is drawn (${name})`, () => {
			const s = onScreen(make(), lo, hi);
			s.accumulateZoom(0.5, 2);
			frames(s, 6); // part-way: the span still moving
			const before = span(s);
			frames(s, 1);
			expect(span(s)).not.toBeCloseTo(before, 6);
			s.setPanContext({ screenSize: 500, axis: 'x', initialScreenPos: 0 });
			const grabbed = span(s);
			for (let i = 0; i < 40; i++) {
				frames(s, 1);
				expect(span(s)).toBeCloseTo(grabbed, 6);
			}
		});
	}

	it('drops a wheel step not yet applied', () => {
		const s = onScreen(new LinearScaleState('x'), 0, 100);
		frames(s, 2);
		s.accumulateZoom(0.5, 2);
		s.setPanContext({ screenSize: 500, axis: 'x', initialScreenPos: 0 });
		frames(s, 20);
		expect(span(s)).toBeCloseTo(100, 6);
	});

	it('moves the view by the drag, in the plot the pointer is over', () => {
		const s = onScreen(new LinearScaleState('x'), 0, 100);
		s.accumulateZoom(0.5, 2);
		// Frames as the loop runs them: six steps, drawn extrapolated into the
		// next (by under a step), so the span drawn is not the spring's.
		for (let f = 0; f < 3; f++) {
			s._applyInput();
			for (let i = 0; i < 6; i++) s.step();
			s.updateRenderState(DT * 0.99);
		}
		s.setPanContext({ screenSize: 500, axis: 'x', initialScreenPos: 0 });
		const [lo, hi] = s.domain.target;
		s.updatePanPosition(-100, 0);
		const moved = ((s.domain.target[0] - lo) / (hi - lo)) * 500;
		expect(moved).toBeCloseTo(100, 6);
		s.endPan();
	});
});
