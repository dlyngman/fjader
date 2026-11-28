import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { BaseGPURenderer, type RendererCommit } from './BaseGPURenderer.svelte';
import { MorphedChannels } from '$lib/gpu/MorphedChannels';
import type { RebinDecision, RebinSource } from '$lib/gpu/bin-remap';

/**
 * A renderer that draws from another's buffers (an area's outline from its
 * fill) follows it: its count and uniform describe the layout of rows it
 * does not own, so while the source HOLDS a layout its commits are kept, and
 * applied when the hold ends. A source is flushed before its followers, or
 * the frame a hold begins would find it not yet begun.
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

afterEach(() => vi.restoreAllMocks());

type Flushable = { flush(): void };

async function setup() {
	vi.spyOn(MorphedChannels, 'supported', 'get').mockReturnValue(true);
	vi.spyOn(MorphedChannels.prototype, 'write').mockReturnValue(false);
	vi.spyOn(MorphedChannels.prototype, 'has').mockReturnValue(true);
	vi.spyOn(MorphedChannels.prototype, 'whenLanding').mockImplementation(() => {});
	/** Every buffer write, by its label: `areas-…` the source's, `lines-…` the follower's. */
	const gpu: string[] = [];
	const device = {
		createBuffer: ({ label }: { label: string }) => ({ label, size: 1 << 16, destroy() {} }),
		createBindGroup: () => ({}),
		queue: { writeBuffer: (b: { label: string }) => gpu.push(b.label) }
	};
	/** Frames asked for (`invalidateChart`), since the last frame began. */
	let asked = 0;
	/** Staged renderers, in the order they asked: the order the coordinator flushes in. */
	const staged: Flushable[] = [];
	const coordinator = {
		acquirePipeline: async () => ({ pipeline: {}, dataLayout: {} }),
		releaseRenderer: () => {},
		rebuildRenderPlan: () => {},
		registerLayer: () => ({ remove: () => {} }),
		invalidateChart: () => asked++,
		registerMorphWork: () => {},
		removeMorphWork: () => {},
		retire: () => {},
		stageWrites: (r: Flushable) => staged.push(r),
		unstageWrites: (r: Flushable) => staged.splice(staged.indexOf(r), 1),
		addAnimatedSource: () => {},
		removeAnimatedSource: () => {}
	};
	const make = async (type: string) => {
		const renderer = new BaseGPURenderer(
			type,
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
		return renderer;
	};
	const fill = await make('areas');
	const outline = await make('lines');
	outline.follow(fill);

	let version = 1;
	let next: RebinDecision = null;
	const source: RebinSource = {
		dataVersion: () => version,
		takeRebin: () => next,
		commitLayout: () => {},
		layout: () => ({ kind: 'runs' })
	};
	return {
		fill,
		outline,
		binning: { source, options: { geometry: 'point' as const } },
		/** A frame: every staged renderer flushed, in the order staged; what was written. */
		frame: () => {
			gpu.length = 0;
			asked = 0;
			for (const r of staged.splice(0)) r.flush();
			return [...gpu];
		},
		/** How many frames were asked for inside the last one. */
		askedInFrame: () => asked,
		setVersion: (v: number) => (version = v),
		setNext: (d: RebinDecision) => (next = d)
	};
}

const DIM = new Float32Array([0, 1, 2]);
const uniform = (first: number) => {
	const bytes = new Uint8Array(16);
	bytes[0] = first;
	return bytes;
};

/** The fill's commit: an edge that travels. */
const filled = (binning: RendererCommit['binning'], count = 3): RendererCommit => ({
	binning,
	morphed: { bandAxis: 'x', bandIds: DIM, channels: [[1, new Float32Array(count)]] },
	columns: [[0, DIM]],
	uniforms: [[5, uniform(count)]],
	count
});

/** The outline's: no columns of its own, its uniform and its count. */
const outlined = (count: number): RendererCommit => ({
	binning: null,
	morphed: null,
	columns: [],
	uniforms: [[5, uniform(count)]],
	count
});

const HOLD: RebinDecision = { kind: 'hold', map: new Uint32Array([4, 3, 3, 1, 0, 1, 2]) };

describe('a renderer following another', () => {
	it('commits at once while its source does not hold', async () => {
		const { fill, outline, binning, frame } = await setup();
		fill.commit(filled(binning));
		outline.commit(outlined(3));
		expect(frame()).toContain('lines-uniform-5');
		expect(outline.instanceCount).toBe(3);
	});

	it('keeps its commit while the source holds, and applies it when the hold ends', async () => {
		const { fill, outline, binning, frame, askedInFrame, setVersion, setNext } = await setup();
		fill.commit(filled(binning));
		outline.commit(outlined(3));
		frame();

		// A merge: the fill holds its three rows; the result has two.
		setVersion(2);
		setNext(HOLD);
		fill.commit(filled(binning, 2));
		outline.commit(outlined(2));
		expect(frame()).not.toContain('lines-uniform-5');
		expect(fill.holding).toBe(true);
		expect(outline.instanceCount).toBe(3);

		// The hold ends on a result that does not hold: the outline's kept
		// commit goes up in the fill's flush, with nothing staged by the outline.
		setVersion(3);
		setNext(null);
		fill.commit(filled(binning, 2));
		expect(frame()).toContain('lines-uniform-5');
		expect(fill.holding).toBe(false);
		expect(outline.instanceCount).toBe(2);
		// In the frame that draws both: applying it asks for no frame more.
		expect(askedInFrame()).toBe(0);
	});

	it('finds a hold begun in the frame it begins, though it was staged first', async () => {
		const { fill, outline, binning, frame, setVersion, setNext } = await setup();
		fill.commit(filled(binning));
		outline.commit(outlined(3));
		frame();

		setVersion(2);
		setNext(HOLD);
		// The outline's effect ran first: it is ahead of the fill in the frame.
		outline.commit(outlined(2));
		fill.commit(filled(binning, 2));
		expect(frame()).not.toContain('lines-uniform-5');
		expect(outline.instanceCount).toBe(3);
	});

	it('keeps the latest of the commits made during a hold', async () => {
		const { fill, outline, binning, frame, setVersion, setNext } = await setup();
		fill.commit(filled(binning));
		outline.commit(outlined(3));
		frame();

		setVersion(2);
		setNext(HOLD);
		fill.commit(filled(binning, 2));
		outline.commit(outlined(2));
		frame();
		outline.commit(outlined(4));
		frame();
		expect(outline.instanceCount).toBe(3);

		setVersion(3);
		setNext(null);
		fill.commit(filled(binning, 4));
		frame();
		expect(outline.instanceCount).toBe(4);
	});

	it('commits what it kept when it stops following, or its source is destroyed', async () => {
		const { fill, outline, binning, frame, setVersion, setNext } = await setup();
		fill.commit(filled(binning));
		outline.commit(outlined(3));
		frame();
		setVersion(2);
		setNext(HOLD);
		fill.commit(filled(binning, 2));
		outline.commit(outlined(2));
		frame();
		expect(outline.instanceCount).toBe(3);

		fill.destroy();
		frame();
		expect(outline.instanceCount).toBe(2);
	});
});
