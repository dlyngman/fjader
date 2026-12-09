import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { BaseGPURenderer } from './BaseGPURenderer.svelte';
import { MorphedChannels, type MorphWork } from '$lib/gpu/MorphedChannels';

/**
 * A column switch on a renderer (holdColumns, releaseColumns, dropColumnMorph):
 * each binding measured on its own axis, bound to the morph's resolved buffer
 * while it moves, and to whatever the caller binds once it has landed. The
 * morph itself is real; the device, the coordinator and the scales are fakes.
 */

beforeAll(() => {
	(globalThis as Record<string, unknown>).GPUBufferUsage ??= {
		COPY_SRC: 4,
		COPY_DST: 8,
		UNIFORM: 64,
		VERTEX: 32,
		STORAGE: 128
	};
	(globalThis as Record<string, unknown>).GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
});

afterEach(() => vi.restoreAllMocks());

const X = 0;
const Y = 1;

const scale = (min: number, max: number) => ({
	scaleType: 'linear',
	gpuState: { domainMin: min, domainMax: max, domainScale: 1 / (max - min), p4: 0 }
});

async function setup() {
	vi.spyOn(MorphedChannels, 'supported', 'get').mockReturnValue(true);
	let boundTo: Record<number, { label: string }> = {};
	/** The domain min of each pixel-space resolve's `now`, in order: which scale it was measured on. */
	const resolvedUnder: number[] = [];
	const device = {
		createBuffer: ({ label }: { label: string }) => ({ label, size: 1 << 16, destroy() {} }),
		createBindGroup: (d: {
			label?: string;
			entries: { binding: number; resource: { buffer: { label: string } } }[];
		}) => {
			if (d.label?.endsWith('dynamic-bind-group')) {
				boundTo = Object.fromEntries(d.entries.map((e) => [e.binding, e.resource.buffer]));
			}
			return {};
		},
		createShaderModule: () => ({}),
		createBindGroupLayout: () => ({}),
		createPipelineLayout: () => ({}),
		createComputePipeline: () => ({}),
		queue: { writeBuffer: () => {} }
	};
	let staged: { flush(): void } | null = null;
	const works: MorphWork[] = [];
	const coordinator = {
		acquirePipeline: async () => ({ pipeline: {}, dataLayout: {} }),
		releaseRenderer: () => {},
		rebuildRenderPlan: () => {},
		registerLayer: () => ({ remove: () => {} }),
		invalidateChart: () => {},
		registerMorphWork: (_key: string, work: MorphWork) => works.push(work),
		removeMorphWork: () => {},
		retire: () => {},
		stageWrites: (r: typeof staged) => (staged = r),
		unstageWrites: () => (staged = null),
		addAnimatedSource: () => {},
		removeAnimatedSource: () => {}
	};
	const chart = {
		chartId: 'chart-1',
		scaleTypes: {},
		xScaleState: scale(0, 1),
		yScaleState: scale(35, 65)
	};
	const renderer = new BaseGPURenderer(
		'dots',
		{ getDevice: () => device } as never,
		coordinator as never,
		chart as never
	);
	await renderer.initialize({
		dataBindingConfig: [
			{ binding: X, type: 'read-only-storage', visibility: 1 },
			{ binding: Y, type: 'read-only-storage', visibility: 1 }
		],
		markShaderCode: '',
		vertexBufferLayout: [],
		rendererDefinition: {}
	} as never);
	const encoder = {
		copyBufferToBuffer() {},
		beginComputePass: () => ({
			setPipeline() {},
			setBindGroup() {},
			setImmediates(_o: number, data: ArrayBuffer) {
				if (data.byteLength === 64) resolvedUnder.push(new DataView(data).getFloat32(48, true));
			},
			dispatchWorkgroups() {},
			end() {}
		})
	} as unknown as GPUCommandEncoder;
	/** A frame: the morphs' work, then the renderer's flush (its bind group). */
	const frame = () => {
		resolvedUnder.length = 0;
		const staging = works.filter((w) => w.prepare(encoder));
		if (staging.length) {
			const pass = encoder.beginComputePass();
			for (const w of staging) w.dispatch(pass);
		}
		const r = staged;
		staged = null;
		r?.flush();
	};
	const column = (label: string) => ({ label }) as unknown as GPUBuffer;
	return { renderer, chart, frame, bound: () => boundTo, resolvedUnder, column };
}

describe('a column switch on a renderer', () => {
	it('binds the morph while it moves, each binding measured on its own axis', async () => {
		const { renderer, chart, frame, bound, resolvedUnder, column } = await setup();
		const x = column('col-x');
		const y = column('col-y');
		renderer.setExternalBinding(X, () => x);
		renderer.setExternalBinding(Y, () => y);
		frame();
		expect(bound()[X]).toBe(x);

		// x and y both switch (the caller lets go of the shared columns).
		const held = renderer.holdColumns(3, [
			{ binding: X, axis: 'x', from: { buffer: x, params: [0, 1, 1, 0] } },
			{ binding: Y, axis: 'y', from: { buffer: y, params: [35, 65, 1 / 30, 0] } }
		]);
		expect(held).toBe(true);
		renderer.clearExternalBinding(X);
		renderer.clearExternalBinding(Y);
		chart.xScaleState = scale(-5, 5);
		chart.yScaleState = scale(100, 200);
		frame();
		expect(bound()[X].label).toMatch(/-0-resolved$/);
		expect(bound()[Y].label).toMatch(/-1-resolved$/);
		// X under the chart's x scale, Y under its y: not one value axis for both.
		expect(resolvedUnder).toEqual([-5, 100]);
		expect(renderer.resolvedColumn(X)?.buffer).toBe(bound()[X]);
	});

	it('landed, the binding binds what the caller binds next, and the morph has let it go', async () => {
		const { renderer, frame, bound, column } = await setup();
		const a = column('col-a');
		renderer.holdColumns(3, [{ binding: X, axis: 'x', from: { buffer: a, params: [0, 1, 1, 0] } }]);
		frame();
		renderer.releaseColumns([[X, column('col-b')]]);
		frame();
		const b = column('col-b-shared');
		renderer.dropColumnMorph(X);
		renderer.setExternalBinding(X, () => b);
		frame();
		expect(bound()[X]).toBe(b);
		expect(renderer.resolvedColumn(X)).toBeNull();
	});

	it('holds nothing where morphing is unsupported', async () => {
		const { renderer, column } = await setup();
		vi.spyOn(MorphedChannels, 'supported', 'get').mockReturnValue(false);
		const held = renderer.holdColumns(3, [
			{ binding: X, axis: 'x', from: { buffer: column('a'), params: [0, 1, 1, 0] } }
		]);
		expect(held).toBe(false);
		expect(renderer.resolvedColumn(X)).toBeNull();
	});
});
