import { noteTransition, transitionsObserved } from '$lib/animation/transition-log';
import { grownBytes } from './device-limits';
import {
	MorphedChannels,
	type ChannelScale,
	type ClockHost,
	type MorphHost,
	type MorphWork
} from './MorphedChannels';
import {
	EXTRACT_BINDINGS,
	EXTRACT_PARAMS_BYTES,
	MERGE_BINDINGS,
	MERGE_PARAMS_BYTES,
	NO_SLOT,
	PACK_BINDINGS,
	PACK_PARAMS_BYTES,
	TRANSITION_REFINE_MAX,
	TRANSITION_TOTAL_MAX,
	VERTEX_FLOATS,
	transitionBudget,
	type ExtractLayout,
	type ExtractVariant,
	type PathScale
} from './PathTransitionShader';
import {
	extractPipelineFor,
	mergePipelineFor,
	packExtractParams,
	packMergeParams,
	packPackParams,
	packPipelineFor
} from './PathTransitionPipelines';
import type { CurveType } from '$lib/types';

/**
 * A path's transition: a line's or an area's drawn shape, travelling from
 * what was on screen to a new result.
 *
 * It owns what the travel needs and the real rows do not have: the two sides
 * as polylines, the samples the merge writes, and the channels that resolve
 * them. The rows stay where they are, in their renderer; while a transition
 * runs the renderer draws these samples instead (as runs: a NaN dim ends a
 * slot, a series change ends a path), and when it lands it draws its rows
 * again.
 *
 * THREE STEPS, each a frame's worth of dispatches in the shared morph pass:
 *
 *   arm(old)     the side on screen, extracted. From rest only, and one frame
 *                BEFORE the new rows are written: a write overwrites the rows
 *                this reads.
 *   start(next)  the new side extracted; the two merged into samples; the
 *                samples set travelling. While a transition already runs,
 *                `start` alone: its old side is the samples on screen (pack).
 *   (each frame) the resolve, by `MorphedChannels`: the band's clock or its
 *                own, the value scale's tween ridden, a NaN snapped.
 *
 * The kernels are dispatched HERE, ahead of the channels' own dispatch, into
 * the one pass the coordinator opens: a frame that starts a transition makes
 * no pass of its own. So this is the morph work registered, and the channels
 * are given a host that registers nothing.
 */

/** One side's rows as their renderer holds them, and how they were drawn. */
export interface PathSide {
	count: number;
	layout: ExtractLayout;
	dim: GPUBuffer;
	a: GPUBuffer;
	/** An area's bottom edge. */
	b?: GPUBuffer;
	series: GPUBuffer;
	colour?: GPUBuffer;
	/** Read for runs only: a grid's facet is in its row arithmetic. */
	facet?: GPUBuffer;
	dimScale: PathScale;
	valueScale: PathScale;
	/** The value scale's tween as this side was drawn: its segment and f. None: −1, 0. */
	tween?: { segment: number; f: number };
}

/** What a transition's two sides share: its slots, and how many vertices each may take. */
export interface TransitionPlan {
	/** The series id of each series slot, both sides' series together. */
	slotSeries: readonly number[];
	facets: number;
	/**
	 * The facet id of each, in the order the rows have them: what the chart's
	 * cells are drawn by. A padded grid's begin with -1, the rows of no known
	 * facet, so an id is not its place. Left out: it is.
	 */
	facetIds?: readonly number[];
	stride: number;
	segCap: number;
}

/**
 * The stride of a transition between a side of `oldPoints` and one of
 * `newPoints` (rows per slot, at most), or null when it must snap.
 *
 * From rest both sides are rows, and the budget is the busier side's. While
 * a transition runs, the old side is its samples: up to `running.stride · 2`
 * a slot. The stride is then at least that, so a short gesture loses
 * nothing, and at most the refinement's limit (or the new side's own
 * stride, when its rows need more), where pack decimates: restarts do not
 * double the stride until it snaps.
 */
export function planStride(
	curve: CurveType,
	slots: number,
	newPoints: number,
	old: { points: number } | { running: { stride: number } }
): { stride: number; segCap: number } | null {
	if ('points' in old) return transitionBudget(Math.max(old.points, newPoints), slots, curve);
	const budget = transitionBudget(newPoints, slots, curve);
	if (!budget) return null;
	// Doubling is refinement: it stops where a curve's does. The new side's
	// own stride may be longer (TRANSITION_SLOT_MAX), and is then the stride.
	const limit = Math.min(TRANSITION_REFINE_MAX, Math.floor(TRANSITION_TOTAL_MAX / slots));
	return {
		stride: Math.max(budget.stride, Math.min(limit, old.running.stride * 2)),
		segCap: budget.segCap
	};
}

export interface PathTransitionOptions {
	device: GPUDevice;
	/** The coordinator: where the work is registered, buffers retired, clocks run. */
	host: MorphHost;
	/** Unique per mark; the morph work's key. */
	label: string;
	curve: CurveType;
	/** The path runs along y. */
	swap: boolean;
	area: boolean;
	/**
	 * An area whose slots are a stack, in slot order (MergeVariant.seam):
	 * a band one side has not opens from, or closes onto, its seam. Asked at
	 * each start.
	 */
	seam?(): boolean;
	colour: boolean;
	faceted: boolean;
	/** The band axis's clock to adopt, or null to own one. Asked each frame. */
	clockHost(): ClockHost | null;
	affectedCharts(): string[];
	/** The value axis's scale, for the pixel-space resolve. Asked each frame. */
	valueScale(): ChannelScale | null;
	/**
	 * The samples have arrived: the renderer is to draw its rows again.
	 *
	 * Called from INSIDE the frame's compute work (a dispatch), ahead of that
	 * frame's render passes, as `MorphedChannels.whenLanding` is. So it must
	 * not change what that frame draws: the owner notes it and switches its
	 * renderer back in the next frame's flush, and does not read `running` or
	 * `sampleCount` while the landing frame is still drawing.
	 */
	onLand?(): void;
}

/**
 * The channels' bindings: the two edges, and where each sample is along the
 * dim (a stretch past the other side's extent opens out of, or closes onto,
 * an end: PathTransitionShader's merge). Names for this file only.
 */
const A = 0;
const B = 1;
const D = 2;

const STORAGE = () => GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;

export class PathTransition implements MorphWork {
	#device: GPUDevice;
	#host: MorphHost;
	#label: string;
	#options: PathTransitionOptions;
	#channels: MorphedChannels;
	#registered = false;
	#destroyed = false;

	/** 'idle': the rows are drawn. 'armed': the old side is extracted. 'running': the samples are drawn. */
	#state: 'idle' | 'armed' | 'running' = 'idle';
	#plan: TransitionPlan | null = null;
	/** The old side `arm` extracted: how it was drawn, for the start that follows. */
	#armed: { valueScale: PathScale; tween: { segment: number; f: number } } | null = null;

	// Sized by the plan: vertices `slots · stride`, samples twice that.
	#oldVertices: GPUBuffer | null = null;
	#newVertices: GPUBuffer | null = null;
	#sampleColour: GPUBuffer | null = null;
	#sampleSeries: GPUBuffer | null = null;
	#sampleFacet: GPUBuffer | null = null;
	#slotSeries: GPUBuffer | null = null;
	#slotMap: GPUBuffer | null = null;
	#sized = { slots: 0, stride: 0 };
	/**
	 * The plan the samples ON SCREEN were made with: a restart packs from its
	 * strides. Set when a start's kernels have run (`dispatch`), not when it is
	 * asked for: until then the buffers hold the transition before, or nothing.
	 */
	#drawnPlan: TransitionPlan | null = null;

	#extractOldParams: GPUBuffer;
	#extractNewParams: GPUBuffer;
	#mergeParams: GPUBuffer;
	#packParams: GPUBuffer;
	#extractBytes = new ArrayBuffer(EXTRACT_PARAMS_BYTES);
	#mergeBytes = new ArrayBuffer(MERGE_PARAMS_BYTES);
	#packBytes = new ArrayBuffer(PACK_PARAMS_BYTES);
	/** Each sample's series and facet, written when a transition starts. Grown, never shrunk. */
	#scratch = new Float32Array(0);

	// What the next dispatch runs, set by `arm` and `start`.
	#oldPending: { pipeline: GPUComputePipeline; group: GPUBindGroup; slots: number } | null = null;
	#startPending: {
		pack: { pipeline: GPUComputePipeline; group: GPUBindGroup } | null;
		extract: { pipeline: GPUComputePipeline; group: GPUBindGroup };
		/** Merge's two dispatches: the samples' dims and colour, then their values. */
		merge: { pipeline: GPUComputePipeline; group: GPUBindGroup }[];
		slots: number;
		/** The plan these kernels write the samples with: the drawn plan once they have run. */
		plan: TransitionPlan;
	} | null = null;
	#channelsStaged = false;

	constructor(options: PathTransitionOptions) {
		this.#options = options;
		this.#device = options.device;
		this.#host = options.host;
		this.#label = options.label;
		const uniform = (bytes: number, role: string) =>
			this.#device.createBuffer({
				size: bytes,
				usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
				label: `${this.#label}-${role}-params`
			});
		this.#extractOldParams = uniform(EXTRACT_PARAMS_BYTES, 'extract-old');
		this.#extractNewParams = uniform(EXTRACT_PARAMS_BYTES, 'extract-new');
		this.#mergeParams = uniform(MERGE_PARAMS_BYTES, 'merge');
		this.#packParams = uniform(PACK_PARAMS_BYTES, 'pack');
		// The channels resolve; this object is the work the coordinator runs.
		const inner: MorphHost = {
			registerMorphWork: () => {},
			removeMorphWork: () => {},
			retire: (buffer) => this.#host.retire(buffer),
			addAnimatedSource: (source) => this.#host.addAnimatedSource(source),
			removeAnimatedSource: (source) => this.#host.removeAnimatedSource(source)
		};
		this.#channels = new MorphedChannels({
			device: this.#device,
			host: inner,
			label: `${this.#label}-samples`,
			clockHost: options.clockHost,
			affectedCharts: options.affectedCharts,
			// The edges are on the value scale; a place along the dim is on none.
			scaleFor: (binding) => (binding === D ? null : options.valueScale())
		});
	}

	/** Whether the samples are what is drawn. */
	get running(): boolean {
		return this.#state === 'running';
	}

	/** Whether an old side is extracted and waits for its new one. */
	get armed(): boolean {
		return this.#state === 'armed';
	}

	/**
	 * Whether `arm`'s extract has RUN: the old side is in this object's own
	 * buffer, and the rows it read may be written over. False between `arm`
	 * and the frame that dispatches it (a frame skipped for back-pressure
	 * comes in between): writing the new rows then would have them extracted
	 * as the old side.
	 */
	get armedAndExtracted(): boolean {
		return this.#state === 'armed' && this.#oldPending === null;
	}

	/** The samples drawn while it runs: `slots · stride · 2`, NaN-tailed per slot. */
	get sampleCount(): number {
		const plan = this.#drawnPlan;
		return plan ? plan.slotSeries.length * plan.facets * plan.stride * 2 : 0;
	}

	/** The plan of the samples on screen, for the stride of a restart (`planStride`). */
	get drawnPlan(): TransitionPlan | null {
		return this.#drawnPlan;
	}

	// The columns a renderer binds while a transition runs.
	/** Each sample's place along the dim, as resolved this frame. */
	get dim(): GPUBuffer | null {
		return this.#channels.resolved(D) ?? null;
	}
	get colour(): GPUBuffer | null {
		return this.#sampleColour;
	}
	get series(): GPUBuffer | null {
		return this.#sampleSeries;
	}
	get facet(): GPUBuffer | null {
		return this.#sampleFacet;
	}
	/** The line's value, or the area's top edge, as resolved this frame. */
	get resolvedA(): GPUBuffer | null {
		return this.#channels.resolved(A) ?? null;
	}
	get resolvedB(): GPUBuffer | null {
		return this.#options.area ? (this.#channels.resolved(B) ?? null) : null;
	}

	#variant(side: PathSide): ExtractVariant {
		const o = this.#options;
		return {
			curve: o.curve,
			swap: o.swap,
			dimKind: side.dimScale.kind,
			valueKind: side.valueScale.kind,
			layout: side.layout.kind,
			area: o.area,
			colour: o.colour,
			faceted: o.faceted
		};
	}

	/**
	 * Registered again at every arm and start, which puts this work LAST in
	 * the frame's morphs: the new side is extracted from the renderer's
	 * buffers, and where one of them is a channel the renderer's own morph
	 * resolves (a grid's value), that resolve must run first.
	 */
	#register(): void {
		this.#registered = true;
		this.#host.registerMorphWork(this.#label, this, this.#options.affectedCharts);
	}

	/**
	 * The buffers a plan needs. One it outgrows is retired, not destroyed: a
	 * restart's pack reads the samples on screen in the frame that replaces
	 * them. Returns the sample columns as they were before, for that pack.
	 */
	#size(plan: TransitionPlan): { colour: GPUBuffer | null } {
		const slots = plan.slotSeries.length * plan.facets;
		const before = { colour: this.#sampleColour };
		const make = (floats: number, role: string) =>
			this.#device.createBuffer({
				size: Math.max(16, floats * 4),
				usage: STORAGE(),
				label: `${this.#label}-${role}`
			});
		const vertices = slots * plan.stride * VERTEX_FLOATS;
		const samples = slots * plan.stride * 2;
		const grow = (buffer: GPUBuffer | null, floats: number, role: string): GPUBuffer => {
			if (buffer && buffer.size >= floats * 4) return buffer;
			if (buffer) this.#host.retire(buffer);
			return make(grownBytes(floats * 4, this.#device) / 4, role);
		};
		this.#oldVertices = grow(this.#oldVertices, vertices, 'old');
		this.#newVertices = grow(this.#newVertices, vertices, 'new');
		this.#sampleColour = grow(this.#sampleColour, samples, 'colour');
		this.#sampleSeries = grow(this.#sampleSeries, samples, 'series');
		this.#sampleFacet = grow(this.#sampleFacet, samples, 'facet');
		this.#slotSeries = grow(this.#slotSeries, plan.slotSeries.length, 'slot-series');
		this.#slotMap = grow(this.#slotMap, slots, 'slot-map');
		this.#sized = { slots, stride: plan.stride };
		return before;
	}

	#extract(
		side: PathSide,
		plan: TransitionPlan,
		params: GPUBuffer,
		out: GPUBuffer
	): { pipeline: GPUComputePipeline; group: GPUBindGroup } {
		const variant = this.#variant(side);
		const { pipeline, layout } = extractPipelineFor(this.#device, variant);
		packExtractParams(
			{
				pointCount: side.count,
				seriesSlots: plan.slotSeries.length,
				facets: plan.facets,
				stride: plan.stride,
				layout: side.layout,
				segCap: plan.segCap,
				dimScale: side.dimScale,
				valueScale: side.valueScale
			},
			this.#extractBytes
		);
		this.#device.queue.writeBuffer(params, 0, this.#extractBytes);
		const E = EXTRACT_BINDINGS;
		const entries: GPUBindGroupEntry[] = [
			{ binding: E.PARAMS, resource: { buffer: params } },
			{ binding: E.OUT, resource: { buffer: out } },
			{ binding: E.SLOT_SERIES, resource: { buffer: this.#slotSeries! } },
			{ binding: E.DIM, resource: { buffer: side.dim } },
			{ binding: E.A, resource: { buffer: side.a } },
			{ binding: E.SERIES, resource: { buffer: side.series } }
		];
		if (variant.area) entries.push({ binding: E.B, resource: { buffer: side.b! } });
		if (variant.colour) entries.push({ binding: E.COLOUR, resource: { buffer: side.colour! } });
		if (variant.faceted && variant.layout === 'runs') {
			entries.push({ binding: E.FACET, resource: { buffer: side.facet! } });
		}
		return { pipeline, group: this.#device.createBindGroup({ layout, entries }) };
	}

	/**
	 * From rest, one frame before the new rows are written: extract the side
	 * on screen. `plan` is the transition's, decided with the new side's point
	 * count, which is known before its rows are on the GPU.
	 */
	arm(old: PathSide, plan: TransitionPlan): void {
		if (this.#destroyed) return;
		this.#note(false, `arm: ${old.count} rows, ${plan.slotSeries.length} series`);
		this.#plan = plan;
		this.#size(plan);
		this.#device.queue.writeBuffer(this.#slotSeries!, 0, Float32Array.from(plan.slotSeries));
		this.#oldPending = {
			...this.#extract(old, plan, this.#extractOldParams, this.#oldVertices!),
			slots: this.#sized.slots
		};
		this.#armed = { valueScale: old.valueScale, tween: old.tween ?? { segment: -1, f: 0 } };
		this.#startPending = null;
		this.#state = 'armed';
		this.#register();
	}

	/**
	 * The new rows are on the GPU: extract them, merge, and set the samples
	 * travelling.
	 *
	 * After `arm`, with its plan (`plan` left out). Or while a transition
	 * runs, with a new plan: the old side is then the samples on screen,
	 * packed; `drawn` says what they were last drawn under (the value scale
	 * and its tween, as the frame before drew them), and `slotMap` the slot of
	 * the running transition each new slot continues, or NO_SLOT.
	 */
	start(
		next: PathSide,
		restart?: {
			plan: TransitionPlan;
			drawn: { valueScale: PathScale; tween?: { segment: number; f: number } };
			slotMap: readonly number[];
		}
	): void {
		if (this.#destroyed) return;
		// A start whose kernels have not run yet: the samples it was to make are
		// not on screen, so there is nothing for this one to continue from, and
		// the buffers a pack would read hold the transition before, or nothing.
		// It snaps: the rows are drawn, with whatever was written to them last.
		if (this.#startPending) {
			this.#note(true, 'start snapped: the last start had not run');
			this.land();
			return;
		}
		const device = this.#device;
		const area = this.#options.area;
		const scales = { dimC: next.dimScale.p[3], valueC: next.valueScale.p[3] };
		let pack: { pipeline: GPUComputePipeline; group: GPUBindGroup } | null = null;
		let from: { params: ArrayLike<number>; segment: number; f: number };
		/** The value scale the old side was drawn under: what `from` is measured in. */
		let oldScale: PathScale;
		let plan: TransitionPlan;

		if (restart && this.#state === 'running' && this.#drawnPlan) {
			plan = restart.plan;
			const inStride = this.#drawnPlan.stride * 2;
			// The samples on screen, before anything below replaces a buffer.
			const resolvedA = this.#channels.resolved(A)!;
			const resolvedB = area ? this.#channels.resolved(B)! : null;
			const resolvedDim = this.#channels.resolved(D)!;
			const before = this.#size(plan);
			device.queue.writeBuffer(this.#slotSeries!, 0, Float32Array.from(plan.slotSeries));
			device.queue.writeBuffer(this.#slotMap!, 0, Uint32Array.from(restart.slotMap));
			const variant = {
				dimKind: next.dimScale.kind,
				valueKind: next.valueScale.kind,
				area
			};
			const { pipeline, layout } = packPipelineFor(device, variant);
			packPackParams(
				{ slots: this.#sized.slots, inStride, outStride: plan.stride, ...scales },
				this.#packBytes
			);
			device.queue.writeBuffer(this.#packParams, 0, this.#packBytes);
			const P = PACK_BINDINGS;
			const entries: GPUBindGroupEntry[] = [
				{ binding: P.PARAMS, resource: { buffer: this.#packParams } },
				{ binding: P.OUT, resource: { buffer: this.#oldVertices! } },
				{ binding: P.SLOT_MAP, resource: { buffer: this.#slotMap! } },
				{ binding: P.DIM, resource: { buffer: resolvedDim } },
				{ binding: P.A, resource: { buffer: resolvedA } },
				{ binding: P.COLOUR, resource: { buffer: before.colour! } }
			];
			if (area) entries.push({ binding: P.B, resource: { buffer: resolvedB! } });
			pack = { pipeline, group: device.createBindGroup({ layout, entries }) };
			const tween = restart.drawn.tween ?? { segment: -1, f: 0 };
			from = { params: restart.drawn.valueScale.p, segment: tween.segment, f: tween.f };
			oldScale = restart.drawn.valueScale;
			// An old side armed and never started is dropped: this one replaces it.
			this.#oldPending = null;
		} else if (this.#state === 'armed' && this.#plan && this.#armed) {
			plan = this.#plan;
			from = {
				params: this.#armed.valueScale.p,
				segment: this.#armed.tween.segment,
				f: this.#armed.tween.f
			};
			oldScale = this.#armed.valueScale;
		} else {
			// Neither armed nor running: nothing to travel from.
			return;
		}

		const slots = plan.slotSeries.length * plan.facets;
		const samples = slots * plan.stride * 2;
		const extract = this.#extract(next, plan, this.#extractNewParams, this.#newVertices!);

		// The channels: their `from` and `to` are what merge writes.
		this.#channels.writeFilled(samples, area ? [A, B, D] : [A, D], from);

		const mergeVariant = {
			dimKind: next.dimScale.kind,
			valueKind: next.valueScale.kind,
			area,
			seam: area && (this.#options.seam?.() ?? false)
		};
		const mergeDims = mergePipelineFor(device, mergeVariant, 'dims');
		const mergeValues = mergePipelineFor(device, mergeVariant, 'values');
		packMergeParams(
			{
				slots,
				stride: plan.stride,
				// A seam is looked for inside a facet's slots.
				seriesSlots: plan.slotSeries.length,
				...scales,
				// Each side's own domain: an end only one side has is the same
				// place on screen under the other's.
				oldValue: [oldScale.p[0], oldScale.p[2]],
				newValue: [next.valueScale.p[0], next.valueScale.p[2]]
			},
			this.#mergeBytes
		);
		device.queue.writeBuffer(this.#mergeParams, 0, this.#mergeBytes);
		const M = MERGE_BINDINGS;
		const sides: GPUBindGroupEntry[] = [
			{ binding: M.PARAMS, resource: { buffer: this.#mergeParams } },
			{ binding: M.OLD, resource: { buffer: this.#oldVertices! } },
			{ binding: M.NEW, resource: { buffer: this.#newVertices! } }
		];
		const dimEntries: GPUBindGroupEntry[] = [
			...sides,
			{ binding: M.FROM_DIM, resource: { buffer: this.#channels.fromBuffer(D)! } },
			{ binding: M.TO_DIM, resource: { buffer: this.#channels.toBuffer(D)! } },
			{ binding: M.COLOUR, resource: { buffer: this.#sampleColour! } }
		];
		const valueEntries: GPUBindGroupEntry[] = [
			...sides,
			{ binding: M.FROM_A, resource: { buffer: this.#channels.fromBuffer(A)! } },
			{ binding: M.TO_A, resource: { buffer: this.#channels.toBuffer(A)! } }
		];
		if (area) {
			valueEntries.push(
				{ binding: M.FROM_B, resource: { buffer: this.#channels.fromBuffer(B)! } },
				{ binding: M.TO_B, resource: { buffer: this.#channels.toBuffer(B)! } }
			);
		}

		// Each sample's series and facet: its slot's, so the renderer draws the
		// samples as runs. Bounded by the budget, never by the rows.
		if (this.#scratch.length < samples) this.#scratch = new Float32Array(samples);
		const scratch = this.#scratch;
		const perSlot = plan.stride * 2;
		const seriesSlots = plan.slotSeries.length;
		for (let slot = 0; slot < slots; slot++) {
			scratch.fill(plan.slotSeries[slot % seriesSlots], slot * perSlot, (slot + 1) * perSlot);
		}
		device.queue.writeBuffer(this.#sampleSeries!, 0, scratch, 0, samples);
		for (let slot = 0; slot < slots; slot++) {
			const facet = Math.floor(slot / seriesSlots);
			scratch.fill(plan.facetIds?.[facet] ?? facet, slot * perSlot, (slot + 1) * perSlot);
		}
		device.queue.writeBuffer(this.#sampleFacet!, 0, scratch, 0, samples);

		this.#startPending = {
			pack,
			extract,
			merge: [
				{
					pipeline: mergeDims.pipeline,
					group: device.createBindGroup({ layout: mergeDims.layout, entries: dimEntries })
				},
				{
					pipeline: mergeValues.pipeline,
					group: device.createBindGroup({ layout: mergeValues.layout, entries: valueEntries })
				}
			],
			slots,
			plan
		};
		this.#note(
			false,
			`${restart ? 'restart' : 'start'}: ${next.count} rows, ${plan.slotSeries.length} series`
		);
		this.#plan = plan;
		this.#armed = null;
		this.#state = 'running';
		this.#channels.whenLanding(() => this.#landed());
		this.#register();
	}

	/** Give up an armed old side: the commit it waited for did not come to a transition. */
	disarm(): void {
		if (this.#state !== 'armed') return;
		this.#note(true, 'disarm');
		this.#oldPending = null;
		this.#armed = null;
		this.#state = 'idle';
	}

	/** Stop drawing the samples at once: the renderer draws its rows. */
	land(): void {
		if (this.#state === 'idle') return;
		this.#note(true, `land at once (${this.#state})`);
		this.#oldPending = null;
		this.#startPending = null;
		this.#armed = null;
		this.#channels.whenLanding(null);
		const was = this.#state;
		this.#state = 'idle';
		this.#drawnPlan = null;
		if (was === 'running') this.#options.onLand?.();
	}

	#landed(): void {
		if (this.#state !== 'running') return;
		this.#note(false, 'landed');
		this.#state = 'idle';
		this.#drawnPlan = null;
		this.#options.onLand?.();
	}

	/** The transition log's record of a step (transition-log): free while nothing observes. */
	#note(snap: boolean, detail: string): void {
		if (!transitionsObserved()) return;
		noteTransition('path', snap, () => this.#options.affectedCharts(), this.#label, detail);
	}

	prepare(encoder: GPUCommandEncoder): boolean {
		if (this.#destroyed) return false;
		const kernels = this.#oldPending !== null || this.#startPending !== null;
		// The channels have work only once samples exist: a frame that only arms
		// leaves them alone.
		this.#channelsStaged =
			(this.#state === 'running' || this.#startPending !== null) && this.#channels.prepare(encoder);
		return kernels || this.#channelsStaged;
	}

	dispatch(pass: GPUComputePassEncoder): void {
		const old = this.#oldPending;
		if (old) {
			this.#oldPending = null;
			pass.setPipeline(old.pipeline);
			pass.setBindGroup(0, old.group);
			pass.dispatchWorkgroups(old.slots);
		}
		const start = this.#startPending;
		if (start) {
			this.#startPending = null;
			// The old side from the samples on screen, before merge overwrites them.
			if (start.pack) {
				pass.setPipeline(start.pack.pipeline);
				pass.setBindGroup(0, start.pack.group);
				pass.dispatchWorkgroups(start.slots);
			}
			pass.setPipeline(start.extract.pipeline);
			pass.setBindGroup(0, start.extract.group);
			pass.dispatchWorkgroups(start.slots);
			for (const merge of start.merge) {
				pass.setPipeline(merge.pipeline);
				pass.setBindGroup(0, merge.group);
				pass.dispatchWorkgroups(start.slots);
			}
			// The samples are these now.
			this.#drawnPlan = start.plan;
		}
		// The resolve, after what wrote its two ends.
		if (this.#channelsStaged) {
			this.#channelsStaged = false;
			this.#channels.dispatch(pass);
		}
	}

	destroy(): void {
		if (this.#destroyed) return;
		this.#destroyed = true;
		if (this.#registered) this.#host.removeMorphWork(this.#label);
		this.#registered = false;
		this.#oldPending = null;
		this.#startPending = null;
		this.#state = 'idle';
		this.#channels.destroy();
		// Retired: a frame already encoding may read them.
		const buffers = [
			this.#oldVertices,
			this.#newVertices,
			this.#sampleColour,
			this.#sampleSeries,
			this.#sampleFacet,
			this.#slotSeries,
			this.#slotMap,
			this.#extractOldParams,
			this.#extractNewParams,
			this.#mergeParams,
			this.#packParams
		];
		for (const buffer of buffers) if (buffer) this.#host.retire(buffer);
	}
}

export { NO_SLOT };
