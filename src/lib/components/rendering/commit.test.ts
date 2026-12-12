import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { BaseGPURenderer, type RendererCommit } from './BaseGPURenderer.svelte';
import { MorphedChannels } from '$lib/gpu/MorphedChannels';
import { observeTransitions } from '$lib/animation/transition-log';
import type { RebinDecision, RebinSource } from '$lib/gpu/bin-remap';

/**
 * A mark hands its renderer one data version whole (`commit`): the binning,
 * the columns, the uniforms, the count. It is staged as a unit, applied in
 * the frame's flush in one order, and replaced whole by a later one that
 * comes before the frame. What the GPU already holds is skipped, so the mark
 * makes the commit again when one input changes and only that is uploaded.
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

async function setup() {
	vi.spyOn(MorphedChannels, 'supported', 'get').mockReturnValue(true);
	/** Every write that reaches the GPU or the morphed channels, in order. */
	const gpu: string[] = [];
	/** The morphed writes: the value array and `land` of each. */
	const morphs: { data: unknown; land: unknown; held: boolean }[] = [];
	vi.spyOn(MorphedChannels.prototype, 'write').mockImplementation(
		(_ids, channels, land, _remap, gather) => {
			gpu.push(gather ? 'gather' : 'morph');
			morphs.push({ data: channels[0][1], land, held: !!gather });
			return false;
		}
	);
	vi.spyOn(MorphedChannels.prototype, 'has').mockReturnValue(true);
	vi.spyOn(MorphedChannels.prototype, 'whenLanding').mockImplementation(() => {});
	const device = {
		createBuffer: ({ label }: { label: string }) => ({ label, size: 1 << 16, destroy() {} }),
		createBindGroup: () => ({}),
		queue: {
			writeBuffer: (b: { label: string }) => gpu.push(b.label.replace('lines-', ''))
		}
	};
	let staged: { flush(): void } | null = null;
	/** The layouts held (GPUCoordinator.holdLayout), each its charts; how many were let go of. */
	const holds: string[][] = [];
	let released = 0;
	/** The draws registered (registerLayer), as the coordinator would call them. */
	const draws: ((pass: unknown) => void)[] = [];
	const coordinator = {
		acquirePipeline: async () => ({ pipeline: {}, dataLayout: {} }),
		releaseRenderer: () => {},
		rebuildRenderPlan: () => {},
		registerLayer: (_chart: string, layer: { draw: (pass: unknown) => void }) => {
			draws.push(layer.draw);
			return { remove: () => {} };
		},
		invalidateChart: () => {},
		registerMorphWork: () => {},
		removeMorphWork: () => {},
		retire: () => {},
		stageWrites: (r: typeof staged) => (staged = r),
		unstageWrites: () => (staged = null),
		holdLayout: (charts: readonly string[]) => {
			holds.push([...charts]);
			return () => void released++;
		},
		addAnimatedSource: () => {},
		removeAnimatedSource: () => {}
	};
	/** The chart's scales, as the draw-time origin check reads them. */
	const chart = {
		chartId: 'chart-1',
		scaleTypes: {},
		xScaleState: { gpuOriginNow: 0 },
		yScaleState: { gpuOriginNow: 0 }
	};
	const renderer = new BaseGPURenderer(
		'lines',
		{ getDevice: () => device } as never,
		coordinator as never,
		chart as never
	);
	await renderer.initialize({
		dataBindingConfig: [],
		markShaderCode: '',
		vertexBufferLayout: [],
		rendererDefinition: {}
	});

	let version = 1;
	let next: RebinDecision = null;
	const taken: number[] = [];
	/** What each ask was told of holding. */
	const canHolds: boolean[] = [];
	const source: RebinSource = {
		dataVersion: () => version,
		takeRebin: (canHold) => (taken.push(version), canHolds.push(canHold), next),
		commitLayout: () => {},
		layout: () => ({ kind: 'runs' })
	};
	return {
		renderer,
		source,
		morphs,
		taken,
		canHolds,
		/** The frame's flush, as the coordinator calls it; what it wrote, in order. */
		frame: () => {
			gpu.length = 0;
			const r = staged;
			staged = null;
			r?.flush();
			return [...gpu];
		},
		setVersion: (v: number) => (version = v),
		setNext: (d: RebinDecision) => (next = d),
		holds,
		released: () => released,
		chart,
		draws
	};
}

const X = 0;
const Y = 1;
const SERIES = 2;
const CONSTANTS = 5;

const DIM = new Float32Array([0, 1, 2]);
const SERIES_ROWS = new Float32Array(3);
const uniform = (first = 0) => {
	const bytes = new Uint8Array(16);
	bytes[0] = first;
	return bytes;
};

/** A path's commit as a driver builds it: a static dim, a value that travels or is replaced. */
function path(
	value: Float32Array,
	over: Partial<RendererCommit> & { travels?: boolean; land?: 'all' } = {}
): RendererCommit {
	const { travels = false, land, ...rest } = over;
	return {
		binning: null,
		morphed: travels ? { bandAxis: 'x', bandIds: DIM, channels: [[Y, value]], land } : null,
		columns: travels
			? [
					[X, DIM],
					[SERIES, SERIES_ROWS]
				]
			: [
					[X, DIM],
					[Y, value],
					[SERIES, SERIES_ROWS]
				],
		uniforms: [[CONSTANTS, uniform()]],
		count: 3,
		...rest
	};
}

describe('a commit', () => {
	it('reaches the GPU in the flush, in one order: what travels, the columns, the uniforms, the count', async () => {
		const { renderer, frame } = await setup();
		renderer.commit(path(new Float32Array(3), { travels: true }));
		expect(renderer.instanceCount).toBe(0);
		expect(frame()).toEqual(['morph', 'binding-0', 'binding-2', 'uniform-5']);
		expect(renderer.instanceCount).toBe(3);
	});

	it('is replaced whole by a later one before the frame', async () => {
		const { renderer, morphs, frame } = await setup();
		const first = new Float32Array(3);
		const second = new Float32Array(3);
		renderer.commit(path(first, { travels: true, count: 3 }));
		renderer.commit(path(second, { travels: true, count: 2 }));
		expect(frame()).toEqual(['morph', 'binding-0', 'binding-2', 'uniform-5']);
		expect(morphs.map((m) => m.data)).toEqual([second]);
		expect(renderer.instanceCount).toBe(2);
	});

	it('takes the rebin decision once, itself', async () => {
		const { renderer, source, taken, frame, setVersion } = await setup();
		const binning = { source, options: { geometry: 'point' as const } };
		renderer.commit(path(new Float32Array(3), { travels: true, binning }));
		frame();
		expect(taken).toEqual([1]);
		// The same commit again (a prop changed that it does not show): no new decision.
		renderer.commit(path(new Float32Array(3), { travels: true, binning }));
		frame();
		expect(taken).toEqual([1]);
		setVersion(2);
		renderer.commit(path(new Float32Array(3), { travels: true, binning }));
		frame();
		expect(taken).toEqual([1, 2]);
	});
});

describe('what a commit skips', () => {
	it('everything, when the GPU holds it all', async () => {
		const { renderer, frame } = await setup();
		const value = new Float32Array(3);
		renderer.commit(path(value));
		frame();
		renderer.commit(path(value));
		expect(frame()).toEqual([]);
	});

	it('all but the uniform, when only that changed', async () => {
		const { renderer, frame } = await setup();
		const value = new Float32Array(3);
		renderer.commit(path(value, { travels: true }));
		frame();
		renderer.commit(path(value, { travels: true, uniforms: [[CONSTANTS, uniform(7)]] }));
		// Not the morphed write: it would start the rows travelling again.
		expect(frame()).toEqual(['uniform-5']);
	});

	it('all but the column that changed', async () => {
		const { renderer, frame } = await setup();
		renderer.commit(path(new Float32Array(3)));
		frame();
		renderer.commit(path(new Float32Array(3)));
		expect(frame()).toEqual(['binding-1']);
	});

	it('nothing the frame never drew: it compares with the GPU, not with the commit before', async () => {
		const { renderer, morphs, frame } = await setup();
		const old = new Float32Array(3);
		renderer.commit(path(old, { travels: true }));
		frame();
		// A new result, then a prop change before the frame: the second carries
		// the same new rows as the first, which were never uploaded.
		const rows = new Float32Array(3);
		renderer.commit(path(rows, { travels: true }));
		renderer.commit(path(rows, { travels: true, uniforms: [[CONSTANTS, uniform(7)]] }));
		expect(frame()).toEqual(['morph', 'uniform-5']);
		expect(morphs.at(-1)!.data).toBe(rows);
	});

	it('a uniform by its bytes then, not by the array: one packed again in place is seen', async () => {
		const { renderer, frame } = await setup();
		const value = new Float32Array(3);
		const packed = uniform();
		renderer.commit(path(value, { uniforms: [[CONSTANTS, packed]] }));
		frame();
		packed[0] = 9;
		renderer.commit(path(value, { uniforms: [[CONSTANTS, packed]] }));
		expect(frame()).toEqual(['uniform-5']);
	});

	it('not a column whose rows travelled until now, nor one that starts to', async () => {
		const { renderer, frame } = await setup();
		const value = new Float32Array(3);
		// Runs, then the same array on a grid, then runs again.
		renderer.commit(path(value));
		frame();
		renderer.commit(path(value, { travels: true }));
		expect(frame()).toEqual(['morph']);
		renderer.commit(path(value));
		expect(frame()).toEqual(['binding-1']);
		renderer.commit(path(value, { travels: true }));
		expect(frame()).toEqual(['morph']);
	});

	it('nothing during a hold: a hold keeps its latest commit, not what the GPU has', async () => {
		const { renderer, source, morphs, frame, setVersion, setNext } = await setup();
		const binning = { source, options: { geometry: 'point' as const } };
		const drawn = new Float32Array(3);
		renderer.commit(path(drawn, { travels: true, binning }));
		frame();

		// A merge holds the layout drawn. Its commit is kept, not uploaded.
		setVersion(2);
		setNext({ kind: 'hold', map: new Uint32Array([4, 3, 3, 1, 0, 1, 2]) });
		const dim2 = new Float32Array([0, 1]);
		const held = path(new Float32Array(2), { travels: true, binning, count: 2 });
		renderer.commit({ ...held, columns: [[X, dim2]] });
		expect(frame()).toEqual(['gather']);
		expect(renderer.instanceCount).toBe(3);

		// Still holding, a commit with the dim the GPU has: kept too, over the
		// one the hold had. Skipped, the swap would write `dim2`.
		setVersion(3);
		renderer.commit(path(new Float32Array(3), { travels: true, binning }));
		expect(frame()).toEqual(['gather']);

		// The hold ends on a result that does not hold: that commit is the new
		// state, compared with what the GPU has (the dim drawn), and what the
		// hold kept is dropped, not written first to be overwritten.
		setVersion(4);
		setNext(null);
		renderer.commit(path(new Float32Array(3), { travels: true, binning }));
		const written = frame();
		expect(written).not.toContain('binding-0');
		expect(written).toContain('morph');
		expect(morphs.at(-1)!.held).toBe(false);
		expect(renderer.instanceCount).toBe(3);
	});
});

describe('a commit that lands at once', () => {
	it('still does when a later commit takes its place before the frame', async () => {
		const { renderer, morphs, frame } = await setup();
		const rows = new Float32Array(3);
		// A catch-up result lands; the driver says so once per data version.
		renderer.commit(path(rows, { travels: true, land: 'all' }));
		renderer.commit(path(rows, { travels: true, uniforms: [[CONSTANTS, uniform(7)]] }));
		frame();
		expect(morphs).toHaveLength(1);
		expect(morphs[0].land).toBe('all');
	});

	it('does not once it has been drawn', async () => {
		const { renderer, morphs, frame } = await setup();
		renderer.commit(path(new Float32Array(3), { travels: true, land: 'all' }));
		frame();
		renderer.commit(path(new Float32Array(3), { travels: true }));
		frame();
		expect(morphs.map((m) => m.land)).toEqual(['all', undefined]);
	});
});

describe('a partial write beside a commit', () => {
	it('makes the next commit write that uniform whole again, the same bytes or not', async () => {
		const { renderer, frame } = await setup();
		const value = new Float32Array(3);
		renderer.commit(path(value));
		frame();
		// A rung animates one field of the constants, then stops where it is.
		renderer.writeBufferAt(CONSTANTS, 4, new Float32Array(1));
		expect(frame()).toEqual(['uniform-5']);
		// The mark's uniform has not changed, but the GPU's has: it goes up
		// again, with the mark's own value for that field.
		renderer.commit(path(value));
		expect(frame()).toEqual(['uniform-5']);
		// And once it has, there is nothing to write.
		renderer.commit(path(value));
		expect(frame()).toEqual([]);
	});

	it('is kept when the commit waiting will make its buffer', async () => {
		const { renderer, frame } = await setup();
		renderer.commit(path(new Float32Array(3)));
		expect(renderer.writeBufferAt(CONSTANTS, 4, new Float32Array(1))).toBe(true);
		const written = frame();
		expect(written.indexOf('uniform-5')).toBeLessThan(written.lastIndexOf('uniform-5'));
	});
});

describe('a vertex slot in a commit', () => {
	const FACET_SLOT = 1;
	const FACET = new Float32Array([0, 0, 1]);

	it('is uploaded with the columns, then skipped while it is the same array', async () => {
		const { renderer, frame } = await setup();
		const value = new Float32Array(3);
		renderer.commit(path(value, { vertex: [[FACET_SLOT, FACET]] }));
		expect(frame()).toEqual(['binding-0', 'binding-1', 'binding-2', 'vertex-slot-1', 'uniform-5']);

		// Another style: the uniform alone goes up, not the facet index again.
		renderer.commit(
			path(value, { vertex: [[FACET_SLOT, FACET]], uniforms: [[CONSTANTS, uniform(1)]] })
		);
		expect(frame()).toEqual(['uniform-5']);

		// Another array is another result's rows, the same values or not.
		renderer.commit(
			path(value, {
				vertex: [[FACET_SLOT, new Float32Array(FACET)]],
				uniforms: [[CONSTANTS, uniform(1)]]
			})
		);
		expect(frame()).toEqual(['vertex-slot-1']);
	});

	it('is compared with the GPU, not with the commit before', async () => {
		const { renderer, frame } = await setup();
		const value = new Float32Array(3);
		renderer.commit(path(value, { vertex: [[FACET_SLOT, FACET]] }));
		frame();
		// Replaced before its frame, this one uploaded nothing.
		renderer.commit(path(value, { vertex: [[FACET_SLOT, new Float32Array(3)]] }));
		renderer.commit(path(value, { vertex: [[FACET_SLOT, FACET]] }));
		expect(frame()).toEqual([]);
	});

	it('is kept through a hold, and compared with the GPU by the result that ends it', async () => {
		const { renderer, source, frame, setVersion, setNext } = await setup();
		const binning = { source, options: { geometry: 'point' as const } };
		const travelling = (over: Partial<RendererCommit> = {}) =>
			path(new Float32Array(3), { travels: true, binning, ...over });
		renderer.commit(travelling({ vertex: [[FACET_SLOT, FACET]] }));
		expect(frame()).toContain('vertex-slot-1');

		// A merge holds the layout drawn: its facet index is kept, not uploaded.
		setVersion(2);
		setNext({ kind: 'hold', map: new Uint32Array([4, 3, 3, 1, 0, 1, 2]) });
		const first = new Float32Array([1, 1, 0]);
		renderer.commit(travelling({ vertex: [[FACET_SLOT, first]] }));
		expect(frame()).toEqual(['gather']);

		// Still holding, the array the GPU has: kept over the one the hold had.
		setVersion(3);
		renderer.commit(travelling({ vertex: [[FACET_SLOT, FACET]] }));
		expect(frame()).toEqual(['gather']);

		// The hold ends on a result that does not hold, with the array the GPU
		// has: nothing to upload. `first` was dropped with the hold.
		setVersion(4);
		setNext(null);
		renderer.commit(travelling({ vertex: [[FACET_SLOT, FACET]] }));
		expect(frame()).not.toContain('vertex-slot-1');

		// Another array is uploaded, once.
		setVersion(5);
		renderer.commit(travelling({ vertex: [[FACET_SLOT, first]] }));
		expect(frame().filter((w) => w === 'vertex-slot-1')).toHaveLength(1);
	});
});

describe('a commit again during a hold, of the morph it holds', () => {
	it('does not gather again: a label painted a frame after its data must not restart the ride', async () => {
		const { renderer, source, morphs, frame, setVersion, setNext } = await setup();
		const binning = { source, options: { geometry: 'point' as const } };
		renderer.commit(path(new Float32Array(3), { travels: true, binning }));
		frame();

		// A merge holds the layout drawn, and gathers its heights once.
		setVersion(2);
		setNext({ kind: 'hold', map: new Uint32Array([4, 3, 3, 1, 0, 1, 2]) });
		const heights = new Float32Array(2);
		const dim2 = new Float32Array([0, 1]);
		const held = path(heights, { travels: true, binning, count: 2 });
		renderer.commit({ ...held, columns: [[X, dim2]] });
		expect(frame()).toEqual(['gather']);

		// The same data version committed again with the SAME arrays (a new
		// commit object), and one more column: a label's slots, painted now.
		const LABEL_SLOTS = 16;
		const again = path(heights, { travels: true, binning, count: 2 });
		renderer.commit({
			...again,
			columns: [
				[X, dim2],
				[LABEL_SLOTS, new Float32Array(2)]
			]
		});
		// Nothing gathered (the ride goes on), nothing uploaded (the label waits
		// for the swap with the rest of the held layout's columns).
		expect(frame()).toEqual([]);
		expect(morphs.filter((m) => m.held)).toHaveLength(1);
	});
});

describe('a column refilled in place, with a version', () => {
	const commitOf = (ticks: Float32Array, version: number): RendererCommit => ({
		binning: null,
		morphed: null,
		columns: [[X, ticks, version]],
		uniforms: [[CONSTANTS, uniform()]],
		count: 3
	});

	it('is written again when its version moves, though the array is the one the GPU holds', async () => {
		const { renderer, frame } = await setup();
		// A double buffer: the front array and the back.
		const front = new Float32Array(3);
		const back = new Float32Array(3);
		renderer.commit(commitOf(front, 1));
		expect(frame()).toContain('binding-0');

		// Two updates in one frame: the back handed over, then the front refilled
		// and handed back. The second commit replaces the first before the flush.
		renderer.commit(commitOf(back, 2));
		front[0] = 5;
		renderer.commit(commitOf(front, 3));
		expect(frame()).toContain('binding-0');
	});

	it('is skipped when array and version are the ones written', async () => {
		const { renderer, frame } = await setup();
		const ticks = new Float32Array(3);
		renderer.commit(commitOf(ticks, 1));
		frame();
		renderer.commit(commitOf(ticks, 1));
		expect(frame()).not.toContain('binding-0');
	});
});

describe('a time bin’s edges written again for another GPU origin', () => {
	// The rows' identity: their exact lower edges, the same array for as long
	// as the result is, whatever f32 is uploaded for them (gpu/bin-edges).
	const IDS = Float64Array.of(315_619_200, 315_619_201, 315_619_202);
	const values = new Float32Array([1, 2, 3]);
	const commit = (over: Partial<RendererCommit>): RendererCommit => ({
		binning: null,
		morphed: null,
		columns: [],
		uniforms: [[CONSTANTS, uniform()]],
		count: 3,
		...over
	});

	it('where the edges are columns (a histogram along x): they are uploaded, and nothing travels', async () => {
		const { renderer, frame, morphs } = await setup();
		const morphed = { bandAxis: 'x' as const, bandIds: IDS, channels: [[Y, values]] as const };
		renderer.commit(commit({ morphed, columns: [[X, new Float32Array(3)]] }));
		frame();
		expect(morphs.length).toBe(1);

		// The origin stepped: other f32 for the same edges, the same ids and values.
		const stepped = new Float32Array([0, 1, 2]);
		renderer.commit(commit({ morphed: { ...morphed }, columns: [[X, stepped]] }));
		const wrote = frame();
		expect(morphs.length).toBe(1);
		expect(wrote).not.toContain('morph');
		expect(wrote.length).toBe(1);
	});

	it('where the edges are morphed channels (bars along y): a commit for another origin lands at once', async () => {
		const { renderer, frame, morphs } = await setup();
		const before = new Float32Array(3);
		renderer.commit(commit({ morphed: { bandAxis: 'y', bandIds: IDS, channels: [[X, before]] } }));
		frame();
		expect(morphs.length).toBe(1);

		// New arrays for the same edges ARE a morphed write: without `land`
		// the rows would travel from values counted from the old origin.
		const stepped = new Float32Array([0, 1, 2]);
		renderer.commit(
			commit({ morphed: { bandAxis: 'y', bandIds: IDS, channels: [[X, stepped]] }, originY: 4096 })
		);
		frame();
		expect(morphs.length).toBe(2);
		expect(morphs[1]).toMatchObject({ data: stepped, land: 'all', held: false });

		// The same origin again, other rows: an ordinary update, which travels.
		const next = new Float32Array([1, 2, 3]);
		renderer.commit(
			commit({ morphed: { bandAxis: 'y', bandIds: IDS, channels: [[X, next]] }, originY: 4096 })
		);
		frame();
		expect(morphs[2]).toMatchObject({ data: next, held: false });
		expect(morphs[2].land).toBeUndefined();
	});

	it('lands a commit whose other axis stepped, its own origin unchanged', async () => {
		const { renderer, frame, morphs } = await setup();
		const before = new Float32Array(3);
		renderer.commit(
			commit({
				morphed: { bandAxis: 'y', bandIds: IDS, channels: [[X, before]] },
				originY: 4096,
				originX: 0
			})
		);
		frame();
		const stepped = new Float32Array([0, 1, 2]);
		renderer.commit(
			commit({
				morphed: { bandAxis: 'y', bandIds: IDS, channels: [[X, stepped]] },
				originY: 4096,
				originX: 8192
			})
		);
		frame();
		expect(morphs.at(-1)).toMatchObject({ data: stepped, land: 'all' });
	});

	it('is not made while a layout is held: the renderer tells the coordinator for as long as it holds', async () => {
		const { renderer, source, frame, setVersion, setNext, holds, released } = await setup();
		const binning = { source, options: { geometry: 'point' as const } };
		renderer.commit(path(new Float32Array(3), { travels: true, binning }));
		frame();
		expect(holds).toEqual([]);

		// A merge holds the layout drawn: no GPU origin step under it.
		setVersion(2);
		setNext({ kind: 'hold', map: new Uint32Array([4, 3, 3, 1, 0, 1, 2]) });
		renderer.commit(path(new Float32Array(2), { travels: true, binning, count: 2 }));
		frame();
		expect(holds).toEqual([['chart-1']]);
		expect(released()).toBe(0);

		// Another result during the hold: the same hold, told once.
		setVersion(3);
		renderer.commit(path(new Float32Array(2), { travels: true, binning, count: 2 }));
		frame();
		expect(holds.length).toBe(1);

		// The hold ends: let go of, once.
		setVersion(4);
		setNext(null);
		renderer.commit(path(new Float32Array(3), { travels: true, binning }));
		frame();
		expect(released()).toBe(1);

		// A renderer destroyed while holding lets go too.
		setVersion(5);
		setNext({ kind: 'hold', map: new Uint32Array([4, 3, 3, 1, 0, 1, 2]) });
		renderer.commit(path(new Float32Array(2), { travels: true, binning, count: 2 }));
		frame();
		expect(holds.length).toBe(2);
		renderer.destroy();
		expect(released()).toBe(2);
	});

	it('says, while a page listens, each frame it is drawn at another origin than it committed', async () => {
		const { renderer, frame, chart, draws } = await setup();
		renderer.registerLayer(() => {});
		const draw = draws.at(-1)!;
		const seen: string[] = [];
		const stop = observeTransitions((r) => {
			if (r.part === 'origin') seen.push(r.detail ?? '');
		});
		renderer.commit(path(new Float32Array(3), { travels: false, originX: 4096 }));
		frame();
		chart.xScaleState.gpuOriginNow = 4096;
		draw({});
		await Promise.resolve();
		expect(seen).toEqual([]);

		// The scale stepped, and no commit for the new origin came: displaced.
		chart.xScaleState.gpuOriginNow = 8192;
		draw({});
		await Promise.resolve();
		expect(seen).toEqual(['drawn at another origin: committed 4096, 0; scales 8192, 0']);

		// Its commit for the new origin: drawn where it belongs again.
		renderer.commit(path(new Float32Array(3), { travels: false, originX: 8192 }));
		frame();
		draw({});
		await Promise.resolve();
		expect(seen).toHaveLength(1);
		stop();
	});

	it('does not start a hold on a new version at a new origin: what it would keep was written at the old one', async () => {
		const { renderer, source, frame, setVersion, setNext, holds, canHolds } = await setup();
		const binning = { source, options: { geometry: 'interval' as const, edges: [X, Y] as const } };
		renderer.commit(path(new Float32Array(3), { travels: true, binning }));
		frame();

		// A rebinned result and a step in one commit (a hard step as a result lands).
		setVersion(2);
		setNext({ kind: 'hold', map: new Uint32Array([4, 3, 3, 1, 0, 1, 2]) });
		renderer.commit(path(new Float32Array(3), { travels: true, binning, originX: 4096 }));
		frame();
		expect(canHolds.at(-1)).toBe(false);

		// At the origin it was committed for, a rebin holds as ever.
		setVersion(3);
		renderer.commit(path(new Float32Array(3), { travels: true, binning, originX: 4096 }));
		frame();
		expect(canHolds.at(-1)).toBe(true);
		expect(holds.length).toBe(1);
	});

	it('ends at a commit for another GPU origin: that commit lands whole, and no hold starts again', async () => {
		const { renderer, source, frame, setVersion, setNext, holds, released } = await setup();
		const binning = { source, options: { geometry: 'point' as const } };
		renderer.commit(path(new Float32Array(3), { travels: true, binning }));
		frame();
		setVersion(2);
		setNext({ kind: 'hold', map: new Uint32Array([4, 3, 3, 1, 0, 1, 2]) });
		const kept = path(new Float32Array(2), { travels: true, binning, count: 2 });
		renderer.commit({ ...kept, columns: [[X, new Float32Array([0, 1])]] });
		frame();
		expect(holds.length).toBe(1);
		expect(renderer.instanceCount).toBe(3);

		// The origin moved (a step, the scale's guard, a new t0): the same
		// version, its positions made again for the new origin.
		renderer.commit({ ...kept, columns: [[X, new Float32Array([5, 6])]], originX: 4096 });
		frame();
		expect(released()).toBe(1);
		expect(renderer.instanceCount).toBe(2);
		// The source would say "hold" again for this version: it is not asked.
		expect(holds.length).toBe(1);
	});
});
