import { describe, it, expect } from 'vitest';
import { LinearScaleState } from './LinearScaleState.svelte';
import { LogScaleState } from './LogScaleState.svelte';

/** A scale on screen: entered, at [lo, hi]. */
function onScreen<T extends LinearScaleState>(scale: T, lo: number, hi: number): T {
	scale.entered = true;
	scale.domain.set([lo, hi], { instant: true });
	return scale;
}

/**
 * Drive the scale as GPUCoordinator's loop does: a physics step, the frame's
 * render state, and at rest the scale is told so before the frame is drawn.
 * Returns the frames it took.
 */
function settle(scale: LinearScaleState, cap = 5000): number {
	for (let frame = 1; frame <= cap; frame++) {
		scale.step();
		scale.updateRenderState(0);
		if (scale.isAtRest()) {
			scale._markAtRest();
			return frame;
		}
	}
	return Infinity;
}

describe('a domain spring at rest', () => {
	it('lands exactly on a target it rises to, keeping the end tick', () => {
		const scale = onScreen(new LinearScaleState('y', [0, 4000]), 0, 2000);
		scale.domain.set([0, 4000]);
		settle(scale);
		expect([...scale.domain.current]).toEqual([0, 4000]);
		expect(scale.getTicks(5)).toContain(4000);
	});

	it('lands exactly on a target it falls to', () => {
		const scale = onScreen(new LinearScaleState('y', [0, 4000]), 0, 5000);
		scale.domain.set([0, 4000]);
		settle(scale);
		expect([...scale.domain.current]).toEqual([0, 4000]);
	});

	it('takes the same number of frames whatever the span', () => {
		const frames = [1, 4000, 1e9].map((span) => {
			const scale = onScreen(new LinearScaleState('y', [0, span]), 0, span / 2);
			scale.domain.set([0, span]);
			return settle(scale);
		});
		expect(frames[1]).toBe(frames[0]);
		expect(frames[2]).toBe(frames[0]);
		// 499 physics steps for [0, 4000] with the old fixed 1e-6; 255 now.
		expect(frames[0]).toBeLessThan(300);
	});

	it('settles away from zero as fast as at zero', () => {
		const near = onScreen(new LinearScaleState('y', [0, 10]), 0, 5);
		near.domain.set([0, 10]);
		const far = onScreen(new LinearScaleState('y', [1e6, 1e6 + 10]), 1e6, 1e6 + 5);
		far.domain.set([1e6, 1e6 + 10]);
		expect(settle(far)).toBe(settle(near));
		expect([...far.domain.current]).toEqual([1e6, 1e6 + 10]);
	});

	it('lands on the target of a log scale', () => {
		const scale = onScreen(new LogScaleState('y', [1, 1000]), 1, 100);
		scale.domain.set([1, 1000]);
		settle(scale);
		const [lo, hi] = scale.domain.current;
		expect(lo).toBeCloseTo(1, 9);
		expect(hi).toBeCloseTo(1000, 9);
	});
});
