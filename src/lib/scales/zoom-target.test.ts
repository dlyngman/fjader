import { describe, it, expect } from 'vitest';
import { LinearScaleState } from './LinearScaleState.svelte';
import { LogScaleState } from './LogScaleState.svelte';

/**
 * gpuTargetInto: where a zoom under way will rest, in the units the GPU
 * params are in. A pan image is drawn there ahead of the zoom, so it must be
 * the params the scale has once it rests, from the zoom's first frame.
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

describe('a zoom’s end', () => {
	for (const [name, make, lo, hi] of [
		['linear', () => new LinearScaleState('x'), 0, 100],
		['log', () => new LogScaleState('x'), 1, 1000]
	] as const) {
		it(`is the params the scale rests at (${name})`, () => {
			const s = onScreen(make(), lo, hi);
			const end = new Float64Array(6);
			s.gpuTargetInto(end, 3);
			expect(end[3]).toBeCloseTo(s.gpuState.domainMin, 9);
			expect(end[4]).toBeCloseTo(s.gpuState.domainMax, 9);
			expect(end[5]).toBeCloseTo(s.gpuState.domainScale, 9);

			s.accumulateZoom(0.5, 2);
			frames(s, 3); // under way: the params still far from the end
			s.gpuTargetInto(end, 3);
			expect(Math.abs(end[5] / s.gpuState.domainScale - 1)).toBeGreaterThan(0.1);
			const [p1, p2, p3] = [end[3], end[4], end[5]];
			for (let i = 0; i < 2000 && !s.isAtRest(); i++) frames(s, 1);
			s._markAtRest(); // as the coordinator does: onto the end exactly
			expect(s.gpuState.domainMin).toBeCloseTo(p1, 6);
			expect(s.gpuState.domainMax).toBeCloseTo(p2, 6);
			expect(s.gpuState.domainScale / p3).toBeCloseTo(1, 6);
		});
	}

	it('is approached as the scale says it will be, frames ahead', () => {
		const s = onScreen(new LinearScaleState('x'), 0, 100);
		s.accumulateZoom(0.5, 2);
		frames(s, 3);
		// Now: the params as drawn.
		const at = new Float64Array(3);
		s.gpuAheadInto(at, 0, 0);
		expect(at[0]).toBeCloseTo(s.gpuState.domainMin, 9);
		expect(at[1]).toBeCloseTo(s.gpuState.domainMax, 9);
		// Ten frames on: where ten frames take it (three physics steps a frame at 120 Hz).
		s.gpuAheadInto(at, 0, 10 / 120);
		for (let i = 0; i < 30; i++) s.step();
		s.updateRenderState(0);
		expect(at[0]).toBeCloseTo(s.gpuState.domainMin, 6);
		expect(at[1]).toBeCloseTo(s.gpuState.domainMax, 6);
		expect(at[2] / s.gpuState.domainScale).toBeCloseTo(1, 6);
	});
});
