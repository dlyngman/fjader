import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LinearScaleState } from '$lib/scales/LinearScaleState.svelte';
import { imageMap, imageOnPixels, imageRect, widenScales } from './pan-image';
import { GPUCoordinator, type ChartConfig } from './GPUCoordinator.svelte';
import type { PanImages, PanImagesHost } from './pan-images';

/**
 * What a large scatter's zoom rests on: its pan image, which must then be the
 * live draw to the pixel. The images' own decisions, frame by frame, over real
 * scales on their springs; no GPU, so what is checked is which view the image
 * shown was drawn for, and where its texels fall.
 */

/** What the coordinator lends its images: the way to a chart as it makes one. */
const lent = vi.hoisted(() => ({
	host: null as unknown as PanImagesHost,
	Images: null as unknown as typeof PanImages
}));
vi.mock('./pan-images', async (original) => {
	const actual = await original<typeof import('./pan-images')>();
	lent.Images = actual.PanImages;
	return {
		...actual,
		PanImages: class extends actual.PanImages {
			constructor(host: PanImagesHost) {
				super(host);
				lent.host ??= host;
			}
		}
	};
});

/** An object that answers any method call with another of its kind. */
function anything(own: Record<string, unknown> = {}): never {
	return new Proxy(own, {
		get: (target, key) => {
			if (key in target) return target[key as string];
			return key === 'then' || typeof key === 'symbol' ? undefined : () => anything();
		}
	}) as never;
}

/** The plot, device px, at a pixel ratio of 2. */
const W = 1550;
const H = 1070;
const SLICES = 6;

let time = 0;
beforeEach(() => {
	time = 1000;
	lent.host = null as never;
	vi.stubGlobal('requestAnimationFrame', () => 1);
	vi.stubGlobal('cancelAnimationFrame', () => {});
	vi.stubGlobal('window', { devicePixelRatio: 2 });
	for (const name of ['GPUBufferUsage', 'GPUTextureUsage', 'GPUShaderStage']) {
		vi.stubGlobal(name, new Proxy({}, { get: () => 1 }));
	}
	vi.spyOn(performance, 'now').mockImplementation(() => time);
});
afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

/** A chart of a culled scatter, `extent` on both axes, the pointer over it. */
function scatter(extent: [number, number] = [0, 100]) {
	const gpu = new GPUCoordinator();
	const canvas = {
		style: {},
		dataset: {},
		getBoundingClientRect: () => ({}),
		getContext: () => ({ configure() {} })
	};
	const plotRect = { x: 0, y: 0, width: W / 2, height: H / 2 };
	gpu.registerChart('a', canvas as never, { plotRect } as never);
	const chart = lent.host.chart('a') as ChartConfig;
	const scales = ['x', 'y'].map((name) => {
		const scale = new LinearScaleState(name);
		scale.addMark(extent, 'mark', { instant: true });
		scale.entered = true;
		scale.resetZoom(true);
		scale.updateRenderState(0);
		return scale;
	});
	const layer = {
		renderer: { contentVersion: 0, perDataBindGroup: {} },
		image: () => true,
		space: 'plot',
		cachedPipeline: {},
		imageSlices: () => SLICES,
		drawImageSlice: () => true,
		draw() {}
	};
	Object.assign(chart, {
		viewport: { x: 0, y: 0, width: W, height: H, drawable: true },
		xScaleId: 'x',
		yScaleId: 'y',
		scalesKnown: true,
		frameUniformData: new ArrayBuffer(96),
		renderPlan: [layer],
		runSamples: [1],
		runEnds: [1]
	});
	let frameId = 1;
	let asked = false;
	const device = anything({
		limits: { maxTextureDimension2D: 8192 },
		createTexture: ({ size }: { size: [number, number] }) =>
			anything({ width: size[0], height: size[1] }),
		queue: anything({ onSubmittedWorkDone: () => Promise.resolve() })
	});
	const images = new lent.Images({
		device: () => device,
		format: () => 'bgra8unorm',
		frameId: () => frameId,
		shared: () => 0,
		atRest: () => false,
		chart: () => chart,
		scale: (id: string) => scales[id === 'x' ? 0 : 1],
		wake() {},
		invalidateChart: () => (asked = true),
		retire() {},
		scaleResourcesBindGroup: () => ({}),
		frameLayout: () => ({}),
		atlasStandIns: () => ({}),
		atlasSampler: () => ({}),
		immediatesFor: (_chart: unknown, _owner: unknown, given: unknown) => given,
		placeLayer() {}
	} as never);
	images.canSliceDraws = true;
	images.setPointer('a', 800, 900, 500, 600);

	const onLoop = [false, false];
	const step = (): boolean => {
		time += 1000 / 120;
		let moved = false;
		scales.forEach((scale, i) => {
			if (!onLoop[i]) return;
			moved = true;
			scale._applyInput();
			for (let k = 0; k < 3; k++) scale.step();
			scale.updateRenderState(0);
			if (!scale.isAtRest()) return;
			scale._markAtRest();
			onLoop[i] = false;
		});
		return moved;
	};
	const draw = () => {
		asked = false;
		scales.forEach((scale, i) => {
			const { domainMin, domainMax, domainScale, p4 } = scale.gpuState;
			chart.immediates.set([domainMin, domainMax, domainScale, p4], i * 4);
		});
		images.decide(chart);
		if (chart.imageUse) images.draw(anything(), chart);
		frameId++;
	};
	draw();
	/** Frames as the loop makes them: while a scale moves, or one was asked for. The number drawn. */
	const frames = (most: number, toRest = false): number => {
		let drawn = 0;
		for (let n = 0; n < most; n++) {
			const more = asked;
			if (step() || more) {
				draw();
				drawn++;
			} else if (toRest) return drawn;
		}
		if (toRest) throw new Error('never at rest');
		return drawn;
	};
	return {
		images,
		wheel(steps: number, direction: 1 | -1, fx: number, fy: number, gap = 5) {
			for (let i = 0; i < steps; i++) {
				scales[0].accumulateZoom(fx, 1.1 ** direction);
				scales[1].accumulateZoom(1 - fy, 1.1 ** direction);
				onLoop.fill(true);
				frames(gap);
			}
		},
		reset() {
			for (const scale of scales) scale.resetZoom();
			onLoop.fill(true);
		},
		rest: () => frames(1200, true),
		/** How far the image shown is from the pixels, device px; 0 when the layer itself is drawn. */
		off(): number {
			const image = chart.image;
			if (!chart.imageUse || !image) return 0;
			const at = image.weights.indexOf(1);
			// One image, alone: no mix is left.
			expect(at).toBeGreaterThanOrEqual(0);
			const { scales: drawn, rect } = image.faces[at];
			const map = imageMap(drawn, chart.immediates, rect);
			const from = (a: number, b: number, p: number) => {
				const q = a * p + b - p;
				return Math.abs(q - Math.round(q));
			};
			const { ax, bx, ay, by } = map;
			return Math.max(from(ax, bx, 0), from(ax, bx, W), from(ay, by, 0), from(ay, by, H));
		}
	};
}
type Scatter = ReturnType<typeof scatter>;

describe('what a zoom rests on is the live draw to the pixel', () => {
	const GESTURES: [string, (z: Scatter) => void][] = [
		['in 3 steps', (z) => z.wheel(3, 1, 0.45, 0.5)],
		['in 8 steps', (z) => z.wheel(8, 1, 0.45, 0.5)],
		['in 20 steps, fast', (z) => z.wheel(20, 1, 0.31, 0.62, 2)],
		[
			'in 8, and out 3 after a rest',
			(z) => {
				z.wheel(8, 1, 0.45, 0.5);
				z.rest();
				z.wheel(3, -1, 0.45, 0.5);
			}
		],
		[
			'in 8, and a reset',
			(z) => {
				z.wheel(8, 1, 0.45, 0.5);
				z.rest();
				z.reset();
			}
		],
		[
			'in 3, and out 3 at another spot',
			(z) => {
				z.wheel(5, 1, 0.45, 0.5);
				z.rest();
				z.wheel(3, 1, 0.2, 0.3);
				z.rest();
				z.wheel(3, -1, 0.8, 0.77);
			}
		],
		[
			'the same with no rest between',
			(z) => {
				z.wheel(5, 1, 0.45, 0.5);
				z.wheel(3, 1, 0.2, 0.3);
				z.wheel(3, -1, 0.8, 0.77);
			}
		],
		// Back at a zoom that still has its image, the view a fraction of a pixel on.
		[
			'in 1, and out 1 at another spot',
			(z) => {
				z.wheel(5, 1, 0.45, 0.5);
				z.rest();
				z.wheel(1, 1, 0.33, 0.41);
				z.rest();
				z.wheel(1, -1, 0.61, 0.72);
			}
		],
		[
			'the same, one right after the other',
			(z) => {
				z.wheel(5, 1, 0.45, 0.5);
				z.rest();
				z.wheel(1, 1, 0.33, 0.41, 3);
				z.wheel(1, -1, 0.61, 0.72, 3);
			}
		]
	];
	it.each(GESTURES)('%s', (_name, gesture) => {
		const z = scatter();
		gesture(z);
		z.rest();
		expect(z.off()).toBeLessThan(0.01);
	});

	it('and comes to rest at a depth where an f32 cannot place it to the pixel', () => {
		// At a million a step of an f32 is a sixteenth: 1.6 px of these 60 units.
		const z = scatter([1e6, 1e6 + 60]);
		z.wheel(3, 1, 0.45, 0.5);
		z.rest();
		z.wheel(1, 1, 0.33, 0.41);
		z.wheel(1, -1, 0.61, 0.72);
		// No image is nearer than one drawn for this very view: it is not drawn again.
		expect(z.rest()).toBeLessThan(600);
	});

	it('with no more frames after an ordinary zoom than its image takes', () => {
		const z = scatter();
		z.wheel(3, 1, 0.45, 0.5);
		z.rest();
		const renewed = z.images.stats.renew;
		z.wheel(1, 1, 0.45, 0.5);
		z.rest();
		// Its images: one for the end, and at most one on the way.
		expect(z.images.stats.renew - renewed).toBeLessThanOrEqual(2);
	});
});

describe('an image on the plot’s pixels', () => {
	const rect = imageRect(W, H, { left: 200, right: 200, top: 100, bottom: 100 });
	const base = Float32Array.of(0, 100, 1 / 100, 0, 0, 100, 1 / 100, 0);
	const image = widenScales(new Float32Array(16), base, rect);
	/** The view moved by `px` device px along x, and its span by `zoom`. */
	const shown = (px: number, zoom = 1) => {
		const now = Float32Array.from(base);
		now[0] += (px / W) * 100;
		now[2] *= zoom;
		return imageOnPixels(imageMap(image, now, rect), rect);
	};

	it('is one a whole number of device px away, whatever the pixel ratio', () => {
		expect(shown(0)).toBe(true);
		// Half a CSS px at a ratio of 2.
		expect(shown(1)).toBe(true);
		expect(shown(-37)).toBe(true);
	});

	it('is not one a part of a device px away', () => {
		expect(shown(0.5)).toBe(false);
		expect(shown(0.05)).toBe(false);
	});

	it('is not one stretched by a tenth of a pixel over the plot', () => {
		expect(shown(0, 1 + 0.1 / W)).toBe(false);
	});
});
