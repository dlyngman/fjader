import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TransitionClock } from '$lib/animation/TransitionClock';
import { EasedValue } from '$lib/animation/EasedValue';
import { ActivityTable } from '$lib/scales/ActivityTable';
import { LinearScaleState } from '$lib/scales/LinearScaleState.svelte';
import { GPUCoordinator } from './GPUCoordinator.svelte';
import type { PanImagesHost } from './pan-images';

/** What the pan images read the charts through: the test's way to one. */
const images = vi.hoisted(() => ({ host: null as unknown as PanImagesHost }));
vi.mock('./pan-images', async (original) => {
	const actual = await original<typeof import('./pan-images')>();
	return {
		...actual,
		PanImages: class extends actual.PanImages {
			constructor(host: PanImagesHost) {
				super(host);
				images.host = host;
			}
		}
	};
});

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

	it('are, with a zoom’s image still up: only a frame takes it down, and none is asked for', () => {
		images.host.chart('a')!.imageActive = true;
		expect(gpu.shapesAtRest('a')).toBe(true);
	});

	it('are once a reset has stopped to the eye, before its spring lets go', () => {
		const scale = new LinearScaleState('x');
		scale.addMark([0, 100], 'mark', { instant: true });
		scale.entered = true;
		scale.resetZoom(true);
		scale.accumulateZoom(0.5, 4);
		scale._applyInput();
		for (let i = 0; i < 2000; i++) scale.step();
		expect(scale.isAtRest()).toBe(true);
		scale.resetZoom();
		Object.defineProperty(scale, '_affectedChartsArray', { value: ['a'] });
		gpu.addAnimatedSource(scale as never);
		expect(gpu.shapesAtRest('a')).toBe(false);
		let stopped = 0;
		let let_go = 0;
		for (let step = 1; !let_go && step < 3600; step++) {
			scale.step();
			if (!stopped && gpu.shapesAtRest('a')) {
				stopped = step;
				const [from, to] = [0, 100];
				scale.updateRenderState(0);
				// Within half a pixel of a 1000 px axis.
				expect(Math.abs(scale.domain.current[0] - from)).toBeLessThan(0.05);
				expect(Math.abs(scale.domain.current[1] - to)).toBeLessThan(0.05);
			}
			if (scale.isAtRest()) let_go = step;
		}
		// Steps are 360 a second: a quarter of one sooner at the least.
		expect(let_go - stopped).toBeGreaterThan(90);
	});

	it('are, for a chart that is gone: nothing waits for it', () => {
		expect(gpu.shapesAtRest('none')).toBe(true);
	});
});
