import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GPUCoordinator } from './GPUCoordinator.svelte';

/**
 * A chart whose own drawing throws leaves the frame, and the others draw on:
 * against a device that follows WebGPU's rule for passes (an encoder finished
 * with one open, or with one ended twice, is refused at the submit).
 */

type Any = Record<string, unknown>;
type Pass = { mark(name: string): void };

let queued: ((time: number) => void)[] = [];
let time = 1000;
let error: ReturnType<typeof vi.spyOn>;

/** An object that answers any method call with another of its kind. */
function anything(own: Any = {}): never {
	return new Proxy(own, {
		get: (target, key) => {
			if (key in target) return target[key as string];
			return key === 'then' || typeof key === 'symbol' ? undefined : () => anything();
		}
	}) as never;
}

/** What reached the GPU: marks left in passes of submits that were accepted. */
interface Gpu {
	submits: number;
	refused: number;
	marks: string[];
	device: never;
}

function fakeGpu(): Gpu {
	const gpu: Gpu = { submits: 0, refused: 0, marks: [], device: null as never };
	const createCommandEncoder = () => {
		let open: object | null = null;
		let bad = false;
		const marks: string[] = [];
		const begin = (descriptor: { label?: string }) => {
			if (open) bad = true;
			const pass = {
				mark: (name: string) => {
					if (open === pass) marks.push(name);
				},
				end: () => {
					if (open !== pass) bad = true;
					open = null;
				}
			};
			open = pass;
			if (descriptor.label === 'fault clear') marks.push('clear');
			// The proxy is another object than `pass`: methods close over `pass`.
			return anything(pass);
		};
		return anything({
			beginRenderPass: begin,
			beginComputePass: begin,
			finish: () => ({ marks, bad: bad || open !== null })
		});
	};
	const submit = ([buffer]: { marks: string[]; bad: boolean }[]) => {
		gpu.submits++;
		if (buffer.bad) gpu.refused++;
		else gpu.marks.push(...buffer.marks);
	};
	gpu.device = anything({
		lost: new Promise(() => {}),
		createCommandEncoder,
		queue: anything({ submit, onSubmittedWorkDone: () => Promise.resolve() })
	});
	return gpu;
}

beforeEach(() => {
	queued = [];
	time = 1000;
	vi.stubGlobal('requestAnimationFrame', (cb: (time: number) => void) => queued.push(cb));
	vi.stubGlobal('cancelAnimationFrame', () => {});
	vi.stubGlobal('window', { devicePixelRatio: 1 });
	// What HTML-in-Canvas support is read from.
	vi.stubGlobal(
		'GPUQueue',
		class {
			drawElementImageToTexture() {}
		}
	);
	vi.stubGlobal(
		'HTMLCanvasElement',
		class {
			getElementImageDefaultSize() {}
		}
	);
	for (const name of ['GPUBufferUsage', 'GPUTextureUsage', 'GPUShaderStage']) {
		vi.stubGlobal(name, new Proxy({}, { get: () => 1 }));
	}
	vi.spyOn(performance, 'now').mockImplementation(() => time);
	error = vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

/** Run `n` frames as the browser does, the GPU done with each; the number that threw. */
async function frames(n: number): Promise<number> {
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
		await Promise.resolve();
		await Promise.resolve();
	}
	return threw;
}

const PLACES = [
	'canvas',
	'plan',
	'flush',
	'scale block',
	'compute',
	'morph prepare',
	'morph dispatch',
	'entity dispatch',
	'placement',
	'bind group',
	'draw',
	'second run'
] as const;
type Place = (typeof PLACES)[number];

/** Three charts that animate, the middle one throwing at `place` while `bad()` is true. */
async function page(place: Place, bad: () => boolean) {
	const gpu = fakeGpu();
	const requestAdapter = async () => ({
		features: new Set(),
		requestDevice: async () => gpu.device
	});
	vi.stubGlobal('navigator', {
		gpu: {
			wgslLanguageFeatures: new Set(['immediate_address_space']),
			getPreferredCanvasFormat: () => 'bgra8unorm',
			requestAdapter
		}
	});
	const coordinator = new GPUCoordinator();
	await coordinator.initialize();
	const scale = {
		id: 's',
		type: 'linear',
		gpuState: { domainMin: 0, domainMax: 1, domainScale: 1, p4: 0 }
	};
	coordinator.setScaleRegistry({ scaleUsage: new Map([[scale, new Set()]]) } as never);
	coordinator.registerScale();

	const tries = { n: 0 };
	const told: (string | null)[] = [];
	const at = (id: string, here: Place) => {
		if (id !== 'bad' || here !== place || !bad()) return;
		tries.n++;
		throw new Error(`bad ${place}`);
	};
	const charts = new Map<string, ReturnType<GPUCoordinator['registerChart']>>();
	for (const id of ['a', 'bad', 'c']) {
		const canvas = {
			width: 100,
			height: 100,
			dataset: {},
			getContext: () => ({
				getCurrentTexture: () => (at(id, 'canvas'), anything({ width: 100, height: 100 }))
			})
		};
		const chart = coordinator.registerChart(id, canvas as never, {
			plotRect: { x: 0, y: 0, width: 100, height: 100 },
			onFault: (message) => id === 'bad' && told.push(message)
		});
		charts.set(id, chart);
		chart.setContextReady();
		coordinator.setChartScaleMapping(id, { xScaleId: 's', yScaleId: 's' });
		const layer = (name: string, msaa: 'avoid' | 'require', draw: (pass: Pass) => void) =>
			coordinator.registerLayer(id, {
				id: `${name} ${id}`,
				markType: 'dots',
				msaa,
				draw: draw as never,
				renderer: {
					pipeline: anything(),
					get perDataBindGroup() {
						return anything();
					},
					syncExternal: () => (at(id, 'bind group'), true),
					pipelineFor: () => (at(id, 'plan'), anything())
				}
			});
		layer('dots', 'avoid', (pass) => {
			pass.mark(`draw ${id}`);
			at(id, 'draw');
		});
		// A second run, resolved into the scratch and laid over in a pass of its own.
		layer('line', 'require', () => at(id, 'second run'));
		coordinator.registerPlacement(`place ${id}`, id, ((open: () => Pass) => {
			open().mark(`place ${id}`);
			at(id, 'placement');
		}) as never);
		coordinator.registerComputeWork(`compute ${id}`, () => at(id, 'compute'), id);
		const work = (kind: 'morph' | 'entity') => ({
			prepare: () => {
				if (kind === 'morph') at(id, 'morph prepare');
				return true;
			},
			dispatch: (pass: Pass) => {
				pass.mark(`${kind} ${id}`);
				at(id, kind === 'morph' ? 'morph dispatch' : 'entity dispatch');
			}
		});
		coordinator.registerMorphWork(`morph ${id}`, work('morph') as never, () => [id]);
		coordinator.registerEntityWork(`entity ${id}`, work('entity') as never, () => [id]);
		coordinator.registerScaleBlock(id, {
			scaleIds: ['s'],
			buffer: () => (at(id, 'scale block'), anything())
		});
		coordinator.stageWrites({ flushCharts: () => [id], flush: () => at(id, 'flush') });
	}
	coordinator.addAnimatedSource({
		step: () => {},
		updateRenderState: () => {},
		isAtRest: () => false,
		_markAtRest: () => {},
		_affectedChartsArray: ['a', 'bad', 'c']
	} as never);
	const count = (mark: string) => gpu.marks.filter((m) => m === mark).length;
	return { coordinator, gpu, tries, told, chart: charts.get('bad')!, count };
}

describe('a chart whose drawing throws', () => {
	for (const place of PLACES) {
		it(`is left out, and the others draw every frame (${place})`, async () => {
			const { gpu, tries, told, count } = await page(place, () => true);
			expect(await frames(12)).toBe(0);
			expect([gpu.submits, gpu.refused]).toEqual([12, 0]);
			for (const id of ['a', 'c']) {
				for (const kind of ['draw', 'place', 'morph', 'entity']) {
					expect(count(`${kind} ${id}`)).toBe(12);
				}
			}
			// A flush, a morph and an entity step do not run again as they were.
			const lost = ['flush', 'morph prepare', 'morph dispatch', 'entity dispatch'].includes(place);
			expect(tries.n).toBe(lost ? 1 : 2);
			expect(error).toHaveBeenCalledTimes(1);
			expect(told).toEqual([`bad ${place}`]);
			// Its canvas is cleared in every frame it took one and did not draw.
			const cleared = place === 'canvas' || place === 'plan' ? 0 : tries.n;
			expect(count('clear')).toBe(cleared);
		});
	}

	it('once, is drawn in the next frame, and its reader is told nothing', async () => {
		let throws = 1;
		const { gpu, told, count } = await page('placement', () => throws-- > 0);
		expect(await frames(12)).toBe(0);
		expect(gpu.refused).toBe(0);
		expect(count('draw bad')).toBe(11);
		// The pass it threw in is not the next frame's.
		expect([count('place a'), count('place c')]).toEqual([12, 12]);
		expect(told).toEqual([]);
	});

	it('is tried again when it changes, not on a redraw, and says when it draws', async () => {
		let bad = true;
		const { coordinator, tries, told, chart, count } = await page('draw', () => bad);
		await frames(5);
		coordinator.invalidateChart('bad');
		await frames(5);
		expect(tries.n).toBe(2);
		// Resized, and failing still: one try, and nothing said again.
		chart.setPlotRect({ x: 0, y: 0, width: 90, height: 100 });
		await frames(5);
		expect(tries.n).toBe(3);
		expect(error).toHaveBeenCalledTimes(1);
		expect(told).toEqual(['bad draw']);

		bad = false;
		const before = count('draw bad');
		coordinator.stageWrites({ flushCharts: () => ['bad'], flush: () => {} });
		await frames(5);
		expect(count('draw bad')).toBe(before + 5);
		expect(told).toEqual(['bad draw', null]);
	});

	it('that lost a morph waits for data or a layer: a resize would draw rows never resolved', async () => {
		let bad = true;
		const { coordinator, told, chart, count } = await page('morph dispatch', () => bad);
		await frames(3);
		bad = false;
		chart.setPlotRect({ x: 0, y: 0, width: 90, height: 100 });
		await frames(3);
		expect(count('draw bad')).toBe(0);
		coordinator.unregisterLayer('bad', 'line bad');
		await frames(3);
		expect(count('draw bad')).toBe(3);
		expect(told).toEqual(['bad morph dispatch', null]);
	});
});

describe('a chart whose canvas was given a new size', () => {
	/** The page above, nothing throwing, with its last frame's marks cleared. */
	async function resting() {
		const p = await page('draw', () => false);
		await frames(2);
		p.gpu.marks.length = 0;
		p.gpu.submits = 0;
		return p;
	}

	it('is drawn before the next frame is asked for, and only it', async () => {
		const { gpu, chart, count } = await resting();
		chart.resized();
		expect(gpu.submits).toBe(0);
		await Promise.resolve();
		expect(gpu.submits).toBe(1);
		expect([count('draw a'), count('draw bad'), count('draw c')]).toEqual([0, 1, 0]);
	});

	it('is drawn once for all the sizes set at a time, and not again without a reason', async () => {
		const { gpu, chart } = await resting();
		chart.resized();
		chart.resized();
		await Promise.resolve();
		await Promise.resolve();
		expect([gpu.submits, gpu.refused]).toEqual([1, 0]);
	});

	it('is drawn though the GPU is behind: its canvas is empty', async () => {
		const { gpu, chart } = await resting();
		// Frames the GPU is never done with: the loop stops drawing after two.
		(gpu.device as { queue: Any }).queue = anything({
			submit: () => void gpu.submits++,
			onSubmittedWorkDone: () => new Promise(() => {})
		});
		await frames(5);
		expect(gpu.submits).toBe(2);
		chart.resized();
		await Promise.resolve();
		expect(gpu.submits).toBe(3);
	});

	it('that has gone since is not drawn', async () => {
		const { gpu, chart } = await resting();
		chart.resized();
		chart.remove();
		await Promise.resolve();
		expect(gpu.submits).toBe(0);
	});
});
