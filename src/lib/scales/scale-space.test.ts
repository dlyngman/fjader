import { describe, it, expect } from 'vitest';
import {
	LINEAR_SPACE,
	LOG_SPACE,
	fromSpace,
	sameSpace,
	spaceKey,
	toSpace,
	type ScaleSpace
} from './scale-space';
import { LinearScaleState } from './LinearScaleState.svelte';
import { LogScaleState } from './LogScaleState.svelte';
import { SymlogScaleState } from './SymlogScaleState.svelte';

const symlog = (constant: number): ScaleSpace => ({ kind: 'symlog', constant });

describe('a scale’s space', () => {
	it('goes there and back', () => {
		for (const [space, values] of [
			[LINEAR_SPACE, [-5, 0, 3.5]],
			[LOG_SPACE, [1e-12, 1, 42, 1e9]],
			[symlog(1), [-1e6, -0.5, 0, 0.5, 1e6]],
			[symlog(100), [-1e6, -0.5, 0, 0.5, 1e6]]
		] as const) {
			for (const v of values) {
				expect(Math.abs(fromSpace(space, toSpace(space, v)) - v)).toBeLessThanOrEqual(
					Math.abs(v) * 1e-13
				);
			}
		}
	});

	it('does not clamp what a log axis has no place for', () => {
		expect(toSpace(LOG_SPACE, 0)).toBe(-Infinity);
		expect(toSpace(LOG_SPACE, -1)).toBeNaN();
	});

	it('is told apart by its kind and its constant', () => {
		const all = [LINEAR_SPACE, LOG_SPACE, symlog(1), symlog(10)];
		for (const a of all) {
			for (const b of all) expect(sameSpace(a, b)).toBe(a === b);
		}
		expect(sameSpace(symlog(10), symlog(10))).toBe(true);
		expect(new Set(all.map(spaceKey)).size).toBe(4);
	});

	it('is the one the scale is drawn in, and one object', () => {
		const drawn = (s: LinearScaleState) => {
			s.addMark([2, 5000], 'mark-1', { instant: true });
			s.entered = true;
			s.resetZoom(true);
			const [lo, hi] = s.domain.current;
			expect(s.gpuState.domainMin).toBeCloseTo(toSpace(s.space, lo), 9);
			expect(s.gpuState.domainMax).toBeCloseTo(toSpace(s.space, hi), 9);
			expect(s.space).toBe(s.space);
		};
		drawn(new LinearScaleState('x'));
		drawn(new LogScaleState('x'));
		drawn(new SymlogScaleState('x'));
		drawn(new SymlogScaleState('x', undefined, undefined, undefined, { constant: 50 }));
	});
});
