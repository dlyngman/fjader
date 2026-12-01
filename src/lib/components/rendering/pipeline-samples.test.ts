import { describe, it, expect, beforeAll } from 'vitest';
import { BaseGPURenderer } from './BaseGPURenderer.svelte';

/**
 * A renderer's pipeline is for a sample count: the one its mark wants, made
 * when it is initialised, and another when a chart first draws it in a pass
 * of another count.
 */

beforeAll(() => {
	(globalThis as Record<string, unknown>).GPUBufferUsage ??= {
		COPY_SRC: 4,
		COPY_DST: 8,
		UNIFORM: 64,
		VERTEX: 32,
		STORAGE: 128
	};
	(globalThis as Record<string, unknown>).GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2 };
});

async function setup(markType: string) {
	/** The sample count each pipeline was asked for, in order. */
	const asked: number[] = [];
	const rebuilt: string[] = [];
	const device = {
		createBuffer: ({ label }: { label: string }) => ({ label, size: 1 << 16, destroy() {} }),
		createBindGroup: () => ({}),
		queue: { writeBuffer: () => {} }
	};
	const coordinator = {
		msaaSampleCount: 4,
		acquirePipeline: async (...args: unknown[]) => {
			const samples = args[7] as number;
			asked.push(samples);
			return { pipeline: { samples }, dataLayout: {} };
		},
		releaseRenderer: () => {},
		releaseRendererTypes: () => {},
		rebuildRenderPlan: (chartId: string) => rebuilt.push(chartId),
		registerLayer: () => ({ remove: () => {} }),
		invalidateChart: () => {},
		retire: () => {},
		stageWrites: () => {},
		unstageWrites: () => {}
	};
	const renderer = new BaseGPURenderer(
		markType,
		{ getDevice: () => device } as never,
		coordinator as never,
		{ chartId: 'chart-1', scaleTypes: {} } as never
	);
	await renderer.initialize({
		dataBindingConfig: [],
		markShaderCode: '',
		vertexBufferLayout: [],
		rendererDefinition: {}
	} as never);
	const settle = () => new Promise((r) => setTimeout(r, 0));
	return { renderer, asked, rebuilt, settle };
}

describe('a renderer that avoids multisampling (dots)', () => {
	it('is compiled for a pass without it', async () => {
		const { renderer, asked } = await setup('dots');
		expect(asked).toEqual([1]);
		expect(renderer.pipelineFor(1)).toEqual({ samples: 1 });
		expect(renderer.pipelineFor(1)).toBe(renderer.pipeline);
	});

	it('makes one for a multisampled pass when a chart first needs it', async () => {
		const { renderer, asked, rebuilt, settle } = await setup('dots');
		// Asked for by a plan: not there yet, and being made.
		expect(renderer.pipelineFor(4)).toBeNull();
		// Asked again before it is: still one compile.
		expect(renderer.pipelineFor(4)).toBeNull();
		await settle();
		expect(asked).toEqual([1, 4]);
		expect(renderer.pipelineFor(4)).toEqual({ samples: 4 });
		// The chart's plan is rebuilt, so the layer draws.
		expect(rebuilt).toEqual(['chart-1']);
		// And it is kept: no third compile.
		renderer.pipelineFor(4);
		await settle();
		expect(asked).toEqual([1, 4]);
	});
});

describe('every other renderer', () => {
	it.each(['lines', 'rects', 'axis-x', 'texts'])(
		'%s is compiled for the multisampled pass, as before',
		async (markType) => {
			const { renderer, asked } = await setup(markType);
			expect(asked).toEqual([4]);
			expect(renderer.pipelineFor(4)).toBe(renderer.pipeline);
		}
	);

	it('makes one without multisampling when its chart has no layer that requires it', async () => {
		const { renderer, asked, rebuilt, settle } = await setup('axis-x');
		expect(renderer.pipelineFor(1)).toBeNull();
		await settle();
		expect(asked).toEqual([4, 1]);
		expect(renderer.pipelineFor(1)).toEqual({ samples: 1 });
		expect(rebuilt).toEqual(['chart-1']);
	});
});
