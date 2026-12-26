import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TransitionClock } from '$lib/animation/TransitionClock';
import { EasedValue } from '$lib/animation/EasedValue';
import { ActivityTable } from '$lib/scales/ActivityTable';
import { GPUCoordinator } from './GPUCoordinator.svelte';

/** What a hover's pick waits for: shapes that move, not a chart that is only redrawn. */
describe('a chart’s shapes at rest', () => {
	let gpu: GPUCoordinator;
	beforeEach(() => {
		vi.stubGlobal('requestAnimationFrame', () => 1);
		vi.stubGlobal('cancelAnimationFrame', () => {});
		vi.stubGlobal('window', { devicePixelRatio: 1 });
		gpu = new GPUCoordinator();
		const canvas = {
			style: {},
			dataset: {},
			getBoundingClientRect: () => ({}),
			getContext: () => ({ configure() {} })
		};
		gpu.registerChart(
			'a',
			canvas as never,
			{
				plotRect: { x: 0, y: 0, width: 100, height: 100 }
			} as never
		);
	});
	afterEach(() => vi.unstubAllGlobals());

	const charts = () => ['a'];

	it('are not while a transition of the chart’s runs', () => {
		expect(gpu.shapesAtRest('a')).toBe(true);
		const clock = new TransitionClock({ loop: gpu, charts });
		clock.restart();
		expect(gpu.shapesAtRest('a')).toBe(false);
		clock.finish();
		expect(gpu.shapesAtRest('a')).toBe(true);
	});

	it('are, whatever another chart does', () => {
		new TransitionClock({ loop: gpu, charts: () => ['b'] }).restart();
		expect(gpu.shapesAtRest('a')).toBe(true);
	});

	it('are, while the chart dims after a click or fades', () => {
		new ActivityTable(gpu, { charts }).clock.restart();
		new EasedValue(1, { loop: gpu, stiffness: 100, precision: 0.01, charts, write() {} }).easeTo(0);
		expect(gpu.shapesAtRest('a')).toBe(true);
	});

	it('are not during a pan', () => {
		gpu.setPanning('a', true);
		expect(gpu.shapesAtRest('a')).toBe(false);
	});

	it('are, for a chart that is gone: nothing waits for it', () => {
		expect(gpu.shapesAtRest('none')).toBe(true);
	});
});
