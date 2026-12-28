import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GPUCoordinator } from './GPUCoordinator.svelte';

/**
 * A chart outlives its canvas: one too small for its margins takes the canvas
 * away, and registers a new one under the same id when there is room again.
 * What the chart said once (its scales, who hears of its visibility) holds for
 * the new canvas.
 */

let seen: ((entries: unknown[]) => void) | null = null;

beforeEach(() => {
	vi.stubGlobal('requestAnimationFrame', () => 1);
	vi.stubGlobal('cancelAnimationFrame', () => {});
	vi.stubGlobal(
		'IntersectionObserver',
		class {
			constructor(callback: (entries: unknown[]) => void) {
				seen = callback;
			}
			observe() {}
			unobserve() {}
			disconnect() {}
		}
	);
});
afterEach(() => vi.unstubAllGlobals());

const register = (gpu: GPUCoordinator, id = 'c') =>
	gpu.registerChart(id, { dataset: {}, getContext: () => ({}) } as never, {
		plotRect: { x: 0, y: 0, width: 100, height: 100 }
	});
const scalesOf = (gpu: GPUCoordinator) =>
	gpu.debugChartScales().map(({ xScaleId, yScaleId }) => [xScaleId, yScaleId]);
/** What the browser reports of a chart's canvas. */
const inView = (id: string, isIntersecting: boolean) =>
	seen!([{ target: { dataset: { chartId: id } }, isIntersecting }]);

describe('a chart whose canvas goes and comes back', () => {
	it('draws through the scales it had, said once', () => {
		const gpu = new GPUCoordinator();
		const first = register(gpu);
		gpu.setChartScaleMapping('c', { xScaleId: 'x', yScaleId: 'y' });
		first.remove();
		register(gpu);
		expect(scalesOf(gpu)).toEqual([['x', 'y']]);
	});

	it('draws through the ones said before its first canvas, or while it had none', () => {
		const gpu = new GPUCoordinator();
		gpu.setChartScaleMapping('c', { xScaleId: 'x', yScaleId: 'y' });
		const first = register(gpu);
		expect(scalesOf(gpu)).toEqual([['x', 'y']]);
		first.remove();
		gpu.setChartScaleMapping('c', { xScaleId: 'x2', yScaleId: 'y' });
		register(gpu);
		expect(scalesOf(gpu)).toEqual([['x2', 'y']]);
	});

	it('has none once the chart is done with them', () => {
		const gpu = new GPUCoordinator();
		const first = register(gpu);
		gpu.setChartScaleMapping('c', { xScaleId: 'x', yScaleId: 'y' });
		gpu.forgetChartScaleMapping('c');
		// The canvas still there draws on as it was.
		expect(scalesOf(gpu)).toEqual([['x', 'y']]);
		first.remove();
		register(gpu);
		expect(scalesOf(gpu)).toEqual([[null, null]]);
	});

	it('is heard to be visible again, and to leave the view after that', () => {
		const gpu = new GPUCoordinator();
		const heard: boolean[] = [];
		gpu.setVisibilityCallback('c', (visible) => heard.push(visible));
		const first = register(gpu);
		inView('c', false);
		first.remove();
		register(gpu);
		inView('c', true);
		inView('c', false);
		expect(heard).toEqual([true, false, true, false]);
	});
});

it('a cell that goes does not silence the one that took its id', () => {
	const gpu = new GPUCoordinator();
	const heard: boolean[] = [];
	const offOld = gpu.setVisibilityCallback('c', () => {});
	gpu.setVisibilityCallback('c', (visible) => heard.push(visible));
	offOld();
	register(gpu);
	inView('c', false);
	expect(heard).toEqual([true, false]);
});
