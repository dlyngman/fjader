import { describe, it, expect, beforeAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scaleTemplateSystem } from '$lib/gpu/ScaleTemplateSystem';
import {
	cullCell,
	cullK,
	cullSaturation,
	gridFor,
	GRID_BUDGET,
	CULL_MAX_K,
	DotsCull,
	cellGrid,
	axisOrigin,
	ORIGIN_DRIFT,
	DOTS_CULL_KERNELS,
	noDotExpr,
	type CullInputs
} from './dots-cull';
import dotsDriverSource from './DotsDriver.svelte.ts?raw';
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
	it('grows with a constant radius from 1.5 px', () => {
		expect(cullCell(3)).toBe(2);
		expect(cullCell(4)).toBe(2);
		expect(cullCell(9)).toBe(6);
	});

	it('is a device pixel (0) for a small dot or a radius a row', () => {
		expect(cullCell(1)).toBe(0);
		expect(cullCell(null)).toBe(0);
	});
});

describe('a grid', () => {
	it('is a cell a device pixel, a row and a column more, k + 1 u32 a cell', () => {
		expect(gridFor(800, 600, 1, 3, GRID_BUDGET)).toEqual({ cellPx: 1, gridW: 801, gridH: 601 });
	});

	it('takes coarser cells where it would pass its budget', () => {
		// A maximized 4K plot at a device pixel a cell: 3840 x 2160 x 4 x 4 = 133 MB.
		const { cellPx, gridW, gridH } = gridFor(3840, 2160, 1, 3, GRID_BUDGET);
		expect(cellPx).toBeGreaterThan(1);
		expect(gridW * gridH * 4 * 4).toBeLessThanOrEqual(GRID_BUDGET);
		// And no coarser than it needs: a hair finer would not fit.
		const finer = cellPx / 1.02;
		expect((Math.ceil(3840 / finer) + 1) * (Math.ceil(2160 / finer) + 1) * 16).toBeGreaterThan(
			GRID_BUDGET
		);
	});

	it('fits a smaller device limit', () => {
		const { gridW, gridH } = gridFor(3840, 2160, 1, 3, 8 * 1024 * 1024);
		expect(gridW * gridH * 16).toBeLessThanOrEqual(8 * 1024 * 1024);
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
	/** How often a culling asked for the frame's pass. */
	const opened = { count: 0 };
	/** One frame's placement: the dispatches, as [pipeline, workgroups]. */
	const frame = () => {
		const dispatches: [string, number][] = [];
		let zero = 'chart frame';
		let pipeline = '';
		const pass = {
			setImmediates: () => {},
			setPipeline: (p: { label: string }) => (pipeline = p.label),
			setBindGroup: (i: number, g: { label: string }) => {
				if (i === 0) zero = g.label;
			},
			dispatchWorkgroups: (n: number) => {
				dispatches.push([pipeline, n]);
				groupZero.push([pipeline, zero]);
			}
		} as unknown as GPUComputePassEncoder;
		cull.place(() => (opened.count++, pass), immediates, rows, viewport);
		return dispatches;
	};
	return { cull, inputs, immediates, viewport, frame, made, writes, column, groupZero, opened };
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

	it('runs again when a grouped dot’s sub-band may have moved, with no commit', () => {
		const { inputs, frame, column } = setup();
		const scale = { groupVersion: 1 };
		frame();
		inputs.group = column('group') as never;
		inputs.groupScale = scale;
		expect(frame()).toHaveLength(6);
		expect(frame()).toEqual([]);
		// The scale's block was packed, or its categories changed order.
		scale.groupVersion++;
		expect(frame()).toHaveLength(6);
		(inputs.group as unknown as { version: number }).version++;
		expect(frame()).toHaveLength(6);
		// Its ids not on the GPU yet: what was listed stays.
		inputs.group = { buffer: null, version: 0 };
		expect(frame()).toEqual([]);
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

describe("the grid's cells", () => {
	const f = Math.fround;
	/** A row's cell along an axis, as the kernel finds it: t = (u - p1) * p3. */
	const at = (u: number, p1: number, p3: number, size: number, min: number) => {
		const g = cellGrid(f(p1), f(p3), size, min, true);
		return Math.floor(g.phase + (u - f(p1)) * f(p3) * g.cells);
	};

	it('are 1 to 2 times the smallest cell, a step of 2^n units', () => {
		for (const p3 of [1, 0.37, 1 / 3000, 1 / 3.6e6, 12.5, -0.2]) {
			const g = cellGrid(0, p3, 800, 2, true);
			expect(g.cellPx).toBeGreaterThanOrEqual(2);
			expect(g.cellPx).toBeLessThan(4);
			const step = 1 / (Math.abs(p3) * g.cells);
			expect(Math.log2(step)).toBeCloseTo(Math.round(Math.log2(step)), 9);
			expect(g.cells).toBeCloseTo(800 / g.cellPx, 9);
		}
	});

	it('keep a value in its cell through a pan and a zoom within a step', () => {
		// floor(phase + t * cells) is floor(u / step) less a whole number,
		// floor(p1 / step): the cell a value is in does not depend on the view.
		// 800 px, 2 px at least: a step of 1/16 for 32 to 64 px a unit (p3 0.04 to 0.08).
		const step = 1 / 16;
		const views = [
			[10, 0.06],
			[10.3, 0.06],
			[11.7, 0.045],
			[9.95, 0.079]
		];
		for (const [p1, p3] of views) {
			const g = cellGrid(p1, p3, 800, 2, true);
			expect(1 / (p3 * g.cells)).toBeCloseTo(step, 12);
			for (const u of [10.01, 10.5, 11.25, 12.999]) {
				const cell = Math.floor(g.phase + (u - p1) * p3 * g.cells) + Math.floor(p1 / step);
				expect(cell).toBe(Math.floor(u / step));
			}
		}
	});

	it('runs the other way on a reversed axis, still fixed in its units', () => {
		const step = 1 / 16;
		for (const [p1, p3] of [
			[10, -0.06],
			[10.4, -0.05]
		]) {
			const g = cellGrid(p1, p3, 800, 2, true);
			for (const u of [9.01, 9.5, 9.93]) {
				const cell = Math.floor(g.phase + (u - p1) * p3 * g.cells) + Math.floor(-p1 / step);
				expect(cell).toBe(Math.floor(-u / step));
			}
		}
	});

	it('hold a time in ms, as the kernel reads it in f32', () => {
		// Two days around 2024, a cell of an hour or two: the phase is taken in f64.
		const p1 = f(1.7e12);
		const p3 = f(1 / 1.728e8);
		const g = cellGrid(p1, p3, 1600, 2, true);
		expect(g.phase).toBeGreaterThanOrEqual(0);
		expect(g.phase).toBeLessThan(1);
		expect(Number.isFinite(g.cells)).toBe(true);
		expect(g.cellPx).toBeGreaterThanOrEqual(2);
	});

	it('are fixed on screen for a band axis, or a scale with no stretch', () => {
		const fixed = { pans: false, step: NaN, cells: 400, phase: 0, cellPx: 2 };
		expect(cellGrid(5, 0.5, 800, 2, false)).toEqual(fixed);
		expect(cellGrid(5, 0, 800, 2, true)).toEqual(fixed);
		expect(cellGrid(NaN, 0.5, 800, 2, true)).toEqual(fixed);
		expect(cellGrid(5, Infinity, 800, 2, true)).toEqual(fixed);
	});

	it('are where the kernel puts them, from an origin near p1 in f32', () => {
		// The kernel: fract(sign(p3) * (p1 - origin) / step), all in f32.
		const kernelPhase = (p1: number, p3: number, origin: number, step: number) => {
			const o = f(f(Math.sign(p3) * f(f(p1) - f(origin))) / f(step));
			return o - Math.floor(o);
		};
		const cases = [
			[10.3, 0.06],
			[-7.25, 0.5],
			[1.7e12, 1 / 1.728e8],
			[3, -0.2]
		];
		for (const [p1, p3] of cases) {
			const g = cellGrid(f(p1), f(p3), 800, 2, true);
			const origin = axisOrigin(new Float64Array([NaN, NaN]), f(p1), g.step);
			expect(kernelPhase(p1, p3, origin, g.step)).toBeCloseTo(g.phase, 4);
		}
	});

	it('take an origin on the step, exact in f32, kept through a pan', () => {
		const held = new Float64Array([NaN, NaN]);
		const step = 1 / 64;
		const origin = axisOrigin(held, 10.3, step);
		expect(origin / step).toBe(Math.floor(origin / step));
		expect(Math.fround(origin)).toBe(origin);
		expect(origin).toBeLessThanOrEqual(10.3);
		// Panning within ORIGIN_DRIFT steps keeps it; past them, or a new step, moves it.
		expect(axisOrigin(held, 10.3 + (ORIGIN_DRIFT - 1) * step, step)).toBe(origin);
		expect(axisOrigin(held, 10.3 + (ORIGIN_DRIFT + 1) * step, step)).not.toBe(origin);
		const moved = held[0];
		expect(axisOrigin(held, held[0], step / 2)).toBe(moved);
		expect(held[1]).toBe(step / 2);
	});

	it('do not move a row at the edge of a step for a pan', () => {
		// The same u, panned by a fraction of a cell: one cell along, never two.
		const before = at(3.2, 3, 0.25, 800, 2);
		const after = at(3.2, 3.001, 0.25, 800, 2);
		expect(Math.abs(after - before)).toBeLessThanOrEqual(1);
	});
});

/**
 * Keep-top-k as the kernel does it, on the CPU: each cell keeps its k
 * highest rows. Every row is inside the plot (t in [0, 1)), so nothing is
 * clamped into a border cell.
 */
function keptRows(
	xs: Float64Array,
	ys: Float64Array,
	view: { x: [number, number]; y: [number, number] },
	k: number,
	min: number
): Set<number> {
	const axis = ([p1, p3]: [number, number], size: number) => cellGrid(p1, p3, size, min, true);
	const gx = axis(view.x, 800);
	const gy = axis(view.y, 600);
	const cells = new Map<string, number[]>();
	for (let row = 0; row < xs.length; row++) {
		const cx = Math.floor(gx.phase + (xs[row] - view.x[0]) * view.x[1] * gx.cells);
		const cy = Math.floor(gy.phase + (ys[row] - view.y[0]) * view.y[1] * gy.cells);
		const key = `${cx},${cy}`;
		const list = cells.get(key) ?? [];
		list.push(row);
		cells.set(key, list);
	}
	const kept = new Set<number>();
	for (const list of cells.values()) {
		for (const row of list.sort((a, b) => b - a).slice(0, k)) kept.add(row);
	}
	return kept;
}

describe('what a zoom keeps', () => {
	// Rows in [0.4, 0.6]², dense enough that most cells hide rows.
	const n = 20_000;
	const xs = new Float64Array(n);
	const ys = new Float64Array(n);
	let seed = 7;
	const rand = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
	for (let i = 0; i < n; i++) {
		xs[i] = 0.4 + 0.2 * rand();
		ys[i] = 0.4 + 0.2 * rand();
	}
	/** A view centred on the rows, `zoom` times the unit domain, all rows inside. */
	const view = (zoom: number, panX = 0) => {
		const span = 1 / zoom;
		const p1 = 0.5 - span / 2 + panX;
		return { x: [p1, zoom] as [number, number], y: [0.5 - span / 2, zoom] as [number, number] };
	};

	it('is the same rows through a pan and a zoom within a step', () => {
		// 800 × 600 px, 8 px at least: a step of 1/128 on both axes for zooms
		// 1.71 to 2.56 (x: 1024 to 2048 px a unit; y: the same on 600 px).
		const a = keptRows(xs, ys, view(1.8), 2, 8);
		const b = keptRows(xs, ys, view(2.2, 0.01), 2, 8);
		const c = keptRows(xs, ys, view(2.5, -0.005), 2, 8);
		expect([...b].sort()).toEqual([...a].sort());
		expect([...c].sort()).toEqual([...a].sort());
	});

	it('only adds rows zooming in across a step, only takes them away zooming out', () => {
		for (const k of [1, 2, 6]) {
			// A step of 1/128 at zoom 2, 1/256 at 4.2 (on both axes).
			const coarse = keptRows(xs, ys, view(2), k, 8);
			const fine = keptRows(xs, ys, view(4.2), k, 8);
			expect(fine.size).toBeGreaterThan(coarse.size);
			for (const row of coarse) expect(fine.has(row)).toBe(true);
		}
	});
});

describe('rows a cell counts', () => {
	it('are as many as a bottom kept row can stand for, whatever the opacity', () => {
		expect(cullSaturation(1)).toBe(1 + 127);
		expect(cullSaturation(3)).toBe(3 + 127);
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

describe('a culling run again', () => {
	it('with nothing changed asks for no pass: the frame may then have none', () => {
		const { frame, opened } = setup();
		frame();
		expect(opened.count).toBe(1);
		expect(frame()).toEqual([]);
		expect(opened.count).toBe(1);
	});

	it('makes no cell larger than the rule: half to once its size', () => {
		const { inputs, immediates, frame } = setup();
		// A 4 px rule on an 800 × 600 plot; 400 and 300 px a unit.
		inputs.cell = 4;
		immediates[2] = 0.5;
		immediates[6] = 0.5;
		const mark = frame().find(([pipeline]) => pipeline === 'mark')!;
		// Steps of 1/128 on both: cells of 3.125 px on x and 2.34 px on y, 256
		// across and 256 up, a row and a column more: under the rule's 4 px,
		// not under 2.
		expect(mark[1]).toBe(Math.ceil((257 * 257) / 64));
	});

	it('uploads its parameters only when they change: not for a brush, a pan or a zoom within a step', () => {
		const { inputs, immediates, frame, writes } = setup();
		const mask = { buffer: { label: 'mask', size: 4 }, version: 1 };
		inputs.mask = mask as never;
		immediates[2] = 0.5;
		frame();
		const uploads = () => writes.filter((label) => label === 'dots cull params').length;
		expect(uploads()).toBe(1);
		// A brush frame: the mask's bits moved, the parameters did not.
		mask.version++;
		expect(frame()).toHaveLength(6);
		expect(uploads()).toBe(1);
		// 400 px a unit on 800 px, cells of 1 px at least: a step of 1/256.
		// A pan: the kernel takes the phase from the chart's scales.
		immediates[0] = 3.3;
		expect(frame()).toHaveLength(6);
		expect(uploads()).toBe(1);
		// A zoom within the step (480 px a unit): the cells across, the same.
		immediates[2] = 0.6;
		expect(frame()).toHaveLength(6);
		expect(uploads()).toBe(1);
		// A zoom across it (200 px a unit: a step of 1/128): a new step.
		immediates[2] = 0.25;
		frame();
		expect(uploads()).toBe(2);
		// A pan far past the origin (more than ORIGIN_DRIFT steps): a new origin.
		immediates[0] = 3.3 + (ORIGIN_DRIFT + 1) / 128;
		frame();
		expect(uploads()).toBe(3);
	});
});

describe('a dot with no radius', () => {
	// A NULL radius arrives as NaN. A float test of it is folded away on
	// Apple GPUs, so the test is by its bits, and the draw and keepTop share it.
	it('is tested by its bits as well as by its sign', () => {
		expect(noDotExpr('r')).toContain('bitcast<u32>(r)');
		expect(noDotExpr('r')).toContain('!(r > 0.0)');
	});

	it('is kept nowhere by keepTop', () => {
		const keepTop = DOTS_CULL_KERNELS.find((k) => k.name === 'cull-keep-top')!;
		expect(keepTop.code).toContain(noDotExpr('displayRadius'));
	});

	it('is no quad in the draw', () => {
		expect(dotsDriverSource).toContain("!${noDotExpr('displayRadius')}");
	});
});

// ----- The kernels' WGSL, where naga is installed -----

const naga = spawnSync('naga', ['--version']).status === 0;

/**
 * Each culling kernel as the coordinator compiles it (the scale templates
 * around it, for the dots' definition), validated by naga. Not Chrome's
 * compiler, which is stricter in places (docs: a kernel still runs on a
 * device before it is trusted), but it catches a reserved word, a type
 * error or a missing declaration before a page shows "draws nothing".
 *
 * naga (30) knows neither the immediates extension nor push constants in
 * WGSL: the chart's scales are declared to it as a uniform in a group of
 * their own, which reads the same to the code that uses them.
 */
describe.skipIf(!naga)('the kernels’ WGSL (naga)', () => {
	const dir = naga ? mkdtempSync(join(tmpdir(), 'fjader-dots-cull-')) : '';
	const definition = {
		x: { concept: 'position', channels: ['x'] },
		y: { concept: 'position', channels: ['y'] },
		placeholders: { x: '{{X_AXIS_LOGIC}}', y: '{{Y_AXIS_LOGIC}}' }
	};
	const pairs = [
		['linear', 'linear'],
		['log', 'symlog'],
		['time', 'linear'],
		['band', 'linear'],
		['linear', 'band']
	] as const;

	it.each(DOTS_CULL_KERNELS.map((k) => [k.name, k] as const))('%s', (_name, kernel) => {
		for (const [x, y] of pairs) {
			const { shaderCode } = scaleTemplateSystem.generateShader(
				{ x, y },
				kernel.code,
				definition as never,
				`dots-${kernel.name}`
			) as { shaderCode: string };
			const file = join(dir, `${kernel.name}-${x}-${y}.wgsl`);
			writeFileSync(
				file,
				shaderCode
					.replace(/^requires immediate_address_space;/m, '')
					.replace(
						'var<immediate> chartScales: ChartScales;',
						'@group(3) @binding(0) var<uniform> chartScales: ChartScales;'
					)
			);
			const run = spawnSync('naga', [file], { encoding: 'utf8' });
			expect(run.status, `${kernel.name} ${x}/${y}\n${run.stderr}`).toBe(0);
		}
	});
});
