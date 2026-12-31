import { describe, it, expect } from 'vitest';
import { wheelZoomFactor } from '$lib/interactors/wheel';
import { valueUnderPointer } from './HoverPoint.svelte';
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

for (const [name, make] of SCALES) {
	describe(`a zoom in to its limit (${name})`, () => {
		const SIZE = 1000;
		const settle = (s: LinearScaleState) => frames(s, 400);
		/** How many times nearer than the whole extent the view is, on screen. */
		const zoomedIn = (s: LinearScaleState) => {
			const whole = onScreen(make());
			const [a, b] = s.domain.target;
			return SIZE / (whole.scaleDataToScreen(b, SIZE) - whole.scaleDataToScreen(a, SIZE));
		};

		for (const at of [0, 0.2, 0.5, 0.83, 1]) {
			it(`holds what is under the pointer, ${at} along, and stops there`, () => {
				const s = onScreen(make());
				s.setZoomLimit(50);
				const value = s.invertScreenToData(at * SIZE, SIZE);
				for (let i = 0; i < 12; i++) {
					s.accumulateZoom(at, 1.7);
					settle(s);
					expect(s.scaleDataToScreen(value, SIZE)).toBeCloseTo(at * SIZE, 3);
				}
				expect(zoomedIn(s)).toBeCloseTo(50, 6);
				const [lo, hi] = s.domain.target;
				for (let i = 0; i < 20; i++) {
					s.accumulateZoom(at, 1.7);
					frames(s, 1);
				}
				settle(s);
				expect(s.domain.target[0]).toBeCloseTo(lo, 9);
				expect(s.domain.target[1]).toBeCloseTo(hi, 9);
			});
		}

		it('goes out again from there', () => {
			const s = onScreen(make());
			s.setZoomLimit(50);
			for (let i = 0; i < 20; i++) {
				s.accumulateZoom(0.3, 1.7);
				frames(s, 1);
			}
			settle(s);
			s.accumulateZoom(0.3, 0.5);
			settle(s);
			expect(zoomedIn(s)).toBeCloseTo(25, 6);
		});

		it('moves nothing from a view already nearer, but out', () => {
			const s = onScreen(make());
			s.setZoomLimit(50);
			s.accumulateZoom(0.3, 40);
			settle(s);
			s.setZoomLimit(10);
			const near = [...s.domain.target];
			s.accumulateZoom(0.8, 1.2);
			settle(s);
			expect([...s.domain.target]).toEqual(near);
			s.accumulateZoom(0.8, 0.5);
			settle(s);
			expect(zoomedIn(s)).toBeCloseTo(20, 6);
		});
	});

	describe(`the value under a pointer that stands still (${name})`, () => {
		const SIZE = 800;
		it('is kept through a zoom around it, and is another once the view has moved', () => {
			const s = onScreen(make());
			const value = s.invertScreenToData(200, SIZE);
			for (let i = 0; i < 30; i++) {
				s.accumulateZoom(200 / SIZE, 1.1);
				frames(s, 400);
				expect(valueUnderPointer(s, value, 200, SIZE, false)).toBeNull();
			}
			s.resetZoom(true);
			s.accumulateZoom(0.9, 4);
			frames(s, 400);
			const now = valueUnderPointer(s, value, 200, SIZE, false);
			expect(now).not.toBeNull();
			expect(s.scaleDataToScreen(now!, SIZE)).toBeCloseTo(200, 6);
		});

		it('is asked for the other way up on a y axis, and not of a plot with no size', () => {
			const s = onScreen(make());
			const value = s.invertScreenToData(200, SIZE, true);
			expect(valueUnderPointer(s, value, 200, SIZE, true)).toBeNull();
			expect(valueUnderPointer(s, value, 200, SIZE, false)).not.toBeNull();
			expect(valueUnderPointer(s, value, 0, 0, true)).toBeNull();
		});
	});
}
