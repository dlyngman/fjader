import { laneCode, laneId } from './lane-code';
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	TRANSITION_REFINE_MAX,
	TRANSITION_SLOT_MAX,
	TRANSITION_TOTAL_MAX,
	VERTEX_FLOATS,
	delinearize,
	evaluateCurveReference,
	extractReference,
	extractShader,
	linearize,
	NO_SLOT,
	mergeReference,
	mergeShader,
	packReference,
	packShader,
	transitionBudget,
	type ExtractSide,
	type ExtractVariant,
	type MergeVariant,
	type PathScale,
	type TransitionShape
} from './PathTransitionShader';
import { CURVE_CONFIGS } from './CurveShaderLib';
import type { FoldScaleKind } from './ScaleNormalize';
import type { CurveType } from '$lib/types';

/**
 * A path's transition starts with two kernels: EXTRACT turns each side's rows
 * into the polyline drawn, per slot; MERGE turns two polylines into samples
 * that travel. These tests are of the references, which are the kernels line
 * for line; the WGSL itself is validated by naga where it is installed, and
 * runs only in a browser.
 */

/** A linear scale over [min, max], drawn over `pxLen` pixels from `px0`. */
const linearScale = (min: number, max: number, px0 = 0, pxLen = 100): PathScale => ({
	kind: 'linear',
	p: [min, max, 1 / (max - min), 0],
	px0,
	pxLen
});
const logScale = (min: number, max: number, px0 = 0, pxLen = 100): PathScale => ({
	kind: 'log',
	p: [Math.log(min), Math.log(max), 1 / (Math.log(max) - Math.log(min)), 0],
	px0,
	pxLen
});

/** One series in one facet, a vertex budget to spare. */
const one = (stride = 16, segCap = 128): TransitionShape => ({
	slotSeries: [0],
	facets: 1,
	stride,
	segCap
});

/** Runs of one series: the rows in order. */
function runs(dim: number[], a: number[], over: Partial<ExtractSide> = {}): ExtractSide {
	return {
		count: dim.length,
		layout: { kind: 'runs' },
		dim,
		a,
		series: dim.map(() => 0),
		dimScale: linearScale(0, 100),
		valueScale: linearScale(0, 100),
		...over
	};
}

type Vertex = { dim: number; a: number; b: number; colour: number };

/** A slot's vertices, up to its NaN tail. */
function slot(vertices: Float32Array, stride: number, k = 0): Vertex[] {
	const out: Vertex[] = [];
	for (let n = 0; n < stride; n++) {
		const at = (k * stride + n) * VERTEX_FLOATS;
		if (Number.isNaN(vertices[at])) break;
		out.push({
			dim: vertices[at],
			a: vertices[at + 1],
			b: vertices[at + 2],
			colour: vertices[at + 3]
		});
	}
	return out;
}
const dims = (v: Vertex[]) => v.map((p) => p.dim);
const as = (v: Vertex[]) => v.map((p) => p.a);

const LINE = { curve: 'linear' as CurveType, swap: false, area: false };

describe('the budget', () => {
	it('is the curve as drawn when it fits', () => {
		expect(transitionBudget(100, 1, 'linear')).toEqual({ stride: 101, segCap: 1 });
		expect(transitionBudget(10, 1, 'step')).toEqual({ stride: 31, segCap: 3 });
		expect(transitionBudget(10, 1, 'monotone-x')).toEqual({ stride: 1281, segCap: 128 });
	});

	it('caps every segment when the curve as drawn does not fit, and never truncates', () => {
		const b = transitionBudget(200, 1, 'catmull-rom')!;
		expect(b.stride).toBe(TRANSITION_REFINE_MAX);
		expect(b.segCap).toBe(Math.floor((TRANSITION_REFINE_MAX - 1) / 199));
		// What a slot can emit fits its stride.
		expect(199 * b.segCap + 1).toBeLessThanOrEqual(b.stride);
	});

	it('shrinks with the number of slots: a facet grid stays small', () => {
		const b = transitionBudget(50, 300, 'monotone-x')!;
		expect(b.stride).toBe(Math.floor(TRANSITION_TOTAL_MAX / 300));
		expect(b.stride * 300).toBeLessThanOrEqual(TRANSITION_TOTAL_MAX);
		expect(49 * b.segCap + 1).toBeLessThanOrEqual(b.stride);
	});

	it('leaves room for the gaps of a curve that reads its neighbours', () => {
		// Such a curve breaks on both sides of a gap's neighbour: of [v, v, v, NaN]
		// repeated, every point is itself and a gap.
		const points = 20_000;
		expect(transitionBudget(points, 1, 'linear')).not.toBeNull();
		expect(transitionBudget(points, 1, 'monotone-x')).toBeNull();
		const fits = 1200;
		const b = transitionBudget(fits, 1, 'monotone-x')!;
		const dim = Array.from({ length: fits }, (_, k) => k);
		const a = dim.map((k) => (k % 4 === 3 ? NaN : 50));
		const out = extractReference(
			{ curve: 'monotone-x', swap: false, area: false },
			runs(dim, a, { dimScale: linearScale(0, fits, 0, fits) }),
			{ slotSeries: [0], facets: 1, stride: b.stride, segCap: b.segCap }
		);
		const v = slot(out, b.stride);
		// Nothing cut: the slot ends at its last point, inside its stride.
		expect(v.length).toBeLessThan(b.stride);
		expect(v.at(-1)).toMatchObject({ dim: fits - 2, a: 50 });
	});

	it('gives a slot what its rows need past the refinement limit: a decimated line travels', () => {
		// Four points a device-pixel bin: 3 000 bins of one series.
		const points = 4 * 3000;
		const linear = transitionBudget(points, 1, 'linear')!;
		expect(linear).toEqual({ stride: points + 1, segCap: 1 });
		// A curve that reads its neighbours: room for each point and a gap, no more.
		const curved = transitionBudget(points, 1, 'monotone-x')!;
		expect(curved.stride).toBe(points * 2 + 1);
		expect((points - 1) * curved.segCap + 1).toBeLessThanOrEqual(curved.stride);
		// With many series the total's share is the limit, as before.
		expect(transitionBudget(points, 30, 'linear')).toBeNull();
		expect(transitionBudget(points, 20, 'linear')).not.toBeNull();
	});

	it('refines no further than before: a curve on few points is not made longer', () => {
		const b = transitionBudget(1200, 1, 'monotone-x')!;
		expect(b.stride).toBe(TRANSITION_REFINE_MAX);
	});

	it('is null, a snap, for more points than a slot holds', () => {
		expect(transitionBudget(TRANSITION_SLOT_MAX, 1, 'linear')).toBeNull();
		expect(transitionBudget(TRANSITION_SLOT_MAX - 1, 1, 'linear')).not.toBeNull();
		expect(transitionBudget(1000, 300, 'linear')).toBeNull();
	});
});

describe('linearized coordinates', () => {
	it.each(['linear', 'log', 'symlog'] as FoldScaleKind[])('%s goes there and back', (kind) => {
		for (const v of [0.5, 3, 250]) {
			expect(delinearize(kind, linearize(kind, v, 2), 2)).toBeCloseTo(v, 9);
		}
	});

	it('ascend with the value on every kind, negative values on symlog too', () => {
		expect(linearize('log', 10, 0)).toBeGreaterThan(linearize('log', 1, 0));
		expect(linearize('symlog', -5, 1)).toBeLessThan(linearize('symlog', -1, 1));
		expect(linearize('symlog', -1, 1)).toBeLessThan(linearize('symlog', 3, 1));
	});
});

describe('the curves in JS', () => {
	const pts: [number, number][] = [
		[0, 5],
		[10, 20],
		[25, 8],
		[40, 30]
	];
	it.each(Object.keys(CURVE_CONFIGS) as CurveType[])('%s starts at p1 and ends at p2', (curve) => {
		const start = evaluateCurveReference(curve, pts[0], pts[1], pts[2], pts[3], 0);
		const end = evaluateCurveReference(curve, pts[0], pts[1], pts[2], pts[3], 1);
		expect(start[0]).toBeCloseTo(10, 9);
		expect(start[1]).toBeCloseTo(20, 9);
		expect(end[0]).toBeCloseTo(25, 9);
		expect(end[1]).toBeCloseTo(8, 9);
	});

	it('put a vertex along the dim by the dims alone, never the values', () => {
		// What lets an area's two edges share one walk.
		const other: [number, number][] = pts.map(([x], i) => [x, 100 - i * 37]);
		for (const curve of ['linear', 'step', 'catmull-rom', 'monotone-x', 'bump-x'] as CurveType[]) {
			for (const t of [0.2, 0.5, 0.9]) {
				const one = evaluateCurveReference(curve, pts[0], pts[1], pts[2], pts[3], t);
				const two = evaluateCurveReference(curve, other[0], other[1], other[2], other[3], t);
				expect(two[0]).toBeCloseTo(one[0], 9);
			}
		}
	});
});

describe('extract', () => {
	it('a linear path is its points, then a NaN tail', () => {
		const out = extractReference(LINE, runs([0, 10, 20], [5, 7, 3]), one());
		expect(slot(out, 16)).toEqual([
			{ dim: 0, a: 5, b: 0, colour: 0 },
			{ dim: 10, a: 7, b: 0, colour: 0 },
			{ dim: 20, a: 3, b: 0, colour: 0 }
		]);
		expect(Number.isNaN(out[3 * VERTEX_FLOATS])).toBe(true);
		expect(Number.isNaN(out[15 * VERTEX_FLOATS])).toBe(true);
	});

	it('reads a grid by bin and series: row (f·B + b)·S + s', () => {
		// Two facets, three bins, two series (ids 4 and 9), bin first.
		const dim: number[] = [];
		const a: number[] = [];
		const series: number[] = [];
		const facet: number[] = [];
		for (let f = 0; f < 2; f++) {
			for (let b = 0; b < 3; b++) {
				for (const s of [4, 9]) {
					dim.push(b * 10);
					a.push(f * 100 + b * 10 + s);
					series.push(s);
					facet.push(f);
				}
			}
		}
		const side = runs(dim, a, {
			layout: { kind: 'grid', bins: 3, series: 2 },
			series,
			facet,
			valueScale: linearScale(0, 200)
		});
		// Slots: the NULL series, then 4, then 9; two facets.
		const shape: TransitionShape = { slotSeries: [-1, 4, 9], facets: 2, stride: 8, segCap: 1 };
		const out = extractReference(LINE, side, shape);
		expect(slot(out, 8, 0)).toEqual([]);
		expect(as(slot(out, 8, 1))).toEqual([4, 14, 24]);
		expect(as(slot(out, 8, 2))).toEqual([9, 19, 29]);
		expect(as(slot(out, 8, 4))).toEqual([104, 114, 124]);
		expect(as(slot(out, 8, 5))).toEqual([109, 119, 129]);
	});

	it('a violin’s curves each by their lane: by their series ids they would all be the first band’s', () => {
		// Two bands of the same two series, two bins, bin first.
		const lanes = [laneCode(0, 0), laneCode(0, 1), laneCode(1, 0), laneCode(1, 1)];
		const rows = [0, 1].flatMap((b) => lanes.map((lane, s) => ({ b, lane, a: b * 10 + s })));
		const side = (series: number[]) =>
			runs(
				rows.map((r) => r.b * 10),
				rows.map((r) => r.a),
				{ layout: { kind: 'grid', bins: 2, series: 4 }, series }
			);
		const read = (series: number[], slotSeries: number[]) => {
			const out = extractReference(LINE, side(series), {
				slotSeries,
				facets: 1,
				stride: 4,
				segCap: 1
			});
			return slotSeries.map((_, k) => as(slot(out, 4, k)));
		};
		expect(
			read(
				rows.map((r) => Math.fround(r.lane)),
				lanes
			)
		).toEqual([
			[0, 10],
			[1, 11],
			[2, 12],
			[3, 13]
		]);
		expect(
			read(
				rows.map((r) => laneId.series(r.lane)),
				[0, 1]
			)
		).toEqual([
			[0, 10],
			[1, 11]
		]);
	});

	it('finds a run’s rows by looking, in whatever order series and facets come', () => {
		// Series 1 before series 0, the facets interleaved.
		const side = runs([0, 10, 0, 10, 0, 10], [1, 2, 3, 4, 5, 6], {
			series: [1, 1, 0, 0, 1, 1],
			facet: [1, 1, 0, 0, 0, 0]
		});
		const shape: TransitionShape = { slotSeries: [0, 1], facets: 2, stride: 4, segCap: 1 };
		const out = extractReference(LINE, side, shape);
		expect(as(slot(out, 4, 0))).toEqual([3, 4]);
		expect(as(slot(out, 4, 1))).toEqual([5, 6]);
		expect(as(slot(out, 4, 2))).toEqual([]);
		expect(as(slot(out, 4, 3))).toEqual([1, 2]);
	});

	it('reads a decimator’s output: a block a series, the rest of each block NaN', () => {
		// Two series in blocks of four rows; three and one points. The count is
		// the blocks': which rows are points is not known outside the GPU.
		const N = NaN;
		const side = runs([0, 10, 20, N, 5, N, N, N], [1, 2, 3, N, 9, N, N, N], {
			series: [0, 0, 0, N, 1, N, N, N],
			colour: [7, 8, 9, N, 4, N, N, N]
		});
		const shape: TransitionShape = { slotSeries: [-1, 0, 1], facets: 1, stride: 8, segCap: 1 };
		const out = extractReference({ ...LINE }, side, shape);
		// M4 drops the NULL series: slot 0 is empty on such a side.
		expect(slot(out, 8, 0)).toEqual([]);
		expect(slot(out, 8, 1)).toEqual([
			{ dim: 0, a: 1, b: 0, colour: 7 },
			{ dim: 10, a: 2, b: 0, colour: 8 },
			{ dim: 20, a: 3, b: 0, colour: 9 }
		]);
		// One point: a vertex and no gap after it from the padding.
		expect(slot(out, 8, 2)).toEqual([{ dim: 5, a: 9, b: 0, colour: 4 }]);
	});

	it('gives a padded row to no slot, a NaN series id asked for or not', () => {
		const N = NaN;
		const side = runs([0, 10, N, N], [1, 2, N, N], { series: [0, 0, N, N] });
		const shape: TransitionShape = { slotSeries: [N, 0], facets: 1, stride: 4, segCap: 1 };
		const out = extractReference(LINE, side, shape);
		expect(slot(out, 4, 0)).toEqual([]);
		expect(as(slot(out, 4, 1))).toEqual([1, 2]);
	});

	it('keeps both ends of a step’s vertical: two vertices at one dim', () => {
		const out = extractReference(
			{ ...LINE, curve: 'step-after' },
			runs([0, 10, 20], [5, 7, 3]),
			one(16, 2)
		);
		const v = slot(out, 16);
		expect(dims(v)).toEqual([0, 10, 10, 20, 20]);
		expect(as(v)).toEqual([5, 5, 7, 7, 3]);
	});

	it('subdivides a smooth curve by its chord in pixels, one vertex per 4 px', () => {
		// 100 px across the dim's domain: a chord of 40 px is ten steps.
		const side = runs([0, 40, 80], [50, 50, 50]);
		const v = slot(extractReference({ ...LINE, curve: 'monotone-x' }, side, one(64)), 64);
		expect(v).toHaveLength(21);
		expect(v[1].dim).toBeCloseTo(4, 5);
		// Zoomed out to a tenth: the same rows, a chord of 4 px, one step each.
		const far = { ...side, dimScale: linearScale(0, 1000) };
		expect(slot(extractReference({ ...LINE, curve: 'monotone-x' }, far, one(64)), 64)).toHaveLength(
			3
		);
	});

	it('caps a segment’s steps at the budget’s, drawing it coarser, not cut', () => {
		const side = runs([0, 40, 80], [50, 50, 50]);
		const v = slot(extractReference({ ...LINE, curve: 'monotone-x' }, side, one(64, 3)), 64);
		expect(dims(v).map((d) => Math.round(d * 100) / 100)).toEqual([
			0, 13.33, 26.67, 40, 53.33, 66.67, 80
		]);
	});

	it('follows the curve, not the chord, between its points', () => {
		// A monotone peak: between the points the curve is above the chords.
		const side = runs([0, 40, 80], [0, 80, 0], { valueScale: linearScale(0, 100) });
		const v = slot(extractReference({ ...LINE, curve: 'monotone-x' }, side, one(128)), 128);
		const near = v.find((p) => Math.abs(p.dim - 30) < 2.1)!;
		expect(near.a).toBeGreaterThan((near.dim / 40) * 80 + 1);
		// And never past the peak: monotone.
		for (const p of v) expect(p.a).toBeLessThanOrEqual(80 + 1e-4);
	});

	it('gives an area’s two edges the same vertices, stepped by the longer edge', () => {
		// The top is flat (a 40 px chord), the bottom climbs 60 px over it.
		const side = runs([0, 40], [10, 10], { b: [0, 60] });
		const v = slot(
			extractReference({ curve: 'monotone-x', swap: false, area: true }, side, one(64)),
			64
		);
		// hypot(40, 60) = 72.1 px: 19 steps, where the top alone would take 10.
		expect(v).toHaveLength(20);
		expect(v[0]).toMatchObject({ dim: 0, a: 10, b: 0 });
		expect(v.at(-1)).toMatchObject({ dim: 40, a: 10, b: 60 });
		for (const p of v) expect(p.a).toBeCloseTo(10, 4);
	});

	it('breaks at a NaN: the point before it, then a gap, and no gap before the first point', () => {
		const out = extractReference(LINE, runs([0, 10, 20, 30, 40], [NaN, 7, NaN, NaN, 3]), one());
		const v = slot(out, 16);
		expect(dims(v)).toEqual([10, 10, 40]);
		expect(as(v)).toEqual([7, NaN, 3]);
	});

	it('ends at its last point: no gap after it, as none before the first', () => {
		// A padded grid whose last bins are empty.
		expect(
			as(slot(extractReference(LINE, runs([0, 10, 20, 30], [5, 7, NaN, NaN]), one()), 16))
		).toEqual([5, 7]);
		// A point after a gap is still the last point.
		expect(as(slot(extractReference(LINE, runs([0, 10, 20], [5, NaN, 3]), one()), 16))).toEqual([
			5,
			NaN,
			3
		]);
		// All gaps: nothing.
		expect(slot(extractReference(LINE, runs([0, 10], [NaN, NaN]), one()), 16)).toEqual([]);
	});

	it('breaks a curve that reads its neighbours where a neighbour is a gap', () => {
		// The segment 10→20 is whole, but monotone reads 0 (a gap) for its tangent:
		// the path shader draws nothing there.
		const side = runs([0, 10, 20, 30, 40], [NaN, 5, 6, 7, 8]);
		const v = slot(extractReference({ ...LINE, curve: 'monotone-x' }, side, one(64, 1)), 64);
		expect(as(v)).toEqual([5, NaN, 6, 7, 8]);
		// A linear path reads no neighbour and draws it.
		expect(as(slot(extractReference(LINE, side, one(64, 1)), 64))).toEqual([5, 6, 7, 8]);
	});

	it('linearizes: a log axis’s values are their logarithms, and a straight line is straight on screen', () => {
		const side = runs([0, 10], [1, 100], { valueScale: logScale(1, 1000) });
		const v = slot(extractReference(LINE, side, one()), 16);
		expect(v[0].a).toBeCloseTo(0, 6);
		expect(v[1].a).toBeCloseTo(Math.log(100), 6);
	});

	it('never goes back along the dim, where a curve overshoots it', () => {
		// Catmull-rom over unevenly spaced dims swings back past its start.
		const side = runs([0, 1, 60, 61], [0, 50, 50, 0]);
		const v = slot(extractReference({ ...LINE, curve: 'catmull-rom' }, side, one(256)), 256);
		for (let k = 1; k < v.length; k++) expect(v[k].dim).toBeGreaterThanOrEqual(v[k - 1].dim);
	});

	it('ascends in data order under a reversed domain too', () => {
		// Chords of 38 px, clear of a multiple of 4: ten steps each way round.
		const reversed = runs([0, 38, 76], [50, 60, 50], { dimScale: linearScale(100, 0) });
		const v = slot(extractReference({ ...LINE, curve: 'monotone-x' }, reversed, one(64)), 64);
		expect(v).toHaveLength(21);
		expect(v[0].dim).toBe(0);
		expect(v.at(-1)!.dim).toBe(76);
		for (let k = 1; k < v.length; k++) expect(v[k].dim).toBeGreaterThan(v[k - 1].dim);
	});

	it('a path along y is the same walk with the curve’s arguments swapped', () => {
		// monotone-y over (value, dim) points is monotone-x over (dim, value).
		const side = runs([0, 40, 80], [0, 80, 0]);
		const along = extractReference({ ...LINE, curve: 'monotone-x' }, side, one(128));
		const across = extractReference(
			{ curve: 'monotone-y', swap: true, area: false },
			side,
			one(128)
		);
		expect(Array.from(across)).toEqual(Array.from(along));
	});

	it('carries each segment’s colour: its first row’s', () => {
		const side = runs([0, 10, 20], [1, 2, 3], { colour: [7, 8, 9] });
		const v = slot(extractReference({ ...LINE, curve: 'step-after' }, side, one(16, 2)), 16);
		expect(v.map((p) => p.colour)).toEqual([7, 7, 8, 8, 9]);
	});
});

/** A side's vertices for one slot, from (dim, a) pairs, padded to `stride`. */
function polyline(points: [number, number, number?, number?][], stride: number): Float32Array {
	const out = new Float32Array(stride * VERTEX_FLOATS).fill(NaN);
	points.forEach(([dim, a, b = 0, colour = 0], k) =>
		out.set([dim, a, b, colour], k * VERTEX_FLOATS)
	);
	return out;
}

const LINEAR: MergeVariant = { dimKind: 'linear', valueKind: 'linear', area: false };
const NO_C = { dimC: 0, valueC: 0 };

/** Merge one slot and list its samples up to the NaN tail. */
function merged(
	old: [number, number, number?, number?][],
	next: [number, number, number?, number?][],
	variant = LINEAR,
	stride = 8
) {
	const m = mergeReference(
		variant,
		polyline(old, stride),
		polyline(next, stride),
		{ stride, slots: 1 },
		NO_C
	);
	const out: { dim: number; from: number; to: number; colour: number }[] = [];
	for (let k = 0; k < stride * 2 && !Number.isNaN(m.dim[k]); k++) {
		out.push({ dim: m.dim[k], from: m.fromA[k], to: m.toA[k], colour: m.colour[k] });
	}
	return { samples: out, raw: m };
}

describe('merge', () => {
	it('pairs the vertices two sides share', () => {
		const { samples } = merged(
			[
				[0, 1],
				[10, 2]
			],
			[
				[0, 5],
				[10, 6]
			]
		);
		expect(samples.map(({ dim, from, to }) => [dim, from, to])).toEqual([
			[0, 1, 5],
			[10, 2, 6]
		]);
	});

	it('samples at every vertex of either side, each side read along its own segments', () => {
		// The old side has a vertex at 5 the new lacks; the new one at 2.
		const { samples } = merged(
			[
				[0, 0],
				[5, 10],
				[10, 0]
			],
			[
				[0, 4],
				[2, 6],
				[10, 14]
			]
		);
		expect(samples.map(({ dim, from, to }) => [dim, from, to])).toEqual([
			[0, 0, 4],
			[2, 4, 6],
			[5, 10, 9],
			[10, 0, 14]
		]);
	});

	it('is the old polyline at the start and the new one at the end', () => {
		const old: [number, number][] = [
			[0, 3],
			[4, 9],
			[10, 1]
		];
		const next: [number, number][] = [
			[0, 2],
			[7, 8],
			[10, 5]
		];
		const { samples } = merged(old, next);
		const at = (points: [number, number][], x: number) => {
			const k = points.findIndex(([d]) => d >= x);
			if (points[k][0] === x) return points[k][1];
			const [x0, y0] = points[k - 1];
			const [x1, y1] = points[k];
			return y0 + ((y1 - y0) * (x - x0)) / (x1 - x0);
		};
		for (const s of samples) {
			expect(s.from).toBeCloseTo(at(old, s.dim), 5);
			expect(s.to).toBeCloseTo(at(next, s.dim), 5);
		}
	});

	it('grows a stretch only the new side has out of the old side’s end', () => {
		// Coarser bins, or a window moved right: the new side reaches 20, the
		// old ended at 10. Its own value there would stand apart from the sample
		// at 10, which travels: a jump between them that closes as they go.
		const { samples } = merged(
			[
				[0, 1],
				[10, 2]
			],
			[
				[0, 1],
				[10, 2],
				[20, 7]
			]
		);
		expect(samples.at(-1)).toMatchObject({ dim: 20, from: 2, to: 7 });
		// One piece at the first frame: the old path, and a level run from its end.
		expect(samples.map((s) => s.from)).toEqual([1, 2, 2]);
	});

	it('folds a stretch only one side has onto the other side’s end, along the dim too', () => {
		// Coarser bins: the new path reaches 20 where the old ended at 10. Its
		// last sample starts ON the old end (the same dim, the same value) and
		// opens out of it: no level run from 10 to 20 at the first frame.
		const entering = mergeReference(
			LINEAR,
			polyline(
				[
					[0, 1],
					[10, 2]
				],
				8
			),
			polyline(
				[
					[0, 1],
					[10, 2],
					[20, 7]
				],
				8
			),
			{ stride: 8, slots: 1 },
			NO_C
		);
		expect(Array.from(entering.fromDim.slice(0, 3))).toEqual([0, 10, 10]);
		expect(Array.from(entering.toDim.slice(0, 3))).toEqual([0, 10, 20]);
		expect([entering.fromA[2], entering.toA[2]]).toEqual([2, 7]);

		// Finer bins: the old path's first sample has nowhere in the new one. It
		// closes ONTO the new end, and is gone into it by the landing: no block
		// standing at the edge until then.
		const leaving = mergeReference(
			LINEAR,
			polyline(
				[
					[0, 4],
					[10, 6],
					[20, 8]
				],
				8
			),
			polyline(
				[
					[10, 5],
					[20, 9]
				],
				8
			),
			{ stride: 8, slots: 1 },
			NO_C
		);
		expect(Array.from(leaving.fromDim.slice(0, 3))).toEqual([0, 10, 20]);
		expect(Array.from(leaving.toDim.slice(0, 3))).toEqual([10, 10, 20]);
		expect([leaving.fromA[0], leaving.toA[0]]).toEqual([4, 5]);
	});

	it('leaves a sample both sides have where it is along the dim', () => {
		const m = mergeReference(
			LINEAR,
			polyline(
				[
					[0, 0],
					[5, 10],
					[10, 0]
				],
				8
			),
			polyline(
				[
					[0, 4],
					[2, 6],
					[10, 14]
				],
				8
			),
			{ stride: 8, slots: 1 },
			NO_C
		);
		const n = Array.from(m.dim).findIndex(Number.isNaN);
		expect(Array.from(m.fromDim.slice(0, n))).toEqual(Array.from(m.dim.slice(0, n)));
		expect(Array.from(m.toDim.slice(0, n))).toEqual(Array.from(m.dim.slice(0, n)));
		// And never backwards, at either end of the travel.
		for (let k = 1; k < n; k++) {
			expect(m.fromDim[k]).toBeGreaterThanOrEqual(m.fromDim[k - 1]);
			expect(m.toDim[k]).toBeGreaterThanOrEqual(m.toDim[k - 1]);
		}
	});

	it('shrinks a stretch only the old side has into the new side’s end, in the old side’s colour', () => {
		const { samples } = merged(
			[
				[0, 1, 0, 3],
				[10, 2, 0, 3]
			],
			[[10, 5, 0, 8]]
		);
		expect(samples[0]).toEqual({ dim: 0, from: 1, to: 5, colour: 3 });
		expect(samples[1]).toEqual({ dim: 10, from: 2, to: 5, colour: 8 });
	});

	it('starts a series the old side lacks where it is ON SCREEN when the value axis changed between the sides', () => {
		// A rebin to coarser bins: counts double, and the axis refits from
		// [0, 100] to [0, 200]. A series the old side did not have.
		const oldValue: [number, number] = [0, 1 / 100];
		const newValue: [number, number] = [0, 1 / 200];
		const m = mergeReference(
			LINEAR,
			polyline([], 8),
			polyline(
				[
					[0, 80],
					[10, 120]
				],
				8
			),
			{ stride: 8, slots: 1 },
			{ ...NO_C, oldValue, newValue }
		);
		// Its end is 120, of 200. Its start is the number the OLD axis draws at
		// that same height: 60, of 100.
		expect([m.dim[1], m.fromA[1], m.toA[1]]).toEqual([10, 60, 120]);
		// Read as the resolve reads them, the two are one place: nothing moves.
		const position = (v: number, [p1, p3]: [number, number]) => (v - p1) * p3;
		expect(position(m.fromA[1], oldValue)).toBeCloseTo(position(m.toA[1], newValue), 9);
		// The same number in both would have been drawn at 120 of 100 at first.
		expect(position(120, oldValue)).not.toBeCloseTo(position(120, newValue), 2);
	});

	it('keeps a series the new side lacks where it is on screen, likewise', () => {
		const m = mergeReference(
			LINEAR,
			polyline(
				[
					[0, 40],
					[10, 50]
				],
				8
			),
			polyline([], 8),
			{ stride: 8, slots: 1 },
			{ ...NO_C, oldValue: [0, 1 / 100], newValue: [0, 1 / 200] }
		);
		// 50 of 100 under the old axis is 100 of 200 under the new.
		expect([m.dim[1], m.fromA[1], m.toA[1]]).toEqual([10, 50, 100]);
	});

	it('takes the two sides to be under one domain when it is told of none', () => {
		const { samples } = merged(
			[],
			[
				[0, 1],
				[10, 7]
			]
		);
		expect(samples.at(-1)).toMatchObject({ from: 7, to: 7 });
	});

	it('starts a slot the old side lacks in place, and keeps one the new side lacks', () => {
		const appearing = merged(
			[],
			[
				[0, 4],
				[10, 6]
			]
		).samples;
		expect(appearing.map(({ from, to }) => [from, to])).toEqual([
			[4, 4],
			[6, 6]
		]);
		const going = merged(
			[
				[0, 4],
				[10, 6]
			],
			[]
		).samples;
		expect(going.map(({ from, to }) => [from, to])).toEqual([
			[4, 4],
			[6, 6]
		]);
	});

	it('closes a gap at the value it will have, and opens one at once', () => {
		// Old: a break between 0 and 10. New: whole.
		const closing = merged(
			[
				[0, 1],
				[0, NaN],
				[10, 3]
			],
			[
				[0, 1],
				[5, 2],
				[10, 3]
			]
		).samples;
		expect(closing.find((s) => s.dim === 5)).toMatchObject({ from: 2, to: 2 });
		// The other way round: the sample in the new gap has nowhere to go.
		const opening = merged(
			[
				[0, 1],
				[5, 2],
				[10, 3]
			],
			[
				[0, 1],
				[0, NaN],
				[10, 3]
			]
		).samples;
		const inGap = opening.find((s) => s.dim === 5)!;
		expect(inGap.from).toBe(2);
		expect(inGap.to).toBeNaN();
	});

	it('pairs two vertices at one dim left before right: a vertical grows from a point', () => {
		// The new side has a step's vertical at 10; the old passes through.
		const { samples } = merged(
			[
				[0, 0],
				[10, 4],
				[20, 8]
			],
			[
				[0, 0],
				[10, 0],
				[10, 8],
				[20, 8]
			]
		);
		expect(samples.map(({ dim, from, to }) => [dim, from, to])).toEqual([
			[0, 0, 0],
			[10, 4, 0],
			[10, 4, 8],
			[20, 8, 8]
		]);
	});

	it('writes data units again: a log value is its exponential', () => {
		const variant = { dimKind: 'linear' as const, valueKind: 'log' as const, area: false };
		const { samples } = merged([[0, Math.log(10)]], [[0, Math.log(1000)]], variant);
		expect(samples[0].from).toBeCloseTo(10, 4);
		expect(samples[0].to).toBeCloseTo(1000, 2);
	});

	it('carries an area’s bottom edge through the same samples', () => {
		const { raw } = merged(
			[
				[0, 10, 1],
				[10, 20, 3]
			],
			[
				[0, 12, 0],
				[5, 14, 0],
				[10, 16, 0]
			],
			{ ...LINEAR, area: true }
		);
		expect(Array.from(raw.fromB!.slice(0, 3))).toEqual([1, 2, 3]);
		expect(Array.from(raw.toB!.slice(0, 3))).toEqual([0, 0, 0]);
	});

	it('ends each slot with NaN, and keeps slots apart', () => {
		const stride = 4;
		const two = (first: [number, number][], second: [number, number][]) => {
			const out = new Float32Array(2 * stride * VERTEX_FLOATS);
			out.set(polyline(first, stride), 0);
			out.set(polyline(second, stride), stride * VERTEX_FLOATS);
			return out;
		};
		const m = mergeReference(
			LINEAR,
			two([[0, 1]], [[0, 5]]),
			two([[0, 2]], []),
			{ stride, slots: 2 },
			NO_C
		);
		expect(m.toA[0]).toBe(2);
		expect(m.dim[1]).toBeNaN();
		// Slot 1 starts at 2 · stride: the old side's vertex, staying.
		expect([m.dim[8], m.fromA[8], m.toA[8]]).toEqual([0, 5, 5]);
		expect(m.dim[9]).toBeNaN();
	});
});

describe('merge, a stack’s seam', () => {
	const STACK: MergeVariant = { dimKind: 'linear', valueKind: 'linear', area: true, seam: true };
	type Band = [number, number, number][] | null;
	/** The bands of a stack as slots: each (dim, top, bottom), or null for one the side has not. */
	function bands(slots: Band[], stride: number): Float32Array {
		const out = new Float32Array(slots.length * stride * VERTEX_FLOATS).fill(NaN);
		slots.forEach((band, s) => out.set(polyline(band ?? [], stride), s * stride * VERTEX_FLOATS));
		return out;
	}
	/** Merge a stack and list slot `k`'s samples: where each edge starts and lands, and along the dim. */
	function stack(
		old: Band[],
		next: Band[],
		k: number,
		over: { variant?: MergeVariant; seriesSlots?: number; scales?: object } = {}
	) {
		const stride = 8;
		const m = mergeReference(
			over.variant ?? STACK,
			bands(old, stride),
			bands(next, stride),
			{ stride, slots: old.length, seriesSlots: over.seriesSlots },
			{ ...NO_C, ...over.scales }
		);
		const out: {
			dim: number;
			from: [number, number];
			to: [number, number];
			x: [number, number];
		}[] = [];
		for (let w = k * stride * 2; w < (k + 1) * stride * 2 && !Number.isNaN(m.dim[w]); w++) {
			out.push({
				dim: m.dim[w],
				from: [m.fromA[w], m.fromB![w]],
				to: [m.toA[w], m.toB![w]],
				x: [m.fromDim[w], m.toDim[w]]
			});
		}
		return out;
	}
	// Two bands at rest, [0, 4] and [4, 9] at dim 0, [0, 6] and [6, 8] at dim 10.
	const lower: Band = [
		[0, 4, 0],
		[10, 6, 0]
	];
	const upper: Band = [
		[0, 9, 4],
		[10, 8, 6]
	];

	it('opens a band that enters between two from the top of the one below, both edges', () => {
		const entering: Band = [
			[0, 7, 5],
			[10, 9, 7]
		];
		const s = stack([lower, null, upper], [lower, entering, upper], 1);
		expect(s.map((p) => p.from)).toEqual([
			[4, 4],
			[6, 6]
		]);
		expect(s.map((p) => p.to)).toEqual([
			[7, 5],
			[9, 7]
		]);
		// The top of what is below is the bottom of what is above: the stack is whole without it.
		expect(s.map((p) => p.from[0])).toEqual(upper!.map((v) => v[2]));
	});

	it('closes a band that leaves onto the new side’s seam', () => {
		const leaving: Band = [
			[0, 7, 5],
			[10, 9, 7]
		];
		const s = stack([lower, leaving, upper], [lower, null, upper], 1);
		expect(s.map((p) => p.from)).toEqual([
			[7, 5],
			[9, 7]
		]);
		expect(s.map((p) => p.to)).toEqual([
			[4, 4],
			[6, 6]
		]);
	});

	it('takes the bottom of the band above when none is below: a centred stack’s base is not zero', () => {
		// The stack before, centred: one band, [-3, 3] and [-2, 2].
		const only: Band = [
			[0, 3, -3],
			[10, 2, -2]
		];
		const entering: Band = [
			[0, -1, -5],
			[10, 0, -4]
		];
		const s = stack([null, only], [entering, only], 0);
		expect(s.map((p) => p.from)).toEqual([
			[-3, -3],
			[-2, -2]
		]);
	});

	it('puts several absent bands in a row on the same seam', () => {
		const a: Band = [[0, 6, 4]];
		const b: Band = [[0, 8, 6]];
		const old = [lower, null, null, upper];
		const next = [lower, a, b, upper];
		expect(stack(old, next, 1)[0].from).toEqual([4, 4]);
		expect(stack(old, next, 2)[0].from).toEqual([4, 4]);
	});

	it('keeps a band in place when its side has no band at all', () => {
		const first: Band = [
			[0, 3, 0],
			[10, 5, 0]
		];
		const s = stack([null, null], [null, first], 1);
		expect(s.map((p) => p.from)).toEqual(s.map((p) => p.to));
	});

	it('looks for the seam in the band’s own facet only', () => {
		// Two series slots a facet. Facet 1's lower band enters; facet 0's upper
		// band is the slot before it and is not its neighbour.
		const entering: Band = [[0, 2, 0]];
		const above: Band = [[0, 30, 20]];
		const s = stack([lower, upper, null, above], [lower, upper, entering, above], 2, {
			seriesSlots: 2
		});
		expect(s[0].from).toEqual([20, 20]);
		// And with nothing else in its facet: in place.
		const alone = stack([lower, upper, null, null], [lower, upper, entering, null], 2, {
			seriesSlots: 2
		});
		expect(alone[0].from).toEqual([2, 0]);
	});

	it('reads the neighbour between its vertices where the dims differ (runs)', () => {
		const entering: Band = [
			[5, 9, 7],
			[10, 9, 7]
		];
		const s = stack([lower, null], [lower, entering], 1);
		// The lower band's top at 5, between 4 and 6.
		expect(s.map((p) => p.from)).toEqual([
			[5, 5],
			[6, 6]
		]);
	});

	it('folds a stretch past the neighbour’s extent onto the neighbour’s end, its dim too', () => {
		// The new side reaches 20; the old side's neighbour ends at 10.
		const entering: Band = [
			[0, 7, 5],
			[10, 9, 7],
			[20, 9, 7]
		];
		const s = stack([lower, null], [lower, entering], 1);
		expect(s.map((p) => p.from)).toEqual([
			[4, 4],
			[6, 6],
			[6, 6]
		]);
		// Where it starts along the dim is where the neighbour's own stretch starts.
		expect(s.map((p) => p.x)).toEqual([
			[0, 0],
			[10, 10],
			[10, 20]
		]);
	});

	it('treats a gap of the neighbour’s as any gap: the band is in place there', () => {
		// The band below has no value at 10 (a share of an empty total).
		const gappy: Band = [
			[0, 4, 0],
			[10, NaN, NaN],
			[20, 6, 0]
		];
		const entering: Band = [
			[0, 7, 5],
			[10, 9, 7],
			[20, 9, 7]
		];
		const s = stack([gappy, null], [gappy, entering], 1);
		expect(s.map((p) => p.from)).toEqual([
			[4, 4],
			[9, 7],
			[6, 6]
		]);
	});

	it('pairs a step’s two vertices at one dim with the neighbour’s two, left with left', () => {
		const stepped: Band = [
			[0, 4, 0],
			[10, 4, 0],
			[10, 6, 0],
			[20, 6, 0]
		];
		const entering: Band = [
			[0, 5, 4],
			[10, 5, 4],
			[10, 8, 6],
			[20, 8, 6]
		];
		const s = stack([stepped, null], [stepped, entering], 1);
		expect(s.map((p) => p.from[0])).toEqual([4, 4, 6, 6]);
	});

	it('is in the missing side’s own units: nothing is carried across a change of the value axis', () => {
		const entering: Band = [[0, 70, 50]];
		const s = stack([lower, null], [lower, entering], 1, {
			scales: { oldValue: [0, 1 / 10], newValue: [0, 1 / 100] }
		});
		expect(s[0].from).toEqual([4, 4]);
	});

	it('is off unless asked for, and for a line: an absent slot keeps its place', () => {
		const entering: Band = [[0, 7, 5]];
		const off = stack([lower, null], [lower, entering], 1, {
			variant: { dimKind: 'linear', valueKind: 'linear', area: true }
		});
		expect(off[0].from).toEqual([7, 5]);
	});
});

describe('extract, then merge', () => {
	it('a stretch leaving past a side that ends in empty bins is one piece with it to the landing', () => {
		// The old path reaches 20; the new one's last bin is empty.
		const shape = one(16, 1);
		const old = extractReference(LINE, runs([0, 10, 20], [1, 2, 3]), shape);
		const next = extractReference(LINE, runs([0, 10, 20], [4, 5, NaN]), shape);
		const m = mergeReference(LINEAR, old, next, { stride: 16, slots: 1 }, NO_C);
		const n = Array.from(m.dim).findIndex(Number.isNaN);
		expect(Array.from(m.dim.slice(0, n))).toEqual([0, 10, 20]);
		// No sample breaks the segment from 10 to 20 (a gap left at the new
		// side's end would open there): its far end shrinks into the new end.
		expect(Array.from(m.toA.slice(0, n))).toEqual([4, 5, 5]);
		expect(Array.from(m.fromA.slice(0, n))).toEqual([1, 2, 3]);
	});

	it('a rebin: a coarse path and the fine one it becomes, sampled at both sides’ bins', () => {
		const shape = one(16, 1);
		const coarse = extractReference(LINE, runs([10, 30], [8, 4]), shape);
		const fine = extractReference(LINE, runs([5, 15, 25, 35], [6, 9, 5, 2]), shape);
		const m = mergeReference(LINEAR, coarse, fine, { stride: 16, slots: 1 }, NO_C);
		const n = Array.from(m.dim).findIndex(Number.isNaN);
		expect(Array.from(m.dim.slice(0, n))).toEqual([5, 10, 15, 25, 30, 35]);
		// The fine path's ends, past the coarse one's extent, grow out of its end.
		expect([m.fromA[0], m.toA[0]]).toEqual([8, 6]);
		// Inside it, each fine bin starts on the coarse path.
		expect(m.fromA[2]).toBeCloseTo(7, 5);
		expect(m.toA[2]).toBe(9);
	});
});

/** One slot's samples, padded to `stride` with a NaN dim. */
function samples(points: [number, number, number?, number?][], stride: number) {
	const dim = new Float32Array(stride).fill(NaN);
	const a = new Float32Array(stride).fill(NaN);
	const b = new Float32Array(stride).fill(NaN);
	const colour = new Float32Array(stride);
	points.forEach(([d, va, vb = 0, c = 0], k) => {
		dim[k] = d;
		a[k] = va;
		b[k] = vb;
		colour[k] = c;
	});
	return { dim, a, b, colour };
}

describe('pack', () => {
	const packed = (
		points: [number, number, number?, number?][],
		outStride: number,
		inStride = points.length + 2
	) =>
		slot(
			packReference(LINEAR, samples(points, inStride), { slotMap: [0], inStride, outStride }, NO_C),
			outStride
		);

	it('is the samples as vertices when they fit: nothing lost', () => {
		const v = packed(
			[
				[0, 1, 0, 7],
				[5, 2, 0, 7],
				[10, 3, 0, 8]
			],
			8
		);
		expect(v).toEqual([
			{ dim: 0, a: 1, b: 0, colour: 7 },
			{ dim: 5, a: 2, b: 0, colour: 7 },
			{ dim: 10, a: 3, b: 0, colour: 8 }
		]);
	});

	it('linearizes: the samples are in data units, the vertices are not', () => {
		const out = packReference(
			{ dimKind: 'linear', valueKind: 'log', area: true },
			samples([[0, 100, 10]], 4),
			{ slotMap: [0], inStride: 4, outStride: 4 },
			NO_C
		);
		const [v] = slot(out, 4);
		expect(v.a).toBeCloseTo(Math.log(100), 5);
		expect(v.b).toBeCloseTo(Math.log(10), 5);
	});

	it('keeps merge’s rule for gaps: none first, none last, never two in a row', () => {
		// The resolve wrote NaN wherever a gap opened: at either end, and twice running.
		const v = packed(
			[
				[0, NaN],
				[1, 5],
				[2, NaN],
				[3, NaN],
				[4, 6],
				[5, NaN]
			],
			16
		);
		expect(dims(v)).toEqual([1, 2, 4]);
		expect(as(v)).toEqual([5, NaN, 6]);
		// All gaps: nothing.
		expect(
			packed(
				[
					[0, NaN],
					[1, NaN]
				],
				8
			)
		).toEqual([]);
	});

	it('keeps every k-th sample when they do not fit, and always the ends', () => {
		const many = Array.from({ length: 100 }, (_, k): [number, number] => [k, k * 2]);
		const v = packed(many, 20);
		// 100 into 20: every tenth, and the last.
		expect(dims(v)).toEqual([0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 99]);
		expect(v.length).toBeLessThanOrEqual(20);
	});

	it('keeps the samples beside a gap when it decimates', () => {
		const many = Array.from({ length: 100 }, (_, k): [number, number] => [k, k === 43 ? NaN : 1]);
		const v = packed(many, 20);
		expect(dims(v)).toEqual([0, 10, 20, 30, 40, 42, 43, 44, 50, 60, 70, 80, 90, 99]);
		expect(as(v)[6]).toBeNaN();
	});

	it('never writes past its stride, however many gaps there are', () => {
		// Every other sample a gap: all of the rest are beside one.
		const many = Array.from({ length: 100 }, (_, k): [number, number] => [k, k % 2 ? NaN : 1]);
		const out = packReference(
			LINEAR,
			samples(many, 100),
			{ slotMap: [0, 0], inStride: 100, outStride: 12 },
			NO_C
		);
		expect(slot(out, 12, 0).length).toBeLessThanOrEqual(12);
		// The slot after it starts where it should.
		expect(slot(out, 12, 1)[0]).toMatchObject({ dim: 0, a: 1 });
		// And a slot cut short still does not end in a gap.
		expect(as(slot(out, 12, 0)).at(-1)).not.toBeNaN();
	});

	it('routes each new slot from its old one, and leaves a series this side never had empty', () => {
		const stride = 4;
		const two = {
			dim: Float32Array.from([0, 1, NaN, NaN, 0, 1, NaN, NaN]),
			a: Float32Array.from([10, 11, NaN, NaN, 20, 21, NaN, NaN]),
			b: new Float32Array(8),
			colour: new Float32Array(8)
		};
		// New slots: the old slot 1, a new series, the old slot 0.
		const out = packReference(
			LINEAR,
			two,
			{ slotMap: [1, NO_SLOT, 0], inStride: stride, outStride: stride },
			NO_C
		);
		expect(as(slot(out, stride, 0))).toEqual([20, 21]);
		expect(slot(out, stride, 1)).toEqual([]);
		expect(as(slot(out, stride, 2))).toEqual([10, 11]);
	});

	it('gives merge an old side: a transition restarted from where it is', () => {
		// Half way between two paths, as the resolve would have left it.
		const first = mergeReference(
			LINEAR,
			polyline(
				[
					[0, 0],
					[10, 10]
				],
				4
			),
			polyline(
				[
					[0, 4],
					[5, 9],
					[10, 14]
				],
				4
			),
			{ stride: 4, slots: 1 },
			NO_C
		);
		const half = first.fromA.map((f, k) => (f + first.toA[k]) / 2);
		const old = packReference(
			LINEAR,
			{ dim: first.dim, a: half, colour: first.colour },
			{ slotMap: [0], inStride: 8, outStride: 8 },
			NO_C
		);
		const next = mergeReference(
			LINEAR,
			old,
			polyline(
				[
					[0, 20],
					[10, 20]
				],
				8
			),
			{
				stride: 8,
				slots: 1
			},
			NO_C
		);
		const n = Array.from(next.dim).findIndex(Number.isNaN);
		expect(Array.from(next.dim.slice(0, n))).toEqual([0, 5, 10]);
		// It starts from the shape on screen, the vertex at 5 included.
		expect(Array.from(next.fromA.slice(0, n))).toEqual([2, 7, 12]);
		expect(Array.from(next.toA.slice(0, n))).toEqual([20, 20, 20]);
	});
});

// ----- The WGSL, where naga is installed -----

const naga = spawnSync('naga', ['--version']).status === 0;

describe.skipIf(!naga)('the kernels’ WGSL (naga)', () => {
	const dir = naga ? mkdtempSync(join(tmpdir(), 'fjader-path-transition-')) : '';
	const validate = (name: string, wgsl: string) => {
		const file = join(dir, `${name}.wgsl`);
		writeFileSync(file, wgsl);
		const run = spawnSync('naga', [file], { encoding: 'utf8' });
		expect(run.status, `${name}\n${run.stderr}`).toBe(0);
	};

	const curves = Object.keys(CURVE_CONFIGS) as CurveType[];
	const kinds: FoldScaleKind[] = ['linear', 'log', 'symlog'];

	it.each(curves)('extract, %s: every layout, with and without each optional column', (curve) => {
		for (const layout of ['runs', 'grid'] as const) {
			for (const area of [false, true]) {
				for (const full of [false, true]) {
					const variant: ExtractVariant = {
						curve,
						swap: curve.endsWith('-y'),
						dimKind: 'linear',
						valueKind: 'linear',
						layout,
						area,
						colour: full,
						faceted: full
					};
					validate(`extract-${curve}-${layout}-${area}-${full}`, extractShader(variant));
				}
			}
		}
	});

	it('extract, every scale kind on either axis', () => {
		for (const dimKind of kinds) {
			for (const valueKind of kinds) {
				validate(
					`extract-${dimKind}-${valueKind}`,
					extractShader({
						curve: 'monotone-x',
						swap: false,
						dimKind,
						valueKind,
						layout: 'grid',
						area: true,
						colour: true,
						faceted: true
					})
				);
			}
		}
	});

	it('pack, a line and an area, every scale kind', () => {
		for (const dimKind of kinds) {
			for (const valueKind of kinds) {
				for (const area of [false, true]) {
					validate(
						`pack-${dimKind}-${valueKind}-${area}`,
						packShader({ dimKind, valueKind, area })
					);
				}
			}
		}
	});

	it('merge, a line and an area, every scale kind', () => {
		for (const dimKind of kinds) {
			for (const valueKind of kinds) {
				for (const area of [false, true]) {
					for (const part of ['dims', 'values'] as const) {
						validate(
							`merge-${dimKind}-${valueKind}-${area}-${part}`,
							mergeShader({ dimKind, valueKind, area }, part)
						);
						if (!area) continue;
						validate(
							`merge-${dimKind}-${valueKind}-seam-${part}`,
							mergeShader({ dimKind, valueKind, area, seam: true }, part)
						);
					}
				}
			}
		}
	});

	it('writes NaN as bits, never as a constant float', () => {
		// naga takes `bitcast<f32>(NAN_BITS)`; Chrome's compiler refuses it ("nan
		// cannot be represented as f32") and the whole module with it. Outputs
		// are u32 views, as M4's are.
		const all = [
			extractShader({
				curve: 'monotone-x',
				swap: false,
				dimKind: 'linear',
				valueKind: 'linear',
				layout: 'runs',
				area: true,
				colour: true,
				faceted: true
			}),
			mergeShader({ dimKind: 'linear', valueKind: 'linear', area: true }, 'dims'),
			mergeShader({ dimKind: 'linear', valueKind: 'linear', area: true }, 'values'),
			packShader({ dimKind: 'linear', valueKind: 'linear', area: true })
		];
		for (const wgsl of all) {
			const code = wgsl.replace(/\/\/.*$/gm, '');
			expect(code).not.toMatch(/bitcast<f32>\(NAN_BITS\)/);
			expect(code).not.toMatch(/read_write>\s+\w+:\s+array<(vec4<)?f32/);
		}
	});

	it('stays within eight storage buffers a stage, the default limit', () => {
		const storage = (wgsl: string) => (wgsl.match(/var<storage/g) ?? []).length;
		const fullest = extractShader({
			curve: 'monotone-x',
			swap: false,
			dimKind: 'symlog',
			valueKind: 'symlog',
			layout: 'runs',
			area: true,
			colour: true,
			faceted: true
		});
		expect(storage(fullest)).toBe(8);
		// Merge in two dispatches: one would bind nine for an area.
		const area = { dimKind: 'linear' as const, valueKind: 'linear' as const, area: true };
		expect(storage(mergeShader(area, 'dims'))).toBe(5);
		expect(storage(mergeShader(area, 'values'))).toBe(6);
		// A seam reads the neighbour's vertices from the two buffers already bound.
		expect(storage(mergeShader({ ...area, seam: true }, 'dims'))).toBe(5);
		expect(storage(mergeShader({ ...area, seam: true }, 'values'))).toBe(6);
		// A grid's facet is in its row arithmetic: the column is not bound at all.
		const grid = extractShader({
			curve: 'monotone-x',
			swap: false,
			dimKind: 'linear',
			valueKind: 'linear',
			layout: 'grid',
			area: true,
			colour: true,
			faceted: true
		});
		expect(grid).not.toContain('facetValues');
		expect(storage(grid)).toBe(7);
	});
});
