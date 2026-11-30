<script lang="ts">
	import {
		NO_SLOT,
		PACK_BINDINGS,
		VERTEX_FLOATS,
		extractReference,
		mergeReference,
		packReference,
		transitionBudget,
		type ExtractSide,
		type ExtractVariant,
		type MergeVariant,
		type PathScale,
		type TransitionShape
	} from '$lib/gpu/PathTransitionShader';
	import {
		extractPipelineFor,
		mergePipelineFor,
		packExtractParams,
		packMergeParams,
		packPackParams,
		packPipelineFor
	} from '$lib/gpu/PathTransitionPipelines';
	import { EXTRACT_BINDINGS, MERGE_BINDINGS } from '$lib/gpu/PathTransitionShader';
	import { PathTransition, planStride, type PathSide } from '$lib/gpu/PathTransition';
	import type { MorphHost, MorphWork } from '$lib/gpu/MorphedChannels';
	import { TransitionClock } from '$lib/animation/TransitionClock';
	import { scaledResolveReference } from '$lib/gpu/ResolveShader';
	import type { CurveType } from '$lib/types';

	/**
	 * Do the transition kernels compute on this GPU what their references
	 * compute in JS?
	 *
	 * Extract and merge (PathTransitionShader) are tested through their
	 * references, which are the kernels line for line; the WGSL itself only
	 * runs on a device. This page runs it: for each case, both sides are
	 * extracted and merged on the GPU, every output buffer is read back, and
	 * each float is compared with the reference's. The merged samples are then
	 * packed back into an old side (pack), twice: into room enough, where
	 * nothing may be lost, and into a quarter of it with the slots reversed,
	 * where pack decimates and routes.
	 *
	 * The last row is the transition OBJECT (PathTransition), driven as the
	 * coordinator will drive it: armed with an old side, started with a new
	 * one, resolved at the start and at the end of its clock, then restarted
	 * mid-flight from its own samples.
	 *
	 * Standalone: no coordinator, no marks, a device of its own. A float
	 * differs when one is NaN and the other is not, or when they are further
	 * apart than f32 arithmetic explains (TOLERANCE, relative).
	 */

	const TOLERANCE = 2e-3;

	const linear = (min: number, max: number, px0: number, pxLen: number): PathScale => ({
		kind: 'linear',
		p: [min, max, 1 / (max - min), 0],
		px0,
		pxLen
	});
	const log = (min: number, max: number, px0: number, pxLen: number): PathScale => ({
		kind: 'log',
		p: [Math.log(min), Math.log(max), 1 / (Math.log(max) - Math.log(min)), 0],
		px0,
		pxLen
	});
	const symlog = (min: number, max: number, c: number, px0: number, pxLen: number): PathScale => {
		const t = (v: number) => Math.sign(v) * Math.log(1 + Math.abs(v) / c);
		return { kind: 'symlog', p: [t(min), t(max), 1 / (t(max) - t(min)), c], px0, pxLen };
	};

	/** A wavy value, off round numbers so no chord sits on a multiple of 4 px. */
	const wave = (k: number, phase: number, scale: number) =>
		scale * (0.55 + 0.4 * Math.sin(k * 0.83 + phase)) + 0.137;

	/** A padded grid: row (f·B + b)·S + s, the series ids given. */
	function grid(
		facets: number,
		bins: number,
		seriesIds: number[],
		binAt: (b: number) => number,
		value: (f: number, b: number, s: number) => number,
		scales: { dim: PathScale; value: PathScale },
		bottom?: (f: number, b: number, s: number) => number
	): ExtractSide {
		const dim: number[] = [];
		const a: number[] = [];
		const b: number[] = [];
		const series: number[] = [];
		const colour: number[] = [];
		const facet: number[] = [];
		for (let f = 0; f < facets; f++) {
			for (let bin = 0; bin < bins; bin++) {
				seriesIds.forEach((id, s) => {
					dim.push(binAt(bin));
					a.push(value(f, bin, s));
					b.push(bottom ? bottom(f, bin, s) : 0);
					series.push(id);
					colour.push(id * 0.25 + bin * 0.01);
					facet.push(f);
				});
			}
		}
		return {
			count: dim.length,
			layout: { kind: 'grid', bins, series: seriesIds.length },
			dim,
			a,
			b,
			series,
			colour,
			facet,
			dimScale: scales.dim,
			valueScale: scales.value
		};
	}

	/** Runs: each (facet, series) contiguous, in the order given. */
	function runs(
		groups: { facet: number; series: number; dims: number[] }[],
		value: (facet: number, series: number, k: number) => number,
		scales: { dim: PathScale; value: PathScale },
		bottom?: (facet: number, series: number, k: number) => number
	): ExtractSide {
		const dim: number[] = [];
		const a: number[] = [];
		const b: number[] = [];
		const series: number[] = [];
		const colour: number[] = [];
		const facet: number[] = [];
		for (const g of groups) {
			g.dims.forEach((d, k) => {
				dim.push(d);
				a.push(value(g.facet, g.series, k));
				b.push(bottom ? bottom(g.facet, g.series, k) : 0);
				series.push(g.series);
				colour.push(g.series + k * 0.01);
				facet.push(g.facet);
			});
		}
		return {
			count: dim.length,
			layout: { kind: 'runs' },
			dim,
			a,
			b,
			series,
			colour,
			facet,
			dimScale: scales.dim,
			valueScale: scales.value
		};
	}

	/**
	 * Runs as a decimator leaves them (M4's compact pass): a block of `block`
	 * rows a series, its points first, the rest of it NaN in every column.
	 * The count is the blocks': how many rows are points is known to the GPU
	 * alone.
	 */
	function blocks(side: ExtractSide, seriesIds: number[], block: number): ExtractSide {
		const count = seriesIds.length * block;
		const column = () => new Array<number>(count).fill(NaN);
		const out = { dim: column(), a: column(), series: column(), colour: column() };
		seriesIds.forEach((id, s) => {
			let at = s * block;
			for (let r = 0; r < side.count; r++) {
				if (side.series[r] !== id) continue;
				out.dim[at] = side.dim[r];
				out.a[at] = side.a[r];
				out.series[at] = id;
				out.colour[at] = side.colour![r];
				at++;
			}
		});
		return { ...side, ...out, count, b: column(), facet: new Array<number>(count).fill(0) };
	}

	interface Case {
		name: string;
		variant: ExtractVariant;
		old: ExtractSide;
		next: ExtractSide;
		slotSeries: number[];
		facets: number;
		/** The slots are a stack: an absent band is on its seam (MergeVariant.seam). */
		seam?: boolean;
	}

	const evenly = (n: number, from: number, step: number) =>
		Array.from({ length: n }, (_, k) => from + k * step);
	const unevenly = (n: number, from: number) =>
		Array.from({ length: n }, (_, k) => from + k * 3.1 + (k % 3) * 1.7);

	function cases(): Case[] {
		const lin = { dim: linear(0, 100, 40.5, 613.7), value: linear(0, 100, 380.2, -341.9) };
		const zoomed = { dim: linear(20, 70, 40.5, 613.7), value: linear(0, 60, 380.2, -341.9) };
		const base = {
			swap: false,
			dimKind: 'linear' as const,
			valueKind: 'linear' as const,
			area: false,
			colour: true,
			faceted: false
		};
		const line = (curve: CurveType, layout: 'grid' | 'runs') => ({ ...base, curve, layout });
		const list: Case[] = [];

		// 1. A rebin on a grid: coarse bins to fine ones, two series.
		list.push({
			name: 'a rebin on a grid, linear, two series',
			variant: line('linear', 'grid'),
			old: grid(
				1,
				7,
				[0, 1],
				(b) => 5.3 + b * 13.1,
				(_, b, s) => wave(b, s, 80),
				lin
			),
			next: grid(
				1,
				23,
				[0, 1],
				(b) => 2.1 + b * 4.2,
				(_, b, s) => wave(b, s + 0.4, 70),
				lin
			),
			slotSeries: [-1, 0, 1],
			facets: 1
		});

		// 2. The same under another domain on the new side (a zoom between them).
		list.push({
			name: 'a rebin with the domain moved between the sides',
			variant: line('linear', 'grid'),
			old: grid(
				1,
				7,
				[0, 1],
				(b) => 5.3 + b * 13.1,
				(_, b, s) => wave(b, s, 80),
				lin
			),
			next: grid(
				1,
				19,
				[0, 1],
				(b) => 21.4 + b * 2.6,
				(_, b, s) => wave(b, s, 50),
				zoomed
			),
			slotSeries: [-1, 0, 1],
			facets: 1
		});

		// 3. Every curve, on runs with gaps, a series appearing and one leaving.
		const curves: CurveType[] = [
			'step',
			'step-after',
			'step-before',
			'catmull-rom',
			'monotone-x',
			'bump-x'
		];
		for (const curve of curves) {
			const gappy = (f: number, s: number, k: number) => (k % 7 === 4 ? NaN : wave(k, s * 1.3, 85));
			list.push({
				name: `runs with gaps, ${curve}`,
				variant: line(curve, 'runs'),
				old: runs(
					[
						{ facet: 0, series: 2, dims: unevenly(11, 3.3) },
						{ facet: 0, series: 0, dims: unevenly(14, 1.9) }
					],
					gappy,
					lin
				),
				next: runs(
					[
						{ facet: 0, series: 0, dims: unevenly(9, 6.2) },
						{ facet: 0, series: 1, dims: unevenly(12, 2.4) }
					],
					gappy,
					lin
				),
				slotSeries: [-1, 0, 1, 2],
				facets: 1
			});
		}

		// 3b. A decimated line's sides: a block a series with a NaN tail, then
		// the same line passed through (its rows as they are).
		const smooth = (f: number, s: number, k: number) => wave(k, s * 1.3, 85);
		for (const curve of ['linear', 'catmull-rom'] as CurveType[]) {
			list.push({
				name: `a decimator's output (a NaN-padded block a series) to raw runs, ${curve}`,
				variant: line(curve, 'runs'),
				old: blocks(
					runs(
						[
							{ facet: 0, series: 0, dims: unevenly(13, 2.2) },
							{ facet: 0, series: 2, dims: unevenly(7, 5.1) }
						],
						smooth,
						lin
					),
					[0, 1, 2],
					16
				),
				next: runs(
					[
						{ facet: 0, series: 0, dims: unevenly(10, 4.4) },
						{ facet: 0, series: 1, dims: unevenly(12, 2.4) }
					],
					smooth,
					lin
				),
				slotSeries: [-1, 0, 1, 2],
				facets: 1
			});
		}
		// 3c. A slot longer than a curve is refined to: a wide decimated line.
		const wide = { dim: linear(0, 6000, 40.5, 2613.7), value: lin.value };
		const every = (n: number, step: number) => Array.from({ length: n }, (_, k) => k * step);
		list.push({
			name: 'a decimated line of 5 000 points a series (a slot past the refinement limit)',
			variant: line('linear', 'runs'),
			old: blocks(runs([{ facet: 0, series: 0, dims: every(5000, 1.2) }], smooth, wide), [0], 5200),
			next: blocks(
				runs([{ facet: 0, series: 0, dims: every(4600, 1.3) }], smooth, wide),
				[0],
				5200
			),
			slotSeries: [0],
			facets: 1
		});

		// 3d. A stack whose bands come and go: an absent band is on its seam,
		// read from another slot's vertices. On runs, so the neighbour is read
		// between its vertices, and with the new side reaching further, so a
		// stretch is folded onto the neighbour's end.
		const bandTop = (f: number, s: number, k: number) => wave(k, f * 2.1, 8) + (s + 1) * 22;
		const bandBottom = (f: number, s: number, k: number) => wave(k, f * 2.1, 8) + s * 22;
		list.push({
			name: 'a stack on runs: one band enters between two, one leaves (the seam)',
			variant: { ...base, curve: 'linear', layout: 'runs', area: true },
			old: runs(
				[
					{ facet: 0, series: 0, dims: unevenly(11, 3.3) },
					{ facet: 0, series: 2, dims: unevenly(11, 3.3) },
					{ facet: 0, series: 3, dims: unevenly(9, 5.0) }
				],
				bandTop,
				lin,
				bandBottom
			),
			next: runs(
				[
					{ facet: 0, series: 0, dims: unevenly(14, 2.4) },
					{ facet: 0, series: 1, dims: unevenly(16, 1.1) },
					{ facet: 0, series: 2, dims: unevenly(14, 2.4) }
				],
				bandTop,
				lin,
				bandBottom
			),
			slotSeries: [-1, 0, 1, 2, 3],
			facets: 1,
			seam: true
		});
		// Two facets: a seam is found in the band's own facet, and a facet
		// with no band on a side keeps the band in place.
		list.push({
			name: 'a faceted stack on runs, step-after: the seam stays in its facet',
			variant: { ...base, curve: 'step-after', layout: 'runs', area: true, faceted: true },
			old: runs(
				[
					{ facet: 0, series: 0, dims: unevenly(8, 4.0) },
					{ facet: 0, series: 1, dims: unevenly(8, 4.0) },
					{ facet: 1, series: 1, dims: unevenly(8, 4.0) }
				],
				bandTop,
				lin,
				bandBottom
			),
			next: runs(
				[
					{ facet: 0, series: 1, dims: unevenly(8, 4.0) },
					{ facet: 1, series: 0, dims: unevenly(8, 4.0) },
					{ facet: 1, series: 1, dims: unevenly(8, 4.0) },
					{ facet: 2, series: 0, dims: unevenly(8, 4.0) }
				],
				bandTop,
				lin,
				bandBottom
			),
			slotSeries: [0, 1],
			facets: 3,
			seam: true
		});

		// 4. A faceted area on a grid: two edges, a NULL series in slot 0.
		const stack = (f: number, b: number, s: number) => wave(b, f + s, 30) + s * 25;
		list.push({
			name: 'a faceted area on a grid, monotone, with the NULL series',
			variant: { ...base, curve: 'monotone-x', layout: 'grid', area: true, faceted: true },
			old: grid(
				2,
				9,
				[-1, 0, 3],
				(b) => 4.7 + b * 10.3,
				stack,
				lin,
				(f, b, s) => s * 25 + 1.3
			),
			next: grid(
				2,
				17,
				[-1, 0, 3],
				(b) => 3.1 + b * 5.6,
				stack,
				lin,
				(f, b, s) => s * 25 + wave(b, f, 6)
			),
			slotSeries: [-1, 0, 3],
			facets: 2
		});

		// 5. A faceted area on runs: the facet column is read, eight storage buffers.
		list.push({
			name: 'a faceted area on runs, step-after (eight storage buffers)',
			variant: { ...base, curve: 'step-after', layout: 'runs', area: true, faceted: true },
			old: runs(
				[
					{ facet: 1, series: 0, dims: evenly(8, 4.4, 11.7) },
					{ facet: 0, series: 0, dims: evenly(8, 4.4, 11.7) }
				],
				(f, s, k) => wave(k, f, 60) + 20,
				lin,
				(f, s, k) => wave(k, f + 2, 15)
			),
			next: runs(
				[
					{ facet: 0, series: 0, dims: evenly(13, 2.2, 7.3) },
					{ facet: 1, series: 0, dims: evenly(5, 30.1, 9.9) }
				],
				(f, s, k) => wave(k, f + 0.7, 55) + 20,
				lin,
				(f, s, k) => wave(k, f + 2.5, 15)
			),
			slotSeries: [0],
			facets: 2
		});

		// 6. A log value axis and a symlog one.
		const logs = { dim: linear(0, 100, 40.5, 613.7), value: log(1, 5000, 380.2, -341.9) };
		list.push({
			name: 'a log value axis, monotone',
			variant: { ...line('monotone-x', 'grid'), valueKind: 'log' },
			old: grid(
				1,
				8,
				[0],
				(b) => 6.1 + b * 12.2,
				(_, b) => 3 + Math.exp(wave(b, 0, 7)),
				logs
			),
			next: grid(
				1,
				15,
				[0],
				(b) => 3.3 + b * 6.4,
				(_, b) => 2 + Math.exp(wave(b, 1, 7)),
				logs
			),
			slotSeries: [0],
			facets: 1
		});
		const sym = { dim: linear(0, 100, 40.5, 613.7), value: symlog(-300, 300, 2.5, 380.2, -341.9) };
		list.push({
			name: 'a symlog value axis through zero, catmull-rom',
			variant: { ...line('catmull-rom', 'grid'), valueKind: 'symlog' },
			old: grid(
				1,
				8,
				[0],
				(b) => 6.1 + b * 12.2,
				(_, b) => 280 * Math.sin(b * 0.9 + 0.2),
				sym
			),
			next: grid(
				1,
				15,
				[0],
				(b) => 3.3 + b * 6.4,
				(_, b) => 250 * Math.sin(b * 0.5 + 1),
				sym
			),
			slotSeries: [0],
			facets: 1
		});

		// 7. A path along y (the dim on y): monotone-y, the curve's arguments swapped.
		const sideways = { dim: linear(0, 100, 380.2, -341.9), value: linear(0, 100, 40.5, 613.7) };
		list.push({
			name: 'a path along y, monotone-y',
			variant: { ...line('monotone-y', 'grid'), swap: true },
			old: grid(
				1,
				7,
				[0],
				(b) => 5.3 + b * 13.1,
				(_, b) => wave(b, 0, 80),
				sideways
			),
			next: grid(
				1,
				16,
				[0],
				(b) => 4.1 + b * 5.9,
				(_, b) => wave(b, 0.6, 70),
				sideways
			),
			slotSeries: [0],
			facets: 1
		});

		// 8. A reversed domain on the dim.
		const reversed = { dim: linear(100, 0, 40.5, 613.7), value: linear(0, 100, 380.2, -341.9) };
		list.push({
			name: 'a reversed dim domain, monotone',
			variant: line('monotone-x', 'grid'),
			old: grid(
				1,
				7,
				[0],
				(b) => 5.3 + b * 13.1,
				(_, b) => wave(b, 0, 80),
				reversed
			),
			next: grid(
				1,
				16,
				[0],
				(b) => 4.1 + b * 5.9,
				(_, b) => wave(b, 0.6, 70),
				reversed
			),
			slotSeries: [0],
			facets: 1
		});
		return list;
	}

	interface Row {
		name: string;
		stride: number;
		buffers: {
			name: string;
			floats: number;
			differ: number;
			worst: number;
			/** The first few floats that differ: index, the GPU's, the reference's. */
			examples: [number, number | null, number | null][];
		}[];
		pass: boolean;
	}

	let rows = $state<Row[]>([]);
	let verdict = $state('Not run.');
	let error = $state<string | null>(null);
	let running = $state(false);
	let adapterInfo = $state('');

	function compare(name: string, gpu: Float32Array, ref: Float32Array) {
		let differ = 0;
		let worst = 0;
		const examples: [number, number | null, number | null][] = [];
		// JSON has no NaN: null stands for it in the saved log.
		const note = (k: number) => {
			if (examples.length < 6) {
				examples.push([
					k,
					Number.isNaN(gpu[k]) ? null : gpu[k],
					Number.isNaN(ref[k]) ? null : ref[k]
				]);
			}
		};
		for (let k = 0; k < ref.length; k++) {
			const g = gpu[k];
			const r = ref[k];
			const gNaN = Number.isNaN(g);
			const rNaN = Number.isNaN(r);
			if (gNaN || rNaN) {
				if (gNaN !== rNaN) {
					differ++;
					note(k);
				}
				continue;
			}
			const off = Math.abs(g - r) / Math.max(1, Math.abs(r));
			if (off > worst) worst = off;
			if (off > TOLERANCE) {
				differ++;
				note(k);
			}
		}
		return { name, floats: ref.length, differ, worst, examples };
	}

	async function run() {
		running = true;
		error = null;
		rows = [];
		try {
			const adapter = await navigator.gpu?.requestAdapter();
			if (!adapter) throw new Error('No WebGPU adapter.');
			adapterInfo = `${adapter.info?.vendor ?? ''} ${adapter.info?.architecture ?? ''}`.trim();
			const device = await adapter.requestDevice();
			const problems: string[] = [];
			device.addEventListener('uncapturederror', (e) =>
				problems.push((e as GPUUncapturedErrorEvent).error.message)
			);

			const STORAGE = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST;
			const upload = (data: ArrayLike<number>) => {
				const array = Float32Array.from(data);
				const buffer = device.createBuffer({
					size: Math.max(16, array.byteLength),
					usage: STORAGE
				});
				device.queue.writeBuffer(buffer, 0, array);
				return buffer;
			};
			const empty = (floats: number) =>
				device.createBuffer({ size: Math.max(16, floats * 4), usage: STORAGE });
			const uniform = (bytes: ArrayBuffer) => {
				const buffer = device.createBuffer({
					size: bytes.byteLength,
					usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
				});
				device.queue.writeBuffer(buffer, 0, bytes);
				return buffer;
			};
			const read = async (buffer: GPUBuffer, floats: number) => {
				const staging = device.createBuffer({
					size: floats * 4,
					usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
				});
				const encoder = device.createCommandEncoder();
				encoder.copyBufferToBuffer(buffer, 0, staging, 0, floats * 4);
				device.queue.submit([encoder.finish()]);
				await staging.mapAsync(GPUMapMode.READ);
				const out = new Float32Array(staging.getMappedRange().slice(0));
				staging.unmap();
				staging.destroy();
				return out;
			};

			const out: Row[] = [];
			for (const c of cases()) {
				const points = (side: ExtractSide) =>
					side.layout.kind === 'grid' ? side.layout.bins : side.count;
				const slots = c.slotSeries.length * c.facets;
				const budget = transitionBudget(
					Math.max(points(c.old), points(c.next)),
					slots,
					c.variant.curve
				);
				if (!budget) throw new Error(`${c.name}: over the budget`);
				const shape: TransitionShape = {
					slotSeries: c.slotSeries,
					facets: c.facets,
					stride: budget.stride,
					segCap: budget.segCap
				};
				const vertexFloats = slots * shape.stride * VERTEX_FLOATS;
				const sampleFloats = slots * shape.stride * 2;
				const slotSeries = upload(c.slotSeries);

				const extract = extractPipelineFor(device, c.variant);
				const E = EXTRACT_BINDINGS;
				const extractSide = (side: ExtractSide) => {
					const vertices = empty(vertexFloats);
					const entries: GPUBindGroupEntry[] = [
						{
							binding: E.PARAMS,
							resource: {
								buffer: uniform(
									packExtractParams({
										pointCount: side.count,
										seriesSlots: c.slotSeries.length,
										facets: c.facets,
										stride: shape.stride,
										layout: side.layout,
										segCap: shape.segCap,
										dimScale: side.dimScale,
										valueScale: side.valueScale
									})
								)
							}
						},
						{ binding: E.OUT, resource: { buffer: vertices } },
						{ binding: E.SLOT_SERIES, resource: { buffer: slotSeries } },
						{ binding: E.DIM, resource: { buffer: upload(side.dim) } },
						{ binding: E.A, resource: { buffer: upload(side.a) } },
						{ binding: E.SERIES, resource: { buffer: upload(side.series) } }
					];
					if (c.variant.area) entries.push({ binding: E.B, resource: { buffer: upload(side.b!) } });
					if (c.variant.colour) {
						entries.push({ binding: E.COLOUR, resource: { buffer: upload(side.colour!) } });
					}
					if (c.variant.faceted && c.variant.layout === 'runs') {
						entries.push({ binding: E.FACET, resource: { buffer: upload(side.facet!) } });
					}
					return {
						vertices,
						group: device.createBindGroup({ layout: extract.layout, entries })
					};
				};
				const oldSide = extractSide(c.old);
				const newSide = extractSide(c.next);

				const mergeVariant: MergeVariant = {
					dimKind: c.variant.dimKind,
					valueKind: c.variant.valueKind,
					area: c.variant.area,
					seam: c.seam ?? false
				};
				const seriesSlots = c.slotSeries.length;
				const mergeDims = mergePipelineFor(device, mergeVariant, 'dims');
				const mergeValues = mergePipelineFor(device, mergeVariant, 'values');
				const M = MERGE_BINDINGS;
				const columns = {
					fromDim: empty(sampleFloats),
					toDim: empty(sampleFloats),
					fromA: empty(sampleFloats),
					toA: empty(sampleFloats),
					colour: empty(sampleFloats),
					fromB: empty(sampleFloats),
					toB: empty(sampleFloats)
				};
				// Each side's value domain too: an end only one side has is the same
				// place on screen under the other's.
				const scales = {
					dimC: c.old.dimScale.p[3],
					valueC: c.old.valueScale.p[3],
					oldValue: [c.old.valueScale.p[0], c.old.valueScale.p[2]] as [number, number],
					newValue: [c.next.valueScale.p[0], c.next.valueScale.p[2]] as [number, number]
				};
				// Merge's two dispatches: the samples' dims and colour, then their values.
				const mergeSides: GPUBindGroupEntry[] = [
					{
						binding: M.PARAMS,
						resource: {
							buffer: uniform(
								packMergeParams({ slots, stride: shape.stride, seriesSlots, ...scales })
							)
						}
					},
					{ binding: M.OLD, resource: { buffer: oldSide.vertices } },
					{ binding: M.NEW, resource: { buffer: newSide.vertices } }
				];
				const valueEntries: GPUBindGroupEntry[] = [
					...mergeSides,
					{ binding: M.FROM_A, resource: { buffer: columns.fromA } },
					{ binding: M.TO_A, resource: { buffer: columns.toA } }
				];
				if (c.variant.area) {
					valueEntries.push(
						{ binding: M.FROM_B, resource: { buffer: columns.fromB } },
						{ binding: M.TO_B, resource: { buffer: columns.toB } }
					);
				}
				const mergeDimsGroup = device.createBindGroup({
					layout: mergeDims.layout,
					entries: [
						...mergeSides,
						{ binding: M.FROM_DIM, resource: { buffer: columns.fromDim } },
						{ binding: M.TO_DIM, resource: { buffer: columns.toDim } },
						{ binding: M.COLOUR, resource: { buffer: columns.colour } }
					]
				});
				const mergeValuesGroup = device.createBindGroup({
					layout: mergeValues.layout,
					entries: valueEntries
				});

				// As a transition will run them: one pass, extract old, extract new, merge.
				const encoder = device.createCommandEncoder();
				const pass = encoder.beginComputePass();
				pass.setPipeline(extract.pipeline);
				pass.setBindGroup(0, oldSide.group);
				pass.dispatchWorkgroups(slots);
				pass.setBindGroup(0, newSide.group);
				pass.dispatchWorkgroups(slots);
				pass.setPipeline(mergeDims.pipeline);
				pass.setBindGroup(0, mergeDimsGroup);
				pass.dispatchWorkgroups(slots);
				pass.setPipeline(mergeValues.pipeline);
				pass.setBindGroup(0, mergeValuesGroup);
				pass.dispatchWorkgroups(slots);
				pass.end();
				device.queue.submit([encoder.finish()]);

				// The references, on the same rows. Merge's is given the vertices the
				// GPU extracted, not the reference's: a merge pairs vertices whose
				// dims are EQUAL, so two extracts one ulp apart would merge into
				// different samples, and each kernel is judged on its own.
				const refOld = extractReference(c.variant, c.old, shape);
				const refNew = extractReference(c.variant, c.next, shape);
				const gpuOld = await read(oldSide.vertices, vertexFloats);
				const gpuNew = await read(newSide.vertices, vertexFloats);
				const ref = mergeReference(
					mergeVariant,
					gpuOld,
					gpuNew,
					{ stride: shape.stride, slots, seriesSlots },
					scales
				);

				const buffers = [
					compare('old vertices', gpuOld, refOld),
					compare('new vertices', gpuNew, refNew),
					compare('fromDim', await read(columns.fromDim, sampleFloats), ref.fromDim),
					compare('toDim', await read(columns.toDim, sampleFloats), ref.toDim),
					compare('fromA', await read(columns.fromA, sampleFloats), ref.fromA),
					compare('toA', await read(columns.toA, sampleFloats), ref.toA),
					compare('colour', await read(columns.colour, sampleFloats), ref.colour)
				];
				if (c.variant.area) {
					buffers.push(
						compare('fromB', await read(columns.fromB, sampleFloats), ref.fromB!),
						compare('toB', await read(columns.toB, sampleFloats), ref.toB!)
					);
				}
				// Pack: the samples on screen as an old side. The new side's ends
				// (`toDim`, `toA`, `toB`) stand in for the resolved columns: gaps and all.
				const packVariant = mergeVariant;
				const pack = packPipelineFor(device, packVariant);
				const P = PACK_BINDINGS;
				const inStride = shape.stride * 2;
				const sampled = {
					dim: await read(columns.toDim, sampleFloats),
					a: await read(columns.toA, sampleFloats),
					b: c.variant.area ? await read(columns.toB, sampleFloats) : undefined,
					colour: await read(columns.colour, sampleFloats)
				};
				const identity = Array.from({ length: slots }, (_, k) => k);
				// Reversed, and its first slot a series the old side never had.
				const reversed = identity.map((k) => (k === 0 ? NO_SLOT : slots - 1 - k));
				const packings = [
					{ name: 'pack', slotMap: identity, outStride: inStride },
					{
						name: 'pack, decimating and routed',
						slotMap: reversed,
						outStride: Math.max(4, Math.floor(inStride / 4))
					}
				];
				for (const packing of packings) {
					const floats = slots * packing.outStride * VERTEX_FLOATS;
					const packedOut = empty(floats);
					const map = device.createBuffer({ size: Math.max(16, slots * 4), usage: STORAGE });
					device.queue.writeBuffer(map, 0, Uint32Array.from(packing.slotMap));
					const entries: GPUBindGroupEntry[] = [
						{
							binding: P.PARAMS,
							resource: {
								buffer: uniform(
									packPackParams({ slots, inStride, outStride: packing.outStride, ...scales })
								)
							}
						},
						{ binding: P.OUT, resource: { buffer: packedOut } },
						{ binding: P.SLOT_MAP, resource: { buffer: map } },
						{ binding: P.DIM, resource: { buffer: columns.toDim } },
						{ binding: P.A, resource: { buffer: columns.toA } },
						{ binding: P.COLOUR, resource: { buffer: columns.colour } }
					];
					if (c.variant.area) entries.push({ binding: P.B, resource: { buffer: columns.toB } });
					const packEncoder = device.createCommandEncoder();
					const packPass = packEncoder.beginComputePass();
					packPass.setPipeline(pack.pipeline);
					packPass.setBindGroup(0, device.createBindGroup({ layout: pack.layout, entries }));
					packPass.dispatchWorkgroups(slots);
					packPass.end();
					device.queue.submit([packEncoder.finish()]);
					buffers.push(
						compare(
							packing.name,
							await read(packedOut, floats),
							packReference(
								packVariant,
								sampled,
								{ slotMap: packing.slotMap, inStride, outStride: packing.outStride },
								scales
							)
						)
					);
				}

				out.push({
					name: c.name,
					stride: shape.stride,
					buffers,
					pass: buffers.every((b) => b.differ === 0)
				});
			}
			out.push(await transitionRow(device, upload, read));
			await device.queue.onSubmittedWorkDone();
			rows = out;
			const failed = out.filter((r) => !r.pass).length;
			const worst = Math.max(...out.flatMap((r) => r.buffers.map((b) => b.worst)));
			if (problems.length > 0) {
				error = problems.join('\n');
				verdict = `FAIL — the device reported ${problems.length} error(s).`;
			} else if (failed > 0) {
				verdict = `FAIL — ${failed} of ${out.length} cases differ from the references.`;
			} else {
				verdict = `PASS — all ${out.length} cases match the references on every buffer (largest relative difference ${worst.toExponential(1)}, tolerance ${TOLERANCE}).`;
			}
			device.destroy();
		} catch (e) {
			error = e instanceof Error ? e.message : String(e);
			verdict = 'FAIL — it did not run.';
		} finally {
			running = false;
		}
	}

	/**
	 * The transition object on the device: its buffers, its kernels in one
	 * pass with the resolve, and what it hands a renderer to draw.
	 */
	async function transitionRow(
		device: GPUDevice,
		upload: (data: ArrayLike<number>) => GPUBuffer,
		read: (buffer: GPUBuffer, floats: number) => Promise<Float32Array>
	): Promise<Row> {
		// The case whose two sides were drawn under DIFFERENT value domains: the
		// samples start under the old side's and are drawn under the new one's,
		// which is what the pixel-space resolve is for.
		const c = cases()[1];
		const third = cases()[0].next;
		// A host as the coordinator is one: the work registered, a frame's one
		// pass, buffers destroyed once the frame is submitted.
		// By key, and a work registered again goes to the END, as the
		// coordinator keeps them: a transition registers at every arm and start
		// to be last in the frame. Kept as a list, it would be prepared and
		// dispatched once per registration, and the later prepares would undo
		// what the first staged.
		const works = new Map<string, MorphWork>();
		const retired: GPUBuffer[] = [];
		const host: MorphHost = {
			registerMorphWork: (key, work) => {
				works.delete(key);
				works.set(key, work);
			},
			removeMorphWork: (key) => void works.delete(key),
			retire: (buffer) => void retired.push(buffer),
			addAnimatedSource: () => {},
			removeAnimatedSource: () => {}
		};
		const frame = () => {
			const encoder = device.createCommandEncoder();
			const staged = [...works.values()].filter((w) => w.prepare(encoder));
			if (staged.length > 0) {
				const pass = encoder.beginComputePass();
				for (const w of staged) w.dispatch(pass);
				pass.end();
			}
			device.queue.submit([encoder.finish()]);
			for (const buffer of retired.splice(0)) buffer.destroy();
		};
		const band = {
			clock: new TransitionClock({ loop: host }),
			startTransition() {
				this.clock.restart();
			}
		};
		let landed = 0;
		const transition = new PathTransition({
			device,
			host,
			label: 'check',
			curve: c.variant.curve,
			swap: c.variant.swap,
			area: false,
			colour: true,
			faceted: false,
			clockHost: () => band,
			affectedCharts: () => [],
			// On the value scale, so the pixel-space resolve is the one that runs.
			valueScale: () => ({
				scaleType: 'linear',
				gpuState: {
					domainMin: c.next.valueScale.p[0],
					domainMax: c.next.valueScale.p[1],
					domainScale: c.next.valueScale.p[2],
					p4: c.next.valueScale.p[3]
				}
			}),
			onLand: () => landed++
		});
		const onGpu = (side: ExtractSide): PathSide => ({
			count: side.count,
			layout: side.layout,
			dim: upload(side.dim),
			a: upload(side.a),
			series: upload(side.series),
			colour: upload(side.colour!),
			dimScale: side.dimScale,
			valueScale: side.valueScale
		});
		const bins = (side: ExtractSide) =>
			side.layout.kind === 'grid' ? side.layout.bins : side.count;
		const seriesSlots = c.slotSeries.length;
		const slots = seriesSlots * c.facets;
		const budget = planStride(c.variant.curve, slots, bins(c.next), { points: bins(c.old) })!;
		const plan = { slotSeries: c.slotSeries, facets: c.facets, ...budget };
		const shape: TransitionShape = { ...plan };
		const mergeVariant: MergeVariant = {
			dimKind: c.variant.dimKind,
			valueKind: c.variant.valueKind,
			area: false
		};
		const domain = (side: ExtractSide): [number, number] => [
			side.valueScale.p[0],
			side.valueScale.p[2]
		];
		const scales = { dimC: 0, valueC: 0, oldValue: domain(c.old), newValue: domain(c.next) };
		// The restart's: the samples were drawn under the new side's domain.
		const scalesAgain = { dimC: 0, valueC: 0, oldValue: domain(c.next), newValue: domain(third) };
		/**
		 * What the pixel-space resolve leaves at `t` 0 or 1, `from` held under
		 * `fromP` and drawn under the new side's domain: at 0 the start values
		 * where they were ON SCREEN, re-expressed under this domain; at 1, `to`.
		 */
		const now = c.next.valueScale.p;
		const resolvedAt = (from: Float32Array, to: Float32Array, t: 0 | 1, fromP: ArrayLike<number>) =>
			scaledResolveReference(
				'linear',
				from,
				to,
				t,
				fromP,
				now,
				now,
				new Float32Array(from.length),
				t === 1
			);

		// Arm (the old side alone), start (the new side, the merge, the resolve).
		transition.arm(onGpu(c.old), plan);
		frame();
		transition.start(onGpu(c.next));
		frame();
		const floats = transition.sampleCount;
		const ref = mergeReference(
			mergeVariant,
			extractReference(c.variant, c.old, shape),
			extractReference(c.variant, c.next, shape),
			{ stride: plan.stride, slots },
			scales
		);
		const perSlot = plan.stride * 2;
		const slotOf = (k: number) => Math.floor(k / perSlot);
		const buffers = [
			// The dim is resolved as the edges are, as a plain mix: at the start of
			// the clock, where each sample starts (a NaN end takes the other).
			compare(
				'resolved dim at the start',
				await read(transition.dim!, floats),
				ref.fromDim.map((f, k) =>
					Number.isNaN(f) || Number.isNaN(ref.toDim[k]) ? ref.toDim[k] : f
				)
			),
			compare('samples: colour', await read(transition.colour!, floats), ref.colour),
			compare(
				'samples: series',
				await read(transition.series!, floats),
				Float32Array.from({ length: floats }, (_, k) => c.slotSeries[slotOf(k) % seriesSlots])
			),
			compare(
				'samples: facet',
				await read(transition.facet!, floats),
				Float32Array.from({ length: floats }, (_, k) => Math.floor(slotOf(k) / seriesSlots))
			),
			compare(
				'resolved at the start',
				await read(transition.resolvedA!, floats),
				resolvedAt(ref.fromA, ref.toA, 0, c.old.valueScale.p)
			)
		];

		// A restart mid-flight: the old side is the samples on screen, packed.
		const onScreen = {
			dim: await read(transition.dim!, floats),
			a: await read(transition.resolvedA!, floats),
			colour: await read(transition.colour!, floats)
		};
		const again = planStride(c.variant.curve, slots, bins(third), {
			running: { stride: plan.stride }
		})!;
		const nextPlan = { slotSeries: c.slotSeries, facets: c.facets, ...again };
		transition.start(onGpu(third), {
			plan: nextPlan,
			drawn: { valueScale: c.next.valueScale },
			slotMap: Array.from({ length: slots }, (_, k) => k)
		});
		frame();
		const packed = packReference(
			mergeVariant,
			onScreen,
			{
				slotMap: Array.from({ length: slots }, (_, k) => k),
				inStride: perSlot,
				outStride: nextPlan.stride
			},
			scales
		);
		const refAgain = mergeReference(
			mergeVariant,
			packed,
			extractReference(c.variant, third, { ...nextPlan }),
			{ stride: nextPlan.stride, slots },
			scalesAgain
		);
		const floatsAgain = transition.sampleCount;
		buffers.push(
			compare(
				'restarted: resolved at the start',
				await read(transition.resolvedA!, floatsAgain),
				resolvedAt(refAgain.fromA, refAgain.toA, 0, now)
			),
			compare(
				'restarted: resolved dim at the start',
				await read(transition.dim!, floatsAgain),
				refAgain.fromDim.map((f, k) =>
					Number.isNaN(f) || Number.isNaN(refAgain.toDim[k]) ? refAgain.toDim[k] : f
				)
			)
		);

		// To the end of its clock: every sample at its `to`, and the landing told once.
		const resolved = transition.resolvedA!;
		const resolvedDim = transition.dim!;
		band.clock.settle();
		frame();
		frame();
		buffers.push(
			compare('resolved dim at the end', await read(resolvedDim, floatsAgain), refAgain.toDim),
			compare(
				'resolved at the end',
				await read(resolved, floatsAgain),
				resolvedAt(refAgain.fromA, refAgain.toA, 1, now)
			),
			compare('landings told', Float32Array.of(landed), Float32Array.of(1)),
			compare('running after it', Float32Array.of(transition.running ? 1 : 0), Float32Array.of(0))
		);
		transition.destroy();
		return {
			name: 'the transition object: armed, started, restarted mid-flight, landed',
			stride: nextPlan.stride,
			buffers,
			pass: buffers.every((b) => b.differ === 0)
		};
	}

	function save() {
		const blob = new Blob(
			[
				JSON.stringify(
					{ page: 'path-transition', adapter: adapterInfo, verdict, error, rows },
					null,
					1
				)
			],
			{ type: 'application/json' }
		);
		const a = document.createElement('a');
		a.href = URL.createObjectURL(blob);
		a.download = 'path-transition-kernels.json';
		a.click();
		URL.revokeObjectURL(a.href);
	}
</script>

<main>
	<h1>The path transition's kernels, on this GPU</h1>
	<p>
		Extract and merge run on the device and every output buffer is read back and compared, float by
		float, with the JS references on the same rows.
	</p>
	<p>
		<button onclick={run} disabled={running}>{running ? 'Running…' : 'Run'}</button>
		<button onclick={save} disabled={rows.length === 0 && !error}>Save log</button>
		{#if adapterInfo}<span class="adapter">{adapterInfo}</span>{/if}
	</p>
	<p
		class="verdict"
		class:pass={verdict.startsWith('PASS')}
		class:fail={verdict.startsWith('FAIL')}
	>
		{verdict}
	</p>
	{#if error}<pre class="error">{error}</pre>{/if}
	{#if rows.length > 0}
		<table>
			<thead>
				<tr><th>case</th><th>stride</th><th>buffers that differ</th><th>largest difference</th></tr>
			</thead>
			<tbody>
				{#each rows as row (row.name)}
					{@const bad = row.buffers.filter((b) => b.differ > 0)}
					<tr class:fail={!row.pass}>
						<td>{row.name}</td>
						<td>{row.stride}</td>
						<td>
							{bad.length === 0
								? 'none'
								: bad.map((b) => `${b.name}: ${b.differ} of ${b.floats}`).join('; ')}
						</td>
						<td>{Math.max(...row.buffers.map((b) => b.worst)).toExponential(1)}</td>
					</tr>
				{/each}
			</tbody>
		</table>
	{/if}
</main>

<style>
	main {
		max-width: 60rem;
		margin: 2rem auto;
		padding: 0 1rem;
		font-family: system-ui, sans-serif;
	}
	table {
		border-collapse: collapse;
		width: 100%;
	}
	th,
	td {
		text-align: left;
		padding: 0.25rem 0.75rem 0.25rem 0;
		border-bottom: 1px solid #ddd;
	}
	.verdict {
		font-weight: 600;
	}
	.pass {
		color: #1a7f37;
	}
	.fail {
		color: #b42318;
	}
	.adapter {
		margin-left: 1rem;
		color: #666;
	}
	.error {
		color: #b42318;
		white-space: pre-wrap;
	}
</style>
