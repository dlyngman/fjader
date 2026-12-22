import { describe, it, expect } from 'vitest';
import { LinearScaleState } from './LinearScaleState.svelte';
import { LogScaleState } from './LogScaleState.svelte';
import { SymlogScaleState } from './SymlogScaleState.svelte';

/**
 * extentSpan: the whole of which a view is a part, in the units the shaders
 * have the view in. An area divides the two for how many of its points are in
 * view (its auto-dots fade by it).
 */

const SCALES = [
	['linear', () => new LinearScaleState('x')],
	['log', () => new LogScaleState('x')],
	['symlog', () => new SymlogScaleState('x')],
	[
		'symlog, constant 50',
		() => new SymlogScaleState('x', undefined, undefined, undefined, { constant: 50 })
	]
] as [string, () => LinearScaleState][];

/** The part of the extent in view, as the shader works it out. */
const inView = (s: LinearScaleState) =>
	(s.gpuState.domainMax - s.gpuState.domainMin) / s.extentSpan;

for (const [name, make] of SCALES) {
	describe(`extentSpan (${name})`, () => {
		const onScreen = () => {
			const s = make();
			s.addMark([1, 1e6], 'mark-1', { instant: true });
			s.entered = true;
			s.resetZoom(true);
			return s;
		};

		it('is all of the view over the whole extent, and a quarter zoomed in by four', () => {
			const s = onScreen();
			expect(inView(s)).toBeCloseTo(1, 9);
			s.accumulateZoom(0.5, 4);
			s._applyInput();
			s.domain.set(s.domain.target, { instant: true });
			expect(inView(s)).toBeCloseTo(0.25, 6);
		});

		it('follows the data and a pinned end', () => {
			const s = onScreen();
			const before = s.extentSpan;
			s.addMark([1, 1e8], 'mark-1', { instant: true });
			expect(s.extentSpan).toBeGreaterThan(before);
			expect(inView(s)).toBeCloseTo(1, 9);
			s.setPinnedDomain([10, 1000]);
			s.resetZoom(true);
			expect(inView(s)).toBeCloseTo(1, 9);
		});
	});
}

it('is known when the first extent is the placeholder a scale starts with', () => {
	const s = new LinearScaleState('x');
	expect(s.extentSpan).toBe(0);
	s.addMark([0, 100], 'mark-1', { instant: true });
	expect(s.extentSpan).toBe(100);
});
