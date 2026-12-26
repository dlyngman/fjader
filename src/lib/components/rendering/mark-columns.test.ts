import { describe, it, expect, beforeAll } from 'vitest';
import { MarkColumns, type CommitRows, type MarkColumnsHost } from './MarkColumns';
import type { BaseGPURenderer, RendererCommit } from './BaseGPURenderer.svelte';
import type { MorphWork } from '$lib/gpu/MorphedChannels';
import type { PathScale } from '$lib/gpu/PathTransitionShader';

/**
 * A path mark's columns: which commits go straight to the renderer, which are
 * kept a frame so the old side can be read first, and what the renderer is
 * told to draw. As calls made: the kernels are PathTransition's business.
 */

beforeAll(() => {
	(globalThis as Record<string, unknown>).GPUBufferUsage ??= {
		COPY_SRC: 4,
		COPY_DST: 8,
		UNIFORM: 64,
		STORAGE: 128
	};
	(globalThis as Record<string, unknown>).GPUShaderStage ??= { COMPUTE: 4 };
});

const linear = (min: number, max: number): PathScale => ({
	kind: 'linear',
	p: [min, max, 1 / (max - min), 0],
	px0: 0,
	pxLen: 100
});

function setup() {
	/** What the renderer was asked: `commit` (staged, as a mark does) or `apply` (now). */
	const calls: { how: 'commit' | 'apply'; commit: RendererCommit }[] = [];
	const buffer = (label: string) => ({ label, size: 1 << 20, destroy() {} });
	const device = {
		createBuffer: ({ label }: { label: string }) => buffer(label),
		createShaderModule: () => ({}),
		createBindGroupLayout: () => ({}),
		createPipelineLayout: () => ({}),
		createComputePipeline: ({ label }: { label: string }) => ({ label }),
		createBindGroup: () => ({}),
		queue: { writeBuffer() {} }
	} as unknown as GPUDevice;
	const renderer = {
		commit: (commit: RendererCommit) => calls.push({ how: 'commit', commit }),
		applyCommit: (commit: RendererCommit) => calls.push({ how: 'apply', commit }),
		bufferFor: (binding: number) => buffer(`rows-${binding}`)
	} as unknown as BaseGPURenderer;

	const kernels: string[] = [];
	let pipeline = '';
	const encoder = {
		copyBufferToBuffer() {},
		beginComputePass: () => ({
			setPipeline(p: { label?: string }) {
				const label = p.label ?? '';
				pipeline = label.startsWith('path-') ? label.split('-')[1] : 'resolve';
			},
			setBindGroup() {},
			setImmediates() {},
			dispatchWorkgroups() {
				kernels.push(pipeline);
			},
			end() {}
		})
	} as unknown as GPUCommandEncoder;

	const works = new Map<string, MorphWork>();
	let staged: { flush(): void } | null = null;
	const asked: string[] = [];
	const host: MarkColumnsHost = {
		registerMorphWork: (key, work) => void works.set(key, work),
		removeMorphWork: (key) => void works.delete(key),
		retire: () => {},
		addAnimatedSource: () => {},
		removeAnimatedSource: () => {},
		stageWrites: (writer) => {
			staged = writer;
			asked.push('stage');
		},
		unstageWrites: () => {
			staged = null;
			asked.push('unstage');
		},
		invalidateChart: (id) => asked.push(`invalidate ${id}`)
	};
	let scales: { dim: PathScale; value: PathScale; tween: null } | null = {
		dim: linear(0, 100),
		value: linear(0, 100),
		tween: null
	};
	const columns = new MarkColumns({
		device,
		host,
		label: 'line',
		renderer: () => renderer,
		charts: () => ['chart-1'],
		curve: 'linear',
		swap: false,
		faceted: false,
		bindings: { dim: 0, value: 1, series: 2, colour: 3, facet: 4, constants: 5 },
		clockHost: () => null,
		valueScale: () => null,
		scales: () => scales,
		constantsFor: (uniform) => uniform.slice(),
		onRest: () => rests++
	});
	let rests = 0;
	return {
		columns,
		/** How often the store said its rows are at rest. */
		rests: () => rests,
		calls,
		asked,
		kernels,
		/** The flush phase alone: a frame skipped for back-pressure never gets further. */
		flush: () => {
			const writer = staged;
			staged = null;
			writer?.flush();
		},
		/** A whole frame: the flush, then the compute work. The kernels it dispatched. */
		frame() {
			this.flush();
			kernels.length = 0;
			const ready = [...works.values()].filter((w) => w.prepare(encoder));
			if (ready.length > 0) {
				const pass = encoder.beginComputePass();
				for (const w of ready) w.dispatch(pass);
			}
			return [...kernels];
		},
		isStaged: () => staged !== null,
		noScales: () => (scales = null)
	};
}

/** A commit of `bins` rows of one series, on a grid, and what the driver says of them. */
function rows(
	bins: number,
	over: Partial<CommitRows> = {},
	uniform = 0
): [RendererCommit, CommitRows] {
	const dim = new Float32Array(bins);
	const value = new Float32Array(bins);
	const bytes = new Uint8Array(8);
	bytes[0] = uniform;
	return [
		{
			binning: null,
			morphed: { bandAxis: 'x', bandIds: dim, channels: [[1, value]] },
			columns: [[0, dim]],
			uniforms: [[5, bytes]],
			count: bins
		},
		{
			count: bins,
			layout: { kind: 'grid', facets: 1, bins, series: 1 },
			seriesIds: [0],
			rowsMoved: false,
			lands: false,
			...over
		}
	];
}
const moved = (bins: number, over: Partial<CommitRows> = {}) =>
	rows(bins, { rowsMoved: true, ...over });

/** `commit` as the store hands it on when its rows are another shape and are not resampled: landed. */
const landed = (commit: RendererCommit): RendererCommit => ({
	...commit,
	resampled: true,
	morphed: commit.morphed ? { ...commit.morphed, land: 'all' } : null
});

/** A store at rest with `bins` rows on screen. */
function atRest(bins = 8) {
	const t = setup();
	t.columns.commit(...rows(bins));
	t.calls.length = 0;
	t.asked.length = 0;
	return t;
}

/** A store whose transition from 8 to 16 bins is running. */
function running() {
	const t = atRest(8);
	t.columns.commit(...moved(16));
	t.frame();
	t.frame();
	t.calls.length = 0;
	t.asked.length = 0;
	return t;
}

describe('a path mark’s facets', () => {
	const grid = (bins: number, facetIds: number[]): Partial<CommitRows> => ({
		layout: { kind: 'grid', facets: facetIds.length, bins, series: 1 },
		facetIds
	});

	it('travel between results of the same facets', () => {
		const t = setup();
		t.columns.commit(...rows(8, grid(8, [-1, 0])));
		t.calls.length = 0;
		t.columns.commit(...moved(16, grid(16, [-1, 0])));
		// Kept, to be resampled.
		expect(t.calls).toEqual([]);
	});

	it('land where as many are others: no shape travels from one facet into another', () => {
		const t = setup();
		t.columns.commit(...rows(8, grid(8, [-1, 0])));
		t.calls.length = 0;
		const [commit, said] = moved(16, grid(16, [0, 1]));
		t.columns.commit(commit, said);
		expect(t.calls).toEqual([{ how: 'commit', commit: landed(commit) }]);
	});
});

describe('a path mark’s columns, at rest', () => {
	it('hand the first commit straight to the renderer', () => {
		const t = setup();
		const [commit, said] = moved(8);
		t.columns.commit(commit, said);
		expect(t.calls).toEqual([{ how: 'commit', commit }]);
		expect(t.isStaged()).toBe(false);
	});

	it('hand on rows that correspond: they fold, as they always have', () => {
		const t = atRest();
		const [commit, said] = rows(8);
		t.columns.commit(commit, said);
		expect(t.calls).toEqual([{ how: 'commit', commit }]);
		expect(t.columns.drawing).toBe(false);
	});

	it('hand on a commit that cannot be resampled, or that lands', () => {
		const t = atRest();
		const [runs] = moved(8);
		t.columns.commit(runs, null);
		const [landing, said] = moved(8, { lands: true });
		t.columns.commit(landing, said);
		expect(t.calls.map((c) => c.how)).toEqual(['commit', 'commit']);
	});

	it('hand on rows made for another GPU origin: they land, nothing is resampled', () => {
		const t = atRest();
		// Another shape of moved rows: a transition by every other measure
		// (the test after next). Its positions count from another origin.
		const [commit, said] = moved(16);
		t.columns.commit({ ...commit, originX: 4096 }, said);
		expect(t.calls.map((c) => c.how)).toEqual(['commit']);
		expect(t.isStaged()).toBe(false);
		expect(t.columns.drawing).toBe(false);
		// At that origin from here on, moved rows travel as ever.
		const [next, saidNext] = moved(8);
		t.columns.commit({ ...next, originX: 4096 }, saidNext);
		expect(t.isStaged()).toBe(true);
	});

	it('hand on the rows already on screen, though the rebin source still says "moved"', () => {
		// The source answers per data version: after a rebin has landed, a style
		// changed on the same result comes with rowsMoved still true.
		const t = setup();
		const [commit, said] = moved(8);
		t.columns.commit(commit, said);
		t.calls.length = 0;
		const restyled: RendererCommit = {
			...commit,
			uniforms: [[5, new Uint8Array([9, 0, 0, 0, 0, 0, 0, 0])]]
		};
		t.columns.commit(restyled, said);
		expect(t.calls).toEqual([{ how: 'commit', commit: restyled }]);
		expect(t.isStaged()).toBe(false);
		expect(t.frame()).toEqual([]);
	});

	it('hand on moved rows when the scales cannot carry a path (a band axis): they land', () => {
		const t = atRest();
		t.noScales();
		const [commit, said] = moved(16);
		t.columns.commit(commit, said);
		// Not resampled, and no map brings the rows on screen to these: with as
		// many rows on other bins a fold would take each value to the wrong one.
		expect(t.calls).toEqual([{ how: 'commit', commit: landed(commit) }]);
	});

	it('hand on a series that came or went the same way, when it cannot be resampled', () => {
		const t = setup();
		t.columns.commit(...rows(8, { seriesIds: [0, 1] }));
		t.calls.length = 0;
		t.noScales();
		const [commit, said] = rows(8, { seriesIds: [0, 2] });
		t.columns.commit(commit, said);
		expect(t.calls).toEqual([{ how: 'commit', commit: landed(commit) }]);
	});
});

describe('rows that moved', () => {
	it('are kept a frame: the old side is extracted before anything is written', () => {
		const t = atRest(8);
		t.columns.commit(...moved(16));
		// Nothing to the renderer; a flush and a frame asked for.
		expect(t.calls).toEqual([]);
		expect(t.asked).toEqual(['stage', 'invalidate chart-1']);

		// Frame N: the old side, and the next frame asked for.
		t.asked.length = 0;
		expect(t.frame()).toEqual(['extract']);
		expect(t.calls).toEqual([]);
		expect(t.asked).toEqual(['stage', 'invalidate chart-1']);
		expect(t.columns.drawing).toBe(false);
	});

	it('are then written straight through, and the samples drawn', () => {
		const t = atRest(8);
		const [commit, said] = moved(16);
		t.columns.commit(commit, said);
		t.frame();
		// Frame N+1.
		expect(t.frame()).toEqual(['extract', 'merge', 'merge', 'resolve', 'resolve']);
		expect(t.calls).toHaveLength(1);
		expect(t.calls[0].how).toBe('apply');
		// Past the renderer's own hold and remap, every row landing.
		expect(t.calls[0].commit.resampled).toBe(true);
		expect(t.calls[0].commit.morphed?.land).toBe('all');
		expect(t.calls[0].commit.columns).toBe(commit.columns);
		expect(t.columns.drawing).toBe(true);
		// 17 a slot, both sides' worth.
		expect(t.columns.count).toBe(34);
		for (const name of ['dim', 'value', 'series', 'colour', 'constants'] as const) {
			expect(t.columns.buffer(name), name).toBeDefined();
		}
		expect(t.isStaged()).toBe(false);
	});

	it('are not written while the old side’s extract has not run (a frame skipped)', () => {
		const t = atRest(8);
		t.columns.commit(...moved(16));
		// The flush that arms, with no compute after it: back-pressure.
		t.flush();
		// The next flush must wait too: the rows would be extracted as the old side.
		t.flush();
		expect(t.calls).toEqual([]);
		expect(t.isStaged()).toBe(true);
		// Once a frame has run the extract, the one after writes.
		expect(t.frame()).toEqual(['extract']);
		t.frame();
		expect(t.calls.map((c) => c.how)).toEqual(['apply']);
	});

	it('take the latest commit that comes before they are written, if the old side still serves', () => {
		const t = atRest(8);
		t.columns.commit(...moved(16));
		t.frame();
		const [later] = moved(12);
		t.columns.commit(later, moved(12)[1]);
		expect(t.frame()).toEqual(['extract', 'merge', 'merge', 'resolve', 'resolve']);
		expect(t.calls).toHaveLength(1);
		expect(t.calls[0].commit.columns).toBe(later.columns);
	});

	it('extract the old side again for a later commit the plan does not hold', () => {
		const t = atRest(8);
		t.columns.commit(...moved(16));
		t.frame();
		// Far more rows, and a second series: a wider stride, another slot.
		t.columns.commit(...moved(400, { seriesIds: [0, 7] }));
		// The rows on screen are still untouched: armed again, then started.
		expect(t.frame()).toEqual(['extract']);
		expect(t.calls).toEqual([]);
		expect(t.frame()).toEqual(['extract', 'merge', 'merge', 'resolve', 'resolve']);
		expect(t.calls.map((c) => c.how)).toEqual(['apply']);
	});

	it('give way to a commit that goes straight through', () => {
		const t = atRest(8);
		t.columns.commit(...moved(16));
		t.frame();
		const [fold, said] = rows(8);
		t.columns.commit(fold, said);
		expect(t.calls).toEqual([{ how: 'commit', commit: fold }]);
		// Nothing left to start.
		expect(t.frame()).toEqual([]);
		expect(t.columns.drawing).toBe(false);
	});
});

describe('while the samples travel', () => {
	it('new rows start the next transition in their own frame, from the samples on screen', () => {
		const t = running();
		t.columns.commit(...moved(12));
		expect(t.calls).toEqual([]);
		expect(t.frame()).toEqual(['pack', 'extract', 'merge', 'merge', 'resolve', 'resolve']);
		expect(t.calls.map((c) => c.how)).toEqual(['apply']);
		expect(t.calls[0].commit.resampled).toBe(true);
		expect(t.columns.drawing).toBe(true);
	});

	it('rows that only correspond travel on too: the shape on screen is not the rows', () => {
		const t = running();
		// A brush result on the same bins: at rest it would fold.
		t.columns.commit(...rows(16));
		expect(t.frame()).toEqual(['pack', 'extract', 'merge', 'merge', 'resolve', 'resolve']);
	});

	it('the same rows at another GPU origin land: the samples were taken at the old one', () => {
		const t = atRest(8);
		const [commit, said] = moved(16);
		t.columns.commit(commit, said);
		t.frame();
		t.frame();
		expect(t.columns.drawing).toBe(true);
		t.calls.length = 0;
		// The same columns written again at a new origin.
		const rebased: RendererCommit = { ...commit, originX: 4096 };
		t.columns.commit(rebased, said);
		expect(t.calls.map((c) => c.how)).toEqual(['commit']);
		expect(t.isStaged()).toBe(false);
		expect(t.columns.drawing).toBe(false);
	});

	it('the same rows with the other axis at another origin land too', () => {
		const t = atRest(8);
		const [commit, said] = moved(16);
		t.columns.commit(commit, said);
		t.frame();
		t.frame();
		t.calls.length = 0;
		// A line with time on both axes: y stepped, x did not.
		t.columns.commit({ ...commit, originY: 4096 }, said);
		expect(t.calls.map((c) => c.how)).toEqual(['commit']);
		expect(t.columns.drawing).toBe(false);
	});

	it('the same rows in another style go straight through, and nothing restarts', () => {
		const t = atRest(8);
		const [commit, said] = moved(16);
		t.columns.commit(commit, said);
		t.frame();
		t.frame();
		t.calls.length = 0;
		const restyled: RendererCommit = {
			...commit,
			uniforms: [[5, new Uint8Array([9, 0, 0, 0, 0, 0, 0, 0])]]
		};
		t.columns.commit(restyled, said);
		expect(t.calls).toEqual([{ how: 'commit', commit: restyled }]);
		expect(t.isStaged()).toBe(false);
		// No kernel runs again (and this fake's clock has not moved, so nothing
		// resolves either): the samples are the ones on screen.
		expect(t.frame()).toEqual([]);
		expect(t.columns.drawing).toBe(true);
	});

	it('rows a transition cannot hold are written in the frame that finds out, not the next', () => {
		const t = running();
		// More points than a slot holds: this one snaps.
		const [commit, said] = moved(40_000);
		t.columns.commit(commit, said);
		t.frame();
		// Applied now: staged from inside the flush it would wait a frame, and
		// that frame would draw the rows before. Landed: nothing brings the
		// rows on screen to these.
		expect(t.calls).toEqual([{ how: 'apply', commit: landed(commit) }]);
		expect(t.columns.drawing).toBe(false);
		expect(t.isStaged()).toBe(false);
	});

	it('a commit that lands, or cannot be resampled, ends it: the rows are drawn', () => {
		const t = running();
		const [landing, said] = moved(12, { lands: true });
		t.columns.commit(landing, said);
		expect(t.calls).toEqual([{ how: 'commit', commit: landed(landing) }]);
		expect(t.columns.drawing).toBe(false);
		expect(t.columns.buffer('dim')).toBeUndefined();
	});
});

describe('a renderer that draws the mark’s columns (an outline)', () => {
	/** An outline's renderer, and the commits it was handed. */
	function follower() {
		const got: { how: 'commit' | 'apply'; commit: RendererCommit }[] = [];
		const renderer = {
			commit: (commit: RendererCommit) => got.push({ how: 'commit', commit }),
			applyCommit: (commit: RendererCommit) => got.push({ how: 'apply', commit })
		} as unknown as BaseGPURenderer;
		return { renderer, got };
	}
	/** An outline's commit: no rows, a count and a uniform. */
	const outline = (count: number): RendererCommit => ({
		binning: null,
		morphed: null,
		columns: [],
		uniforms: [[5, new Uint8Array(8)]],
		count
	});

	it('has its commit applied in the store’s flush, with nothing held back at rest', () => {
		const t = atRest(8);
		const f = follower();
		const commit = outline(8);
		t.columns.commitFollower(f.renderer, commit);
		expect(f.got).toEqual([]);
		expect(t.isStaged()).toBe(true);
		t.frame();
		expect(f.got).toEqual([{ how: 'apply', commit }]);
	});

	it('is held through the frame the old side is read in: its count describes rows not yet written', () => {
		const t = atRest(8);
		const f = follower();
		// The fill's rows moved; the outline's commit for them, in the same tick.
		t.columns.commit(...moved(16));
		const commit = outline(16);
		t.columns.commitFollower(f.renderer, commit);
		// Frame N: the old side is extracted, nothing written. Not the outline's either.
		expect(t.frame()).toEqual(['extract']);
		expect(f.got).toEqual([]);
		// Frame N+1: the rows, then the outline's count and grid with them.
		t.frame();
		expect(t.calls.map((c) => c.how)).toEqual(['apply']);
		expect(f.got).toEqual([{ how: 'apply', commit }]);
	});

	it('is held whichever of the two commits came first', () => {
		const t = atRest(8);
		const f = follower();
		const commit = outline(16);
		// The outline's effect ran before the fill's.
		t.columns.commitFollower(f.renderer, commit);
		t.columns.commit(...moved(16));
		t.frame();
		expect(f.got).toEqual([]);
		t.frame();
		expect(f.got).toEqual([{ how: 'apply', commit }]);
	});

	it('keeps the latest of its commits', () => {
		const t = atRest(8);
		const f = follower();
		t.columns.commit(...moved(16));
		t.columns.commitFollower(f.renderer, outline(16));
		const later = outline(16);
		t.columns.commitFollower(f.renderer, later);
		t.frame();
		t.frame();
		expect(f.got).toEqual([{ how: 'apply', commit: later }]);
	});

	it('gets what was kept for it when the store goes, and nothing once it is forgotten', () => {
		const t = atRest(8);
		const f = follower();
		const g = follower();
		const commit = outline(8);
		t.columns.commitFollower(f.renderer, commit);
		t.columns.commitFollower(g.renderer, outline(8));
		t.columns.forget(g.renderer);
		t.columns.destroy();
		expect(f.got).toEqual([{ how: 'commit', commit }]);
		expect(g.got).toEqual([]);
		// With no store, straight to it.
		const after = outline(4);
		t.columns.commitFollower(f.renderer, after);
		expect(f.got.at(-1)).toEqual({ how: 'commit', commit: after });
	});
});

describe('a series that came or went, on the same bins', () => {
	it('is resampled though no row moved: other ids', () => {
		const t = setup();
		t.columns.commit(...rows(8, { seriesIds: [0, 1] }));
		t.calls.length = 0;
		// The same bins, another series in place of one: no rebin map says so.
		t.columns.commit(...rows(8, { seriesIds: [0, 2] }));
		expect(t.calls).toEqual([]);
		expect(t.frame()).toEqual(['extract']);
		t.frame();
		expect(t.columns.drawing).toBe(true);
	});

	it('is resampled under the same ids: a series a topN left out keeps its rows, as gaps', () => {
		const t = setup();
		t.columns.commit(...rows(8, { seriesIds: [0, 1], extents: Uint32Array.of(1, 8, 1, 8) }));
		t.calls.length = 0;
		t.columns.commit(...rows(8, { seriesIds: [0, 1], extents: Uint32Array.of(1, 8, 0, 0) }));
		expect(t.calls).toEqual([]);
		t.frame();
		t.frame();
		expect(t.columns.drawing).toBe(true);
	});

	it('is resampled when a series begins at another bin: a value cannot travel from a gap', () => {
		const t = setup();
		t.columns.commit(...rows(8, { seriesIds: [0, 1], extents: Uint32Array.of(1, 8, 3, 8) }));
		t.calls.length = 0;
		t.columns.commit(...rows(8, { seriesIds: [0, 1], extents: Uint32Array.of(1, 8, 1, 8) }));
		expect(t.calls).toEqual([]);
		t.frame();
		t.frame();
		expect(t.columns.drawing).toBe(true);
	});

	it('folds as ever when the same series are there', () => {
		const t = setup();
		t.columns.commit(...rows(8, { seriesIds: [0, 1], extents: Uint32Array.of(1, 8, 1, 8) }));
		t.calls.length = 0;
		const [commit, said] = rows(8, { seriesIds: [0, 1], extents: Uint32Array.of(1, 8, 1, 8) });
		t.columns.commit(commit, said);
		expect(t.calls).toEqual([{ how: 'commit', commit }]);
		expect(t.columns.drawing).toBe(false);
	});
});

describe('runs', () => {
	/** A commit of `count` rows as runs of one series, and what the driver says of them. */
	function runs(count: number, over: Partial<CommitRows> = {}): [RendererCommit, CommitRows] {
		const dim = new Float32Array(count);
		const value = new Float32Array(count);
		return [
			{
				binning: null,
				morphed: null,
				columns: [
					[0, dim],
					[1, value]
				],
				uniforms: [[5, new Uint8Array(8)]],
				count
			},
			{
				count,
				layout: { kind: 'runs' },
				seriesIds: [0],
				rowsMoved: true,
				lands: false,
				points: () => count,
				...over
			}
		];
	}
	function runsAtRest(count = 8, over: Partial<CommitRows> = {}) {
		const t = setup();
		t.columns.commit(...runs(count, over));
		t.calls.length = 0;
		return t;
	}

	it('travel to other rows as a grid does: the old side a frame before the rows', () => {
		const t = runsAtRest(8);
		const [commit, said] = runs(20);
		t.columns.commit(commit, said);
		expect(t.calls).toEqual([]);
		expect(t.frame()).toEqual(['extract']);
		expect(t.calls).toEqual([]);
		expect(t.frame()).toEqual(['extract', 'merge', 'merge', 'resolve', 'resolve']);
		expect(t.calls.map((c) => c.how)).toEqual(['apply']);
		expect(t.columns.drawing).toBe(true);
	});

	it('say how many rows the renderer holds: not a kept commit’s', () => {
		const t = runsAtRest(8);
		expect(t.columns.rowCount).toBe(8);
		t.columns.commit(...runs(20));
		// Frame N reads the old side: the buffers hold the 8 still.
		t.frame();
		expect(t.columns.rowCount).toBe(8);
		t.frame();
		expect(t.columns.rowCount).toBe(20);
	});

	it('with no bound on a series’ rows go straight through', () => {
		const t = runsAtRest(8);
		const [commit, said] = runs(20, { points: undefined });
		t.columns.commit(commit, said);
		expect(t.calls).toEqual([{ how: 'commit', commit }]);
	});

	it('snap when a series may have more rows than a slot holds', () => {
		const t = runsAtRest(8);
		const [commit, said] = runs(50_000);
		t.columns.commit(commit, said);
		t.frame();
		expect(t.calls).toEqual([{ how: 'apply', commit: landed(commit) }]);
		expect(t.columns.drawing).toBe(false);
	});

	describe('drawn by a decimator', () => {
		/** A decimator's output for a commit's rows, and when it was asked for. */
		function decimated(count: number, asked: string[], name: string, points = 64) {
			const out = (label: string) => ({ label, size: 1 << 20 }) as unknown as GPUBuffer;
			return runs(count, {
				points: () => points,
				drawn: () => {
					asked.push(name);
					return {
						dim: out('x'),
						value: out('y'),
						series: out('s'),
						colour: out('c'),
						count: points
					};
				}
			});
		}

		it('are read from its output: the old rows’ in frame N, the new rows’ once they are written', () => {
			const asked: string[] = [];
			const t = setup();
			t.columns.commit(...decimated(5000, asked, 'old'));
			t.calls.length = 0;
			t.columns.commit(...decimated(9000, asked, 'new'));
			expect(asked).toEqual([]);
			expect(t.frame()).toEqual(['extract']);
			expect(asked).toEqual(['old']);
			expect(t.calls).toEqual([]);
			expect(t.frame()).toEqual(['extract', 'merge', 'merge', 'resolve', 'resolve']);
			// After the rows: the output made here is the one the decimator
			// writes into later in this frame.
			expect(asked).toEqual(['old', 'new']);
			expect(t.calls.map((c) => c.how)).toEqual(['apply']);
			expect(t.columns.drawing).toBe(true);
		});

		it('are budgeted by what the decimator says a series has, not by the rows', () => {
			// A million rows, four points a bin: it travels.
			const asked: string[] = [];
			const t = setup();
			t.columns.commit(...decimated(1_000_000, asked, 'old', 12_000));
			t.columns.commit(...decimated(900_000, asked, 'new', 12_000));
			t.frame();
			t.frame();
			expect(t.columns.drawing).toBe(true);
		});

		it('snap when the output cannot be read: the decimator is gone', () => {
			const t = setup();
			t.columns.commit(...runs(5000, { points: () => 64, drawn: () => null }));
			t.calls.length = 0;
			const [commit, said] = runs(9000, { points: () => 64, drawn: () => null });
			t.columns.commit(commit, said);
			t.frame();
			expect(t.calls).toEqual([{ how: 'apply', commit: landed(commit) }]);
			expect(t.columns.drawing).toBe(false);
		});
	});
});

describe('a store going away', () => {
	it('takes back its flush', () => {
		const t = atRest(8);
		t.columns.commit(...moved(16));
		t.asked.length = 0;
		t.columns.destroy();
		expect(t.asked).toEqual(['unstage']);
		// And takes no more commits.
		t.columns.commit(...moved(12));
		expect(t.calls).toEqual([]);
	});
});

describe('when a commit’s rows are at rest', () => {
	// What a mark waits for to take down what it drew only to travel from or
	// to (a smoothing overlay collapsing onto its line). Said once a commit,
	// whichever way the rows got there: a commit that never says it would
	// leave such a mark waiting for good.
	it('is said at once for a commit handed straight to the renderer', () => {
		const t = setup();
		t.columns.commit(...rows(8));
		expect(t.rests()).toBe(1);
		// Rows that correspond fold in the renderer: at rest as far as the store goes.
		t.columns.commit(...rows(8));
		expect(t.rests()).toBe(2);
		// And one that cannot be resampled.
		const [runs] = rows(8);
		t.columns.commit(runs, null);
		expect(t.rests()).toBe(3);
	});

	it('is not said while rows are kept, an old side is armed or the samples travel', () => {
		const t = atRest(8);
		const before = t.rests();
		t.columns.commit(...moved(16));
		expect(t.rests()).toBe(before);
		t.frame();
		expect(t.rests()).toBe(before);
		t.frame();
		expect(t.columns.drawing).toBe(true);
		expect(t.rests()).toBe(before);
	});

	it('is said once when a running transition is landed by the next commit', () => {
		const t = running();
		const before = t.rests();
		t.columns.commit(...moved(8, { lands: true }));
		expect(t.columns.drawing).toBe(false);
		expect(t.rests()).toBe(before + 1);
	});

	it('is said when a kept commit is landed in the flush, with no transition to land later', () => {
		const t = atRest(8);
		const before = t.rests();
		t.columns.commit(...moved(16));
		// The scales go (the axis became a band) before the frame.
		t.noScales();
		t.frame();
		expect(t.rests()).toBe(before + 1);
		// Nothing more is owed.
		t.frame();
		expect(t.rests()).toBe(before + 1);
	});

	it('is said for the latest commit only: one arriving while another travels restarts the wait', () => {
		const t = running();
		const before = t.rests();
		t.columns.commit(...moved(12));
		expect(t.rests()).toBe(before);
	});
});
