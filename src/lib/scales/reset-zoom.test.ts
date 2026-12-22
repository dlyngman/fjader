import { describe, it, expect } from 'vitest';
import { LinearScaleState } from './LinearScaleState.svelte';
import { LogScaleState } from './LogScaleState.svelte';
import { SymlogScaleState } from './SymlogScaleState.svelte';

/**
 * A reset the user asks for (a double click) springs back from wherever the
 * view was panned to. New data the view shows nothing of (another column on
 * the axis) snaps: the way there means nothing.
 */

const SCALES = [
	['linear', () => new LinearScaleState('x')],
	['log', () => new LogScaleState('x')],
	['symlog', () => new SymlogScaleState('x')]
] as [string, () => LinearScaleState][];

for (const [name, make] of SCALES) {
	describe(`a view panned off its data (${name})`, () => {
		const pannedOff = () => {
			const s = make();
			s.addMark([1, 1000], 'mark-1', { instant: true });
			s.setReady();
			s.entered = true;
			s.resetZoom(true);
			const home = [...s.domain.target];
			s.setPanContext({ screenSize: 500, axis: 'x', initialScreenPos: 0 });
			s.updatePanPosition(-1500, 0);
			s.endPan();
			s.domain.set(s.domain.target, { instant: true });
			expect(s.domain.current[0]).toBeGreaterThan(home[1]);
			return { s, home, off: [...s.domain.current] };
		};
		const frame = (s: LinearScaleState) => {
			for (let i = 0; i < 3; i++) s.step();
			s.updateRenderState(0);
		};

		it('springs back on a reset', () => {
			const { s, home, off } = pannedOff();
			s.resetZoom();
			expect([...s.domain.current]).toEqual(off);
			frame(s);
			expect(s.domain.current[0]).toBeLessThan(off[0]);
			expect(s.domain.current[0]).toBeGreaterThan(home[0]);
			for (let i = 0; i < 600 && !s.isAtRest(); i++) frame(s);
			expect(s.isAtRest()).toBe(true);
			expect(s.domain.target[0]).toBeCloseTo(home[0], 6);
			expect(s.domain.target[1]).toBeCloseTo(home[1], 6);
		});

		it('snaps to new data it shows nothing of', () => {
			const { s } = pannedOff();
			s.addMark([1, 500], 'mark-1');
			expect(s.domain.current[0]).toBeCloseTo(s.domain.target[0], 6);
			expect(s.domain.current[1]).toBeCloseTo(s.domain.target[1], 6);
		});
	});
}
