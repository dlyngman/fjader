import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { GPUCoordinator } from './GPUCoordinator.svelte';
import { LinearScaleState } from '$lib/scales/LinearScaleState.svelte';

/**
 * A wheel event moves the axis in the frame it came before: its zoom is
 * applied ahead of that frame's physics steps, once, and also in a frame too
 * short to have any.
 */

let queued: ((time: number) => void)[] = [];
let time = 0;

beforeEach(() => {
	queued = [];
	time = 1000;
	vi.stubGlobal('requestAnimationFrame', (cb: (time: number) => void) => queued.push(cb));
	vi.stubGlobal('cancelAnimationFrame', () => {});
	vi.spyOn(performance, 'now').mockImplementation(() => time);
});
afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

function frame(ms: number): void {
	time += ms;
	const now = queued;
	queued = [];
	for (const cb of now) cb(time);
}

/** A scale on screen, in a loop kept running by another source. */
function setup() {
	const gpu = new GPUCoordinator();
	const scale = new LinearScaleState('x');
	scale.addMark([0, 100], 'mark-1', { instant: true });
	scale.entered = true;
	scale.resetZoom(true);
	gpu.addAnimatedSource({
		step: () => {},
		updateRenderState: () => {},
		isAtRest: () => false,
		_markAtRest: () => {}
	});
	frame(0);
	const zoom = (factor: number) => {
		scale.accumulateZoom(0.5, factor);
		gpu.addAnimatedSource(scale as never);
	};
	return { gpu, scale, zoom };
}

describe('a zoom', () => {
	it('is stepped in the first frame after it', () => {
		const { scale, zoom } = setup();
		zoom(1.25);
		frame(1000 / 120);
		// Where the spring from rest is a frame on (stiffness 400: 20 a second), to 10.
		const wt = 20 / 120;
		expect(scale.domain.current[0]).toBeCloseTo(10 * (1 - Math.exp(-wt) * (1 + wt)), 6);
	});

	it('is applied in a frame with no step, and the scale stays in the loop', () => {
		const { scale, zoom } = setup();
		zoom(1.25);
		frame(1);
		expect(scale.domain.target[0]).toBeCloseTo(10, 6);
		for (let i = 0; i < 300; i++) frame(1000 / 120);
		expect(scale.domain.current[0]).toBeCloseTo(10, 6);
	});

	it('of several events in a frame is applied once, as one', () => {
		const { scale, zoom } = setup();
		zoom(1.25);
		zoom(1.25);
		frame(1000 / 120);
		frame(1000 / 120);
		expect(scale.domain.target[0]).toBeCloseTo(50 - 50 / 1.25 ** 2, 6);
	});

	it('that arrives during the frame keeps the scale in the loop for the next', () => {
		const { gpu, scale, zoom } = setup();
		let once = true;
		gpu.addPhysicsCallback(() => {
			if (once) zoom(1.25);
			once = false;
		});
		frame(1000 / 120);
		expect(scale.domain.target[0]).toBe(0);
		frame(1000 / 120);
		expect(scale.domain.target[0]).toBeCloseTo(10, 6);
	});
});
