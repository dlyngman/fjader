import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { BaseGPURenderer } from './BaseGPURenderer.svelte';
import { MorphedChannels } from '$lib/gpu/MorphedChannels';

/**
 * A renderer's writes are called from its component's effects and reach the
 * GPU in the frame: the write methods stage, and the coordinator calls
 * `flush` at the start of a frame that draws the renderer. Until then every
 * buffer holds what the last frame drew.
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

async function setup() {
	/** Every call that reaches the GPU, in order. */
	const gpu: string[] = [];
	const device = {
		createBuffer: ({ label, size }: { label: string; size: number }) => {
			gpu.push(`create ${label}`);
			return { label, size, destroy: () => gpu.push(`destroy ${label}`) };
		},
		createBindGroup: () => {
			gpu.push('bind group');
			return {};
		},
		queue: {
			writeBuffer: (b: { label: string }, offset: number, data: { length?: number }) =>
				gpu.push(`write ${b.label}@${offset}${data.length === 1 ? ' (1)' : ''}`)
		}
	};
	/** What the renderer asked of the coordinator. */
	const asked: string[] = [];
	let staged: { flush(): void; flushCharts(): readonly string[] } | null = null;
	const coordinator = {
		acquirePipeline: async () => ({ pipeline: {}, dataLayout: {} }),
		releaseRenderer: () => {},
		rebuildRenderPlan: () => {},
		registerLayer: () => ({ remove: () => {} }),
		invalidateChart: (id: string) => asked.push(`invalidate ${id}`),
		registerMorphWork: () => {},
		removeMorphWork: () => {},
		retire: (buffer: { label: string }) => asked.push(`retire ${buffer.label}`),
		// As the real one: kept until a frame draws the renderer.
		stageWrites: (r: typeof staged) => {
			asked.push('stage');
			staged = r;
		},
		unstageWrites: () => {
			asked.push('unstage');
			staged = null;
		},
		addAnimatedSource: () => {},
		removeAnimatedSource: () => {}
	};
	const renderer = new BaseGPURenderer(
		'dots',
		{ getDevice: () => device } as never,
		coordinator as never,
		{ chartId: 'chart-1', scaleTypes: {} } as never
	);
	await renderer.initialize({
		dataBindingConfig: [],
		markShaderCode: '',
		vertexBufferLayout: [],
		rendererDefinition: {}
	});
	gpu.length = 0;
	asked.length = 0;
	return {
		renderer,
		gpu,
		asked,
		/** The frame's flush, as the coordinator calls it; what reached the GPU in it. */
		frame: () => {
			gpu.length = 0;
			const r = staged;
			staged = null;
			r?.flush();
			return [...gpu];
		},
		isStaged: () => staged !== null
	};
}

const ROWS = new Float32Array(8);

describe('a staged write', () => {
	it('reaches the GPU in the flush, not when it is called', async () => {
		const { renderer, gpu, frame } = await setup();
		renderer.writeAttribute(0, ROWS);
		renderer.writeVertexBuffer(1, ROWS);
		renderer.writeUniform(5, new Uint8Array(48));
		renderer.updateInstanceCount(8);
		expect(gpu).toEqual([]);
		expect(renderer.getBuffer(0)).toBeUndefined();
		expect(renderer.instanceCount).toBe(0);

		const issued = frame();
		expect(issued).toContain('write dots-binding-0@0');
		expect(issued).toContain('write dots-vertex-slot-1@0');
		expect(issued).toContain('write dots-uniform-5@0');
		expect(renderer.getBuffer(0)).toBeDefined();
		expect(renderer.instanceCount).toBe(8);
	});

	it('asks the coordinator once however many writes wait, and wakes its chart', async () => {
		const { renderer, asked, frame } = await setup();
		renderer.writeAttribute(0, ROWS);
		renderer.writeAttribute(1, ROWS);
		renderer.updateInstanceCount(8);
		expect(asked).toEqual(['invalidate chart-1', 'stage']);
		// Nothing more is asked from inside the flush: the frame draws it.
		frame();
		expect(asked).toEqual(['invalidate chart-1', 'stage']);
		// The next write asks again.
		renderer.writeAttribute(0, ROWS);
		expect(asked).toEqual(['invalidate chart-1', 'stage', 'invalidate chart-1', 'stage']);
	});

	it('is applied in the order it was called', async () => {
		const { renderer, frame } = await setup();
		renderer.writeAttribute(1, ROWS);
		renderer.writeAttribute(0, ROWS);
		const writes = frame().filter((c) => c.startsWith('write'));
		expect(writes).toEqual(['write dots-binding-1@0', 'write dots-binding-0@0']);
	});

	it('rebuilds the bind group once, at the end of the flush that replaced a buffer', async () => {
		const { renderer, frame } = await setup();
		renderer.writeAttribute(0, ROWS);
		renderer.writeAttribute(1, ROWS);
		const issued = frame();
		expect(issued.filter((c) => c === 'bind group')).toHaveLength(1);
		expect(issued.at(-1)).toBe('bind group');

		// The same buffers written again: nothing to rebind.
		renderer.writeAttribute(0, ROWS);
		expect(frame()).toEqual(['write dots-binding-0@0']);
	});

	it('leaves nothing staged behind: a flush with nothing new does nothing', async () => {
		const { renderer, frame, isStaged } = await setup();
		renderer.writeAttribute(0, ROWS);
		frame();
		expect(isStaged()).toBe(false);
		renderer.flush();
		expect(frame()).toEqual([]);
	});

	it('retires a buffer its rows outgrew, for the frame that may still read it', async () => {
		const { renderer, asked, frame } = await setup();
		renderer.writeAttribute(0, ROWS);
		frame();
		asked.length = 0;
		renderer.writeAttribute(0, new Float32Array(4096));
		const issued = frame();
		expect(asked).toContain('retire dots-binding-0');
		expect(issued).not.toContain('destroy dots-binding-0');
	});

	it('is dropped, and the coordinator told, when the renderer is destroyed first', async () => {
		const { renderer, gpu, asked, frame } = await setup();
		renderer.writeAttribute(0, ROWS);
		renderer.destroy();
		expect(asked).toContain('unstage');
		gpu.length = 0;
		renderer.flush();
		expect(frame().filter((c) => c.startsWith('write'))).toEqual([]);
	});
});

describe('a staged morphed write', () => {
	afterEach(() => vi.restoreAllMocks());

	it('reaches the channels with the arguments it was called with, one left out included', async () => {
		vi.spyOn(MorphedChannels, 'supported', 'get').mockReturnValue(true);
		const calls: unknown[][] = [];
		vi.spyOn(MorphedChannels.prototype, 'write').mockImplementation((...args) => {
			calls.push(args);
			return false;
		});
		const { renderer, frame } = await setup();
		const ids = new Float32Array([0, 1, 2]);
		const heights = new Float32Array([5, 6, 7]);
		// As most marks call it: no `land`. Left out, it must arrive left out:
		// the channels' own default is for undefined, and null is not that.
		renderer.writeMorphed('x', ids, [[2, heights]]);
		expect(calls).toEqual([]);
		frame();
		expect(calls).toHaveLength(1);
		expect(calls[0][0]).toBe(ids);
		expect(calls[0][2]).toBeUndefined();

		renderer.writeMorphed('x', ids, [[2, heights]], 'all', [2]);
		frame();
		expect(calls[1][2]).toBe('all');
	});
});

describe('a staged partial write', () => {
	const RADIUS = new Float32Array([4]);

	it('goes after the whole writes of its flush, whichever was called first', async () => {
		const { renderer, frame } = await setup();
		renderer.writeUniform(5, new Uint8Array(48));
		frame();
		// The rung writes its radius, then the component rewrites the uniform whole.
		renderer.writeBufferAt(5, 32, RADIUS);
		renderer.writeUniform(5, new Uint8Array(48));
		const writes = frame().filter((c) => c.startsWith('write'));
		expect(writes).toEqual(['write dots-uniform-5@0', 'write dots-uniform-5@32 (1)']);
	});

	it('is kept when its buffer does not exist yet but a whole write of it is waiting', async () => {
		const { renderer, frame } = await setup();
		// A table's first upload, then one region of it, before any frame.
		renderer.writeAttribute(0, ROWS);
		expect(renderer.writeBufferAt(0, 16, RADIUS)).toBe(true);
		const writes = frame().filter((c) => c.startsWith('write'));
		expect(writes).toEqual(['write dots-binding-0@0', 'write dots-binding-0@16 (1)']);
	});

	it('is refused when nothing will make its buffer', async () => {
		const { renderer, asked, frame } = await setup();
		expect(renderer.writeBufferAt(5, 32, RADIUS)).toBe(false);
		expect(asked).toEqual([]);
		expect(frame()).toEqual([]);
	});

	it('keeps one write per place: the latest', async () => {
		const { renderer, frame } = await setup();
		renderer.writeUniform(5, new Uint8Array(48));
		frame();
		// Several axes of one table in a tick, and one of them twice.
		renderer.writeBufferAt(5, 0, RADIUS);
		renderer.writeBufferAt(5, 16, RADIUS);
		renderer.writeBufferAt(5, 0, RADIUS);
		expect(frame()).toEqual(['write dots-uniform-5@0 (1)', 'write dots-uniform-5@16 (1)']);
	});
});
