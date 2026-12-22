import { describe, it, expect } from 'vitest';
import { wheelZoomFactor } from '$lib/interactors/wheel';
import { LinearScaleState } from './LinearScaleState.svelte';
import { LogScaleState } from './LogScaleState.svelte';
import { SymlogScaleState } from './SymlogScaleState.svelte';

/**
 * A wheel event of any size leaves an axis with a finite domain that comes to
 * rest. Merged events reach a deltaY of several hundred, which as
 * `1 - deltaY * 0.0025` was a factor of zero or less, and a domain of NaN.
 */

const EXTENT: [number, number] = [1, 1000];

const SCALES = [
	['linear', () => new LinearScaleState('x')],
	['log', () => new LogScaleState('x')],
	['symlog', () => new SymlogScaleState('x')]
] as const;

/** On screen, with a mark's extent to reset to. */
function onScreen<T extends LinearScaleState>(scale: T, extent = EXTENT): T {
	scale.addMark(extent, 'mark-1', { instant: true });
	scale.entered = true;
	scale.resetZoom(true);
	return scale;
}

function frames(scale: LinearScaleState, n: number): void {
	for (let i = 0; i < n; i++) {
		scale._applyInput();
		for (let j = 0; j < 3; j++) scale.step();
		scale.updateRenderState(0);
	}
}

function expectFinite(s: LinearScaleState): void {
	for (const v of [...s.domain.current, ...s.domain.target]) expect(v).toSatisfy(Number.isFinite);
}

for (const [name, make] of SCALES) {
	describe(`a wheel zoom (${name})`, () => {
		for (const deltaY of [399, 400, 401, 1200, 1e6, -400, -1e6]) {
			it(`keeps the domain finite, and rests, after a deltaY of ${deltaY}`, () => {
				const s = onScreen(make());
				expect(s.accumulateZoom(0.3, wheelZoomFactor(deltaY))).toBe(true);
				frames(s, 1);
				expectFinite(s);
				frames(s, 600);
				expectFinite(s);
				expect(s.isAtRest()).toBe(true);
			});
		}

		it('takes no factor that is not finite and positive', () => {
			const s = onScreen(make());
			const [lo, hi] = s.domain.target;
			for (const factor of [0, -0.5, NaN, Infinity]) {
				expect(s.accumulateZoom(0.3, factor)).toBe(false);
			}
			frames(s, 5);
			expect(s.domain.target).toEqual([lo, hi]);
			expectFinite(s);
		});

		it('takes no centre that is not finite', () => {
			const s = onScreen(make());
			const [lo, hi] = s.domain.target;
			expect(s.accumulateZoom(0 / 0, 0.8)).toBe(false);
			frames(s, 5);
			expect(s.domain.target).toEqual([lo, hi]);
		});

		it('keeps the domain finite however much one frame adds up to', () => {
			for (const extent of [EXTENT, [1, 1e15]] as [number, number][]) {
				for (const centre of [0, 0.3, 1]) {
					for (const deltaY of [400, -400]) {
						const s = onScreen(make(), extent);
						for (let i = 0; i < 1000; i++) s.accumulateZoom(centre, wheelZoomFactor(deltaY));
						frames(s, 1);
						expectFinite(s);
					}
				}
				const s = onScreen(make(), extent);
				s.accumulateZoom(0.3, 1e-310);
				frames(s, 1);
				expectFinite(s);
			}
		});

		it('is reset from a domain that is not finite', () => {
			const s = onScreen(make());
			const [lo, hi] = s.domain.target;
			s.domain.set([NaN, NaN]);
			frames(s, 1);
			expect(s.domain.current[0]).toBeNaN();
			s.resetZoom();
			expect(s.domain.current[0]).toBeCloseTo(lo, 6);
			expect(s.domain.current[1]).toBeCloseTo(hi, 6);
			expect(s.isAtRest()).toBe(true);
		});
	});
}
