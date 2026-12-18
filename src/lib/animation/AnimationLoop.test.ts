import { afterEach, describe, it, expect, vi } from 'vitest';
import { AnimationLoop } from './AnimationLoop';
import { DT } from './Spring';

describe('the first frame', () => {
	afterEach(() => vi.unstubAllGlobals());

	it('stamped before start() read the clock steps nothing and owes nothing', () => {
		let frame: ((time: number) => void) | null = null;
		vi.stubGlobal('requestAnimationFrame', (cb: (time: number) => void) => {
			frame = cb;
			return 1;
		});
		vi.stubGlobal('cancelAnimationFrame', () => {});
		vi.spyOn(performance, 'now').mockReturnValue(1000);

		let steps = 0;
		const loop = new AnimationLoop({ onPhysicsStep: () => steps++, onRender: () => {} });
		loop.start();
		// A rAF timestamp is when the frame began: before start()'s now().
		const early = 1000 - 5 * DT * 1000;
		frame!(early);
		expect(loop.lastDelta).toBe(0);
		expect(loop.accumulator).toBe(0);
		// The next frame, one and a half steps on, takes one step (a negative
		// debt would have swallowed it).
		frame!(early + 1.5 * DT * 1000);
		expect(steps).toBe(1);
		loop.destroy();
	});
});
