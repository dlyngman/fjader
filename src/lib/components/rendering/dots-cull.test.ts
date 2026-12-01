import { describe, it, expect, beforeAll } from 'vitest';
import {
	cullCell,
	cullK,
	cullSaturation,
	CULL_MAX_K,
	DotsCull,
	reference,
	type CullInputs
} from './dots-cull';
import { BitsetCompactor, ScratchBuffer } from '$lib/gpu/BitsetCompactor';
import type { PlotViewport } from '$lib/gpu/plot-viewport';

/**
 * The culling's rules (rows a cell, the cell) and its bookkeeping against a
 * recording device: when it runs, what it dispatches, what it makes. Its
 * kernels run on a GPU in /test/dots-grid with `?cull=1`.
 */

beforeAll(() => {
	(globalThis as Record<string, unknown>).GPUBufferUsage ??= {
		COPY_SRC: 4,
		COPY_DST: 8,
		INDIRECT: 256,
		UNIFORM: 64,
		STORAGE: 128
	};
});

describe('rows a cell keeps', () => {
	it('hold what shows through them near 1/8, up to the cap', () => {
		expect(cullK(1)).toBe(1);
		expect(cullK(0.75)).toBe(2);
		expect(cullK(0.5)).toBe(3);
		expect(cullK(0.4)).toBe(CULL_MAX_K);
		expect(cullK(0.25)).toBe(CULL_MAX_K);
		expect(cullK(0.05)).toBe(CULL_MAX_K);
	});

	it('are the cap for an opacity a row, one for none or past opaque', () => {
		expect(cullK(null)).toBe(CULL_MAX_K);
		expect(cullK(0)).toBe(1);
		expect(cullK(1.5)).toBe(1);
	});
});

describe('a cell', () => {
	it('grows with a constant radius, one pixel at least', () => {
		expect(cullCell(1)).toBe(1);
		expect(cullCell(3)).toBe(2);
		expect(cullCell(4)).toBe(2);
		expect(cullCell(9)).toBe(6);
	});

	it('is one pixel for a radius a row', () => {
		expect(cullCell(null)).toBe(1);
	});
});

interface Fake {
	label: string;
	size: number;
}

function setup() {
	const made: Fake[] = [];
	const writes: string[] = [];
	const device = {
		createBuffer: (d: Fake) => {
			const b = { label: d.label, size: d.size };
			made.push(b);
			return b;
		},
		createShaderModule: () => ({}),
		createComputePipeline: (d: { label: string }) => ({
			label: d.label,
			getBindGroupLayout: () => ({})
		}),
		createBindGroup: (d: { label: string }) => ({ label: d.label }),
		queue: { writeBuffer: (b: Fake) => writes.push(b.label) }
	};
	const host = { device: device as never, retire: () => {} };
	const gpu = {
		device,
		bitsetCompactor: new BitsetCompactor(host),
		cullGrid: new ScratchBuffer(host, 'cull grid'),
		retire: () => {},
		// As the coordinator: the chart's group 0 again.
		rebindPlacement: (pass: GPUComputePassEncoder) =>
			pass.setBindGroup(0, { label: 'chart frame' } as never)
	};
	/** Each dispatch's group 0, as [pipeline, group]. */
	const groupZero: [string, string][] = [];
	const keepPipeline = { label: 'keep' };
	const renderer = {
		kernel: (name: string) => ({
			pipeline:
				name === 'cull-keep-top'
					? keepPipeline
					: { label: name === 'cull-mark-kept' ? 'mark' : 'tag' },
			layout: {}
		}),
		bufferFor: (binding: number) => ({ label: `own ${binding}`, size: 64 })
	};
	const column = (label: string) => ({ buffer: { label, size: 4 }, version: 1 });
	const inputs: CullInputs = {
		renderer: renderer as never,
		rows: 1_000_000,
		x: column('x') as never,
		y: column('y') as never,
		radius: null,
		mask: null,
		k: 3,
		cell: 1,
		commits: 1,
		panX: true,
		panY: true,
		saturate: 25
	};
	const cull = new DotsCull(gpu as never, inputs);
	const immediates = new Float32Array(16);
	const rows = new Uint32Array(immediates.buffer);
	const viewport = { width: 800, height: 600 } as PlotViewport;
	/** One frame's placement: the dispatches, as [pipeline, workgroups]. */
	const frame = () => {
		const dispatches: [string, number][] = [];
		let zero = 'chart frame';
		let pipeline = '';
		cull.place(
			{
				setImmediates: () => {},
				setPipeline: (p: { label: string }) => (pipeline = p.label),
				setBindGroup: (i: number, g: { label: string }) => {
					if (i === 0) zero = g.label;
				},
				dispatchWorkgroups: (n: number) => {
					dispatches.push([pipeline, n]);
					groupZero.push([pipeline, zero]);
				}
			} as never,
			immediates,
			rows,
			viewport
		);
		return dispatches;
	};
	return { cull, inputs, immediates, viewport, frame, made, writes, column, groupZero };
}

describe('a culling', () => {
	it('keeps the top rows, marks them and compacts them, once', () => {
		const { cull, frame } = setup();
		expect(cull.ready).toBe(false);
		expect(frame()).toEqual([
			['keep', Math.ceil(1_000_000 / 64)],
			['mark', Math.ceil((801 * 601) / 64)],
			['compact countWords', Math.ceil(Math.ceil(1_000_000 / 32) / 256)],
			['compact scanBlocks', 1],
			['compact writeRows', Math.ceil(Math.ceil(1_000_000 / 32) / 256)],
			['tag', Math.ceil(Math.min(1_000_000, 801 * 601 * 3) / 64)]
		]);
		expect(cull.ready).toBe(true);
		// An idle frame runs nothing.
		expect(frame()).toEqual([]);
	});

	it('strides past the workgroups a dispatch may have', () => {
		const { inputs, frame } = setup();
		inputs.rows = 20_000_000;
		expect(frame()[0]).toEqual(['keep', 65535]);
	});

	it('runs again when a scale moves, not when the entrance does', () => {
		const { immediates, frame } = setup();
		frame();
		immediates[8] = 0.5;
		expect(frame()).toEqual([]);
		immediates[1] = 2;
		expect(frame()).toHaveLength(6);
	});

	it('runs again for another mask, even at the same version', () => {
		const { inputs, frame } = setup();
		const a = { buffer: { label: 'mask a', size: 4 }, version: 1 };
		const b = { buffer: { label: 'mask b', size: 4 }, version: 1 };
		inputs.mask = a as never;
		frame();
		expect(frame()).toEqual([]);
		inputs.mask = b as never;
		expect(frame()).toHaveLength(6);
		b.version = 2;
		expect(frame()).toHaveLength(6);
		inputs.mask = null;
		expect(frame()).toHaveLength(6);
	});

	it('runs again on a commit (a radius, a size scale), a column landing, the plot resized', () => {
		const { inputs, viewport, frame, column } = setup();
		frame();
		inputs.commits++;
		expect(frame()).toHaveLength(6);
		(inputs.x as unknown as { version: number }).version++;
		expect(frame()).toHaveLength(6);
		inputs.radius = column('r') as never;
		expect(frame()).toHaveLength(6);
		viewport.width = 801;
		expect(frame()).toHaveLength(6);
		inputs.k = 4;
		expect(frame()).toHaveLength(6);
	});

	it('lists at most k rows a cell, and grows the list only for more', () => {
		const { inputs, viewport, frame, made } = setup();
		// More rows than the cells keep.
		inputs.rows = 10_000_000;
		frame();
		const lists = () => made.filter((b) => b.label === 'compact kept rows').map((b) => b.size);
		expect(lists()).toEqual([801 * 601 * 3 * 4]);
		// A smaller plot keeps the list it has.
		viewport.width = 400;
		frame();
		expect(lists()).toHaveLength(1);
		// A larger one grows it; a table of fewer rows than cells holds its rows.
		viewport.width = 1600;
		frame();
		expect(lists().at(-1)).toBe(1601 * 601 * 3 * 4);
		inputs.rows = 1000;
		frame();
		expect(lists().at(-1)).toBe(1000 * 4);
	});

	it('shares the grid, k u32 a cell and a count, and waits for its kernels', () => {
		const { cull, inputs, frame, made } = setup();
		inputs.renderer = { kernel: () => null, bufferFor: () => null } as never;
		expect(frame()).toEqual([]);
		expect(cull.ready).toBe(false);
		inputs.renderer = setup().inputs.renderer;
		frame();
		expect(made.filter((b) => b.label === 'cull grid').map((b) => b.size)).toEqual([
			801 * 601 * (3 + 1) * 4
		]);
	});

	it('gives up its list when released', () => {
		const { cull, frame } = setup();
		frame();
		cull.release();
		expect(cull.ready).toBe(false);
		expect(cull.kept).toBeNull();
	});
});

describe("the grid's reference", () => {
	/** An axis's immediates: p1, p2, p3, p4. */
	const axis = (p1: number, p3: number, p4 = 0) => Float32Array.of(p1, p1 + 1 / p3, p3, p4);

	it('is kept through a pan: the grid follows the rows', () => {
		const held = new Float64Array(4);
		expect(reference(held, axis(10, 0.5), 0, 800)).toBe(10);
		expect(reference(held, axis(12, 0.5), 0, 800)).toBe(10);
		// A stretch computed again in f32 from a moved domain is the same stretch.
		expect(reference(held, axis(13, 0.5 * (1 + 1e-7)), 0, 800)).toBe(10);
	});

	it('starts again at a zoom, a resize or a new symlog constant', () => {
		const held = new Float64Array(4);
		reference(held, axis(10, 0.5), 0, 800);
		expect(reference(held, axis(12, 0.25), 0, 800)).toBe(12);
		expect(reference(held, axis(14, 0.25), 0, 900)).toBe(14);
		expect(reference(held, axis(16, 0.25, 2), 0, 900)).toBe(16);
	});
});

describe('rows a cell counts', () => {
	it('stop where a stack shows under one level of 256', () => {
		// (1 - 0.2)^25 < 1/256 <= 0.8^24.
		expect(cullSaturation(0.2, 3)).toBe(25);
		expect(cullSaturation(0.5, 3)).toBe(8);
	});

	it('are none for an opaque dot, and the most for an opacity a row', () => {
		expect(cullSaturation(1, 1)).toBe(0);
		expect(cullSaturation(null, 3)).toBe(3 + 127);
		// A faint dot counts no further than its entry can say.
		expect(cullSaturation(0.01, 3)).toBe(3 + 127);
	});
});

describe("a culling among the chart's placement", () => {
	it("dispatches its own kernels with the chart's group 0, the compactor's with its own", () => {
		const { frame, groupZero } = setup();
		frame();
		expect(groupZero.map(([pipeline, group]) => `${pipeline}: ${group}`)).toEqual([
			'keep: chart frame',
			'mark: chart frame',
			'compact countWords: compact count',
			'compact scanBlocks: compact scan',
			'compact writeRows: compact write',
			'tag: chart frame'
		]);
	});
});
