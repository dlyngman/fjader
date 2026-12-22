import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { GPUCoordinator } from './GPUCoordinator.svelte';

/**
 * One throw in a frame does not stop the loop for every chart: a callback
 * that throws is reported and dropped, the others run on; a frame that fails
 * is tried again, a few times, and after that when something asks for one.
 */

let queued: ((time: number) => void)[] = [];
let time = 0;
let error: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
	queued = [];
	time = 1000;
	vi.stubGlobal('requestAnimationFrame', (cb: (time: number) => void) => queued.push(cb));
	vi.stubGlobal('cancelAnimationFrame', () => {});
	vi.spyOn(performance, 'now').mockImplementation(() => time);
	error = vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

/** Run the frames asked for, as the browser does; the number that threw. */
function frames(n: number): number {
	let threw = 0;
	for (let i = 0; i < n; i++) {
		time += 10;
		const now = queued;
		queued = [];
		for (const cb of now) {
			try {
				cb(time);
			} catch {
				threw++;
			}
		}
	}
	return threw;
}

/** A source that animates until told to rest. */
function source() {
	const s = {
		steps: 0,
		rest: false,
		fail: false,
		step: () => {
			if (s.fail) throw new Error('step');
			s.steps++;
		},
		updateRenderState: () => {},
		isAtRest: () => s.rest,
		_markAtRest: () => {}
	};
	return s;
}

describe('a callback that throws', () => {
	for (const kind of ['Frame', 'Physics'] as const) {
		it(`is reported once and dropped, the others run on (${kind})`, () => {
			const gpu = new GPUCoordinator();
			const calls = { bad: 0, before: 0, after: 0 };
			gpu[`add${kind}Callback`](() => void calls.before++);
			gpu[`add${kind}Callback`](() => {
				calls.bad++;
				throw new Error('boom');
			});
			gpu[`add${kind}Callback`](() => void calls.after++);
			gpu.addAnimatedSource(source());
			expect(frames(10)).toBe(0);
			expect(calls.bad).toBe(1);
			expect(calls.before).toBeGreaterThanOrEqual(9);
			expect(calls.after).toBe(calls.before);
			expect(error).toHaveBeenCalledTimes(1);
		});
	}

	it('may remove one before it while they run, and the next still runs', () => {
		const gpu = new GPUCoordinator();
		const calls: string[] = [];
		const first = () => void calls.push('first');
		gpu.addFrameCallback(first);
		gpu.addFrameCallback(() => {
			calls.push('second');
			gpu.removeFrameCallback(first);
		});
		gpu.addFrameCallback(() => void calls.push('third'));
		gpu.addAnimatedSource(source());
		expect(frames(2)).toBe(0);
		expect(calls).toEqual(['first', 'second', 'third', 'second', 'third']);
	});

	it('may remove itself while they run', () => {
		const gpu = new GPUCoordinator();
		let last = 0;
		const self = () => gpu.removeFrameCallback(self);
		gpu.addFrameCallback(self);
		gpu.addFrameCallback(() => void last++);
		gpu.addAnimatedSource(source());
		expect(frames(3)).toBe(0);
		expect(error).not.toHaveBeenCalled();
		expect(last).toBeGreaterThanOrEqual(2);
	});
});

describe('a frame that throws', () => {
	it('is followed by the next, and what animates goes on', () => {
		const gpu = new GPUCoordinator();
		const s = source();
		gpu.addAnimatedSource(s);
		frames(2);
		s.fail = true;
		expect(frames(1)).toBe(1);
		s.fail = false;
		const before = s.steps;
		expect(frames(5)).toBe(0);
		expect(s.steps).toBeGreaterThan(before);
	});

	it('that goes on throwing stops the loop, until something asks for a frame', () => {
		const gpu = new GPUCoordinator();
		const s = source();
		s.fail = true;
		gpu.addAnimatedSource(s);
		const threw = frames(50);
		expect(threw).toBeGreaterThan(1);
		expect(threw).toBeLessThanOrEqual(3);
		expect(queued).toHaveLength(0);
		s.fail = false;
		gpu.addAnimatedSource(s);
		expect(frames(5)).toBe(0);
		expect(s.steps).toBeGreaterThan(0);
	});

	it('never has two frames queued, whoever asks for one meanwhile', () => {
		const gpu = new GPUCoordinator();
		const s = source();
		gpu.addAnimatedSource(s);
		gpu.addFrameCallback(() => gpu.addAnimatedSource(s));
		for (let i = 0; i < 6; i++) {
			s.fail = i === 3;
			frames(1);
			expect(queued).toHaveLength(1);
		}
	});

	it('has a chart whose canvas fails tried once more, and again when it changes', () => {
		const gpu = new GPUCoordinator();
		let asked = 0;
		// No device here: the frame throws at its first use of the canvas.
		const canvas = {
			getContext: () => ({
				getCurrentTexture: () => {
					asked++;
					throw new Error('no texture');
				}
			})
		} as unknown as HTMLCanvasElement;
		const chart = gpu.registerChart('c', canvas, {
			plotRect: { x: 0, y: 0, width: 100, height: 100 }
		} as never);
		// Ready first, then its buffers, which there is no device to make.
		expect(() => chart.setContextReady()).toThrow('createBuffer');
		chart.invalidate();
		frames(1);
		expect(asked).toBe(1);
		// Once more, and then not until the chart itself changes.
		frames(20);
		expect(asked).toBe(2);
		gpu.invalidateChart('c');
		frames(20);
		expect(asked).toBe(2);
		chart.invalidate();
		frames(20);
		expect(asked).toBe(3);
	});

	it('for one chart while they are gathered, draws the others, and that one in the next', () => {
		const gpu = new GPUCoordinator();
		const drawn: string[] = [];
		const add = (id: string, scaleTypesStale?: () => boolean) => {
			const canvas = {
				getContext: () => ({
					getCurrentTexture: () => (drawn.push(id), { createView: () => ({}) })
				})
			} as unknown as HTMLCanvasElement;
			const chart = gpu.registerChart(id, canvas, {
				plotRect: { x: 0, y: 0, width: 100, height: 100 }
			} as never);
			expect(() => chart.setContextReady()).toThrow('createBuffer');
			if (scaleTypesStale) {
				gpu.registerLayer(id, {
					renderer: {
						get scaleTypesStale() {
							return scaleTypesStale();
						},
						pipeline: {}
					}
				} as never);
			}
			chart.invalidate();
		};
		let failing = true;
		add('gathered');
		add('waiting', () => failing);
		add('throws', () => {
			if (failing) throw new Error('plan');
			return false;
		});
		add('after');
		// No device here: the frame itself fails, after its canvases are taken.
		expect(frames(1)).toBe(1);
		expect(drawn).toEqual(['gathered', 'after']);
		failing = false;
		drawn.length = 0;
		frames(1);
		expect(drawn.sort()).toEqual(['after', 'gathered', 'throws', 'waiting']);
	});
});
