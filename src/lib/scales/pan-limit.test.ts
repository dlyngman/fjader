import { describe, it, expect } from 'vitest';
import { LinearScaleState } from './LinearScaleState.svelte';
import { LogScaleState } from './LogScaleState.svelte';
import { SymlogScaleState } from './SymlogScaleState.svelte';

/**
 * A pan that reaches the axis's limit stops there: the view keeps its width on
 * screen, on every scale type. Kept in data units instead, a log axis zoomed.
 */

/** On screen at `extent`, able to pan `limit` widths past it. */
function onScreen<T extends LinearScaleState>(s: T, extent: [number, number], limit?: number): T {
	s.addMark(extent, 'mark-1', { instant: true });
	if (limit !== undefined) s.setPanLimit(limit);
	s.entered = true;
	s.resetZoom(true);
	return s;
}

/** The view's target in the units its pixels are uniform in. */
function target(s: LinearScaleState): [number, number] {
	const out = s.gpuTargetInto(new Float64Array(3), 0);
	return [out[0], out[1]];
}

const SCALES = [
	['linear', () => new LinearScaleState('x'), [0, 100]],
	['log', () => new LogScaleState('x'), [1, 1000]],
	['log, below 1', () => new LogScaleState('x'), [1e-4, 10]],
	['symlog', () => new SymlogScaleState('x'), [0, 1000]],
	['symlog, both signs', () => new SymlogScaleState('x'), [-1000, 50]]
] as [string, () => LinearScaleState, [number, number]][];

const W = 500;

for (const [name, make, extent] of SCALES) {
	describe(`a pan to the limit (${name})`, () => {
		for (const limit of [0, 0.5, undefined]) {
			it(`keeps the view's width${limit === undefined ? ', at the default limit' : `, at ${limit} widths`}`, () => {
				for (const direction of [1, -1]) {
					const s = onScreen(make(), extent, limit);
					const [a, b] = target(s);
					s.setPanContext({ screenSize: W, axis: 'x', initialScreenPos: 0 });
					let edge = NaN;
					// On past the limit: far beyond the default's ten widths.
					for (let widths = 0.25; widths < 40; widths *= 1.5) {
						s.updatePanPosition(direction * widths * W, 0);
						const [lo, hi] = target(s);
						expect(hi - lo).toBeCloseTo(b - a, 6);
						edge = lo;
					}
					// And it stays: more of the drag moves nothing.
					s.updatePanPosition(direction * 80 * W, 0);
					expect(target(s)[0]).toBeCloseTo(edge, 6);
					if (limit !== undefined) {
						expect(edge).toBeCloseTo(a - direction * limit * (b - a), 6);
					}
					s.endPan();
				}
			});
		}

		it('zoomed in, too', () => {
			const s = onScreen(make(), extent, 0.5);
			const [a, b] = target(s);
			s.accumulateZoom(0.3, 4);
			s._applyInput();
			const [c, d] = target(s);
			expect(d - c).toBeCloseTo((b - a) / 4, 6);
			s.setPanContext({ screenSize: W, axis: 'x', initialScreenPos: 0 });
			const [e, f] = target(s);
			s.updatePanPosition(100 * W, 0);
			const [lo, hi] = target(s);
			expect(hi - lo).toBeCloseTo(f - e, 6);
			expect(lo).toBeCloseTo(a - 0.5 * (b - a), 6);
		});

		it('and a zoom out to the limit shows all of it', () => {
			const s = onScreen(make(), extent, 0.5);
			const [a, b] = target(s);
			for (let i = 0; i < 20; i++) {
				s.accumulateZoom(0.9, 0.5);
				s._applyInput();
			}
			const [lo, hi] = target(s);
			expect(lo).toBeCloseTo(a - 0.5 * (b - a), 6);
			expect(hi).toBeCloseTo(b + 0.5 * (b - a), 6);
		});
	});
}

describe('the default limit', () => {
	for (const [name, make, extent] of [
		['linear', () => new LinearScaleState('x'), [0, 100]],
		['log', () => new LogScaleState('x'), [1, 100]],
		['symlog', () => new SymlogScaleState('x'), [0, 100]]
	] as [string, () => LinearScaleState, [number, number]][]) {
		it(`is set by a first extent equal to the scale's placeholder (${name})`, () => {
			const s = onScreen(make(), extent);
			expect(s.domainLimits.min).toBeGreaterThan(-Infinity);
			expect(s.domainLimits.max).toBeLessThan(Infinity);
		});
	}

	it('stops a log axis where it can still show the view, not past it', () => {
		// Ten widths below [1, 1000] is 1e-30; the scale shows nothing under 1e-10.
		const s = onScreen(new LogScaleState('x'), [1, 1000]);
		s.setPanContext({ screenSize: W, axis: 'x', initialScreenPos: 0 });
		s.updatePanPosition(8 * W, 0);
		const [lo, hi] = s.domain.target;
		expect(Math.log10(lo)).toBeCloseTo(-10, 6);
		expect(Math.log10(hi)).toBeCloseTo(-7, 6);
	});

	for (const [name, make, extent] of SCALES) {
		it(`keeps every tick one the GPU can place (${name})`, () => {
			for (const direction of [1, -1]) {
				const s = onScreen(make(), extent);
				for (let drag = 0; drag < 40; drag++) {
					s.setPanContext({ screenSize: W, axis: 'x', initialScreenPos: 0 });
					s.updatePanPosition(direction * 0.7 * W, 0);
					s.endPan();
					s.domain.set(s.domain.target, { instant: true });
					const ticks = s.tickFrame(5);
					expect(ticks.length).toBeGreaterThan(0);
					// They are sent as f32, which ends at 3.4e38.
					for (const tick of ticks) {
						expect(Number.isFinite(Math.fround(tick.value))).toBe(true);
						if (tick.value !== 0) expect(Math.fround(tick.value)).not.toBe(0);
					}
				}
			}
		});
	}

	it('is finite over an extent as wide as a symlog axis can be', () => {
		const s = onScreen(new SymlogScaleState('x'), [-1e250, 1e250]);
		s.setPanContext({ screenSize: W, axis: 'x', initialScreenPos: 0 });
		for (const x of [5 * W, -5 * W]) {
			s.updatePanPosition(x, 0);
			for (const v of s.domain.target) expect(Number.isFinite(v)).toBe(true);
		}
	});
});
