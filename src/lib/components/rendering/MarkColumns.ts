import type { BaseGPURenderer, RendererCommit } from './BaseGPURenderer.svelte';
import type { ChannelScale, ClockHost, MorphHost } from '$lib/gpu/MorphedChannels';
import {
	PathTransition,
	planStride,
	type PathSide,
	type TransitionPlan
} from '$lib/gpu/PathTransition';
import { NO_SLOT, type ExtractLayout, type PathScale } from '$lib/gpu/PathTransitionShader';
import type { RowLayout } from '$lib/components/marks/lifecycle/row-layout';
import type { CurveType } from '$lib/types';

/**
 * A path mark's columns, as its renderer draws them: its own rows at rest, a
 * transition's samples while its shape travels (PathTransition).
 *
 * The driver hands every commit here, not to its renderer. Most go straight
 * through. One that MOVES THE ROWS (a rebin, a moved window: the rows of the
 * new result are not the rows on screen) is resampled instead:
 *
 *   frame N    the commit is kept. The old side is extracted from the rows on
 *              screen, which the commit has not touched.
 *   frame N+1  the commit is applied (its rows written straight through, no
 *              hold and no remap of the renderer's own), the new side is
 *              extracted, the two merged, and the renderer draws the samples.
 *   …          the samples travel; when they arrive it draws its rows again.
 *
 * One frame's wait, and only from rest: a commit that arrives while a
 * transition runs starts the next one in its own frame, from the samples on
 * screen. That wait is what makes a second submit, a second copy of the rows
 * or a buffer per transition unnecessary: a `queue.writeBuffer` takes effect
 * before anything the frame encodes, so the old rows can only be read in a
 * frame that does not write them.
 *
 * This is what the coordinator flushes for the mark while a commit is kept:
 * a staged writer, as a renderer is.
 */

/** What the coordinator is to a mark's columns: morph work, staged writes, a redraw. */
export interface MarkColumnsHost extends MorphHost {
	stageWrites(writer: { flush(): void; flushCharts(): readonly string[] }): void;
	unstageWrites(writer: { flush(): void; flushCharts(): readonly string[] }): void;
	invalidateChart(chartId: string): void;
}

/** The scales a side is drawn under, now. */
export interface DrawnScales {
	dim: PathScale;
	value: PathScale;
	/** The value scale's tween, if one runs: its segment and progress. */
	tween: { segment: number; f: number } | null;
}

/**
 * Rows as they are DRAWN when that is not from the renderer's own buffers: a
 * decimator's output. Runs, to be read up to `count`.
 */
export interface DrawnRows {
	dim: GPUBuffer;
	value: GPUBuffer;
	series: GPUBuffer;
	colour: GPUBuffer;
	count: number;
}

/** What the driver says of the rows a commit carries. */
export interface CommitRows {
	count: number;
	/** A grid, or runs: in one facet, or in `facets` read from the rows' facet column. */
	layout: RowLayout;
	/**
	 * The series the rows may have: a grid's `series` ids in row order; for
	 * runs every id of the series' domain, from the scale, never the rows.
	 */
	seriesIds: readonly number[];
	/**
	 * Where each (facet, series) of a grid has values, when the mark says (a
	 * stack's bands): its first and last bin with one, each plus one, 0 and 0
	 * for none (path-store's `gridExtents`). A series a topN left out is
	 * padded as a gap in every bin under the same id, and a share of an empty
	 * total is a gap at a band's end: neither the ids nor the count say the
	 * shape changed. Left out: taken not to have.
	 */
	extents?: Uint32Array;
	/**
	 * Runs: the most rows a series has, or a bound on it (the row count). A
	 * grid's is its bins. Asked in the frame, where a decimator's mode is the
	 * one it draws in.
	 */
	points?(): number;
	/**
	 * Runs a decimator draws: its output for these rows, asked in the frame,
	 * before the decimator's work; null when it cannot be read (the decimator
	 * is gone, or has no mode yet), and the transition snaps. Left out: the
	 * renderer's own buffers are what is drawn.
	 */
	drawn?(): DrawnRows | null;
	/**
	 * Runs in a faceted chart: how many facet ids the rows' facet column may
	 * hold (the facet scale's id span), the same for every result. Left out:
	 * one facet. A grid's is its layout's.
	 */
	facets?: number;
	/** A faceted grid's facet ids, in the order its rows have them (TransitionPlan.facetIds). */
	facetIds?: readonly number[];
	/** The rows are not the rows of the result before (the rebin source's word). */
	rowsMoved: boolean;
	/** The result lands at once (a catch-up): nothing travels. */
	lands: boolean;
}

export interface MarkColumnsOptions {
	device: GPUDevice;
	host: MarkColumnsHost;
	/** Unique per mark. */
	label: string;
	renderer(): BaseGPURenderer | null;
	/** The charts the mark is drawn in: a held array. */
	charts(): string[];
	curve: CurveType;
	/** The path runs along y. */
	swap: boolean;
	faceted: boolean;
	/** Two edges (an area: `value` its top, `bottom` its bottom), or a line's one. */
	area?: boolean;
	/**
	 * An area whose series are a stack, in series order: a band that comes or
	 * goes opens from, or closes onto, its seam (PathTransition's `seam`).
	 */
	seam?(): boolean;
	/** The renderer's bindings for each column, and for its uniform. */
	bindings: {
		dim: number;
		/** A line's value, or an area's top edge. */
		value: number;
		/** An area's bottom edge. */
		bottom?: number;
		series: number;
		colour: number;
		facet: number;
		constants: number;
	};
	clockHost(): ClockHost | null;
	valueScale(): ChannelScale | null;
	/**
	 * The scales as drawn now, each domain counted from the origin given for
	 * its axis (the commit's), or null when a path cannot be resampled under
	 * them (a band axis).
	 */
	scales(originX: number, originY: number): DrawnScales | null;
	/** The driver's uniform for `count` samples drawn as runs. A new array. */
	constantsFor(uniform: Uint8Array, count: number): Uint8Array;
	/**
	 * Told once after each commit, when its rows are at rest as far as this
	 * store goes: nothing kept for a later frame, no old side armed, no samples
	 * travelling. However the commit got there: its transition landed, it was
	 * landed at once, or it was handed straight to the renderer.
	 *
	 * A commit handed on to FOLD in the renderer (a grid's rows that
	 * correspond) is at rest here at once, though the renderer still carries
	 * its values to their new ones: that travel is the renderer's own, and this
	 * store does not see it land.
	 */
	onRest?(): void;
}

export type ColumnName = keyof MarkColumnsOptions['bindings'];

/**
 * A renderer that draws from this mark's columns and is not the one that
 * owns them: an area's outline. Its commits carry no rows, only the count
 * and the uniform that describe the rows it reads, so they must reach the
 * GPU when the mark's own rows do, never a frame ahead of them.
 */
type Follower = BaseGPURenderer;

/** The rows a commit carried, as they matter to the next one. */
interface Rows {
	count: number;
	layout: ExtractLayout;
	facets: number;
	facetIds?: readonly number[];
	seriesIds: readonly number[];
	extents?: Uint32Array;
	/** The most rows a slot has, or a bound on it. */
	points(): number;
	drawn?: () => DrawnRows | null;
	commit: RendererCommit;
}

/** What a driver said, as rows a transition can read; null for what it cannot. */
function rowsOf(said: CommitRows | null, commit: RendererCommit): Rows | null {
	if (!said) return null;
	const { layout } = said;
	if (layout.kind === 'grid') {
		const bins = layout.bins;
		return {
			count: said.count,
			layout: { kind: 'grid', bins, series: layout.series },
			facets: layout.facets,
			facetIds: said.facetIds,
			seriesIds: said.seriesIds,
			extents: said.extents,
			points: () => bins,
			commit
		};
	}
	if (layout.kind !== 'runs' || !said.points) return null;
	return {
		count: said.count,
		layout: RUNS_LAYOUT,
		facets: said.facets ?? 1,
		seriesIds: said.seriesIds,
		points: said.points,
		drawn: said.drawn,
		commit
	};
}
const RUNS_LAYOUT: ExtractLayout = { kind: 'runs' };

/** Whether two results' rows are of the same facets in the same order: a shape travels within its own. */
function sameFacets(
	a: { facets: number; facetIds?: readonly number[] },
	b: { facets: number; facetIds?: readonly number[] }
): boolean {
	if (a.facets !== b.facets) return false;
	if (a.facetIds === b.facetIds) return true;
	for (let f = 0; f < a.facets; f++) {
		if ((a.facetIds?.[f] ?? f) !== (b.facetIds?.[f] ?? f)) return false;
	}
	return true;
}

/** Whether two commits carry the same rows: the same arrays, column for column. */
function sameRows(a: RendererCommit, b: RendererCommit): boolean {
	if (a.columns.length !== b.columns.length) return false;
	for (let i = 0; i < a.columns.length; i++) {
		if (a.columns[i][0] !== b.columns[i][0] || a.columns[i][1] !== b.columns[i][1]) return false;
	}
	const am = a.morphed;
	const bm = b.morphed;
	if (!am || !bm) return am === bm;
	if (am.bandIds !== bm.bandIds || am.channels.length !== bm.channels.length) return false;
	for (let i = 0; i < am.channels.length; i++) {
		if (am.channels[i][1] !== bm.channels[i][1]) return false;
	}
	return true;
}

/**
 * Whether two results have the same series, each with values over the same
 * bins: when not, a series came or went, or one begins or ends elsewhere,
 * and rows that otherwise correspond are not the same shape.
 */
function sameShape(a: Rows, b: Rows): boolean {
	if (a.seriesIds !== b.seriesIds) {
		if (a.seriesIds.length !== b.seriesIds.length) return false;
		for (let i = 0; i < a.seriesIds.length; i++) {
			if (a.seriesIds[i] !== b.seriesIds[i]) return false;
		}
	}
	const pa = a.extents;
	const pb = b.extents;
	if (!pa || !pb) return pa === pb;
	if (pa.length !== pb.length) return false;
	for (let i = 0; i < pa.length; i++) if (pa[i] !== pb[i]) return false;
	return true;
}

/** Series ids as slots: ascending, so the NULL series (−1) is slot 0. */
function slotsOf(a: readonly number[], b: readonly number[]): number[] {
	return [...new Set([...a, ...b])].sort((x, y) => x - y);
}

export class MarkColumns {
	#options: MarkColumnsOptions;
	#transition: PathTransition;
	#destroyed = false;

	/** The rows the renderer holds: the last commit applied to it. */
	#rows: Rows | null = null;
	/** A commit kept for a later frame, with its rows. */
	#pending: { commit: RendererCommit; rows: Rows } | null = null;
	/** The plan the old side was extracted with (`arm`). */
	#armedPlan: TransitionPlan | null = null;
	#staged = false;
	/** The followers' commits not yet applied: the latest of each. */
	#followers = new Map<Follower, RendererCommit>();

	/** The samples' own uniform: the mark's style, the samples' count, runs. */
	#constants: GPUBuffer | null = null;

	constructor(options: MarkColumnsOptions) {
		this.#options = options;
		this.#transition = new PathTransition({
			device: options.device,
			host: options.host,
			label: `${options.label}-transition`,
			curve: options.curve,
			swap: options.swap,
			area: options.area ?? false,
			seam: options.seam,
			colour: true,
			faceted: options.faceted,
			clockHost: options.clockHost,
			affectedCharts: options.charts,
			valueScale: options.valueScale,
			// What is drawn is asked at each draw (`buffer`, `count`), and at its
			// landing a transition's samples are its rows: only the rest to say.
			onLand: () => this.#sayRest()
		});
	}

	/** Whether the samples are what the renderer draws. */
	get drawing(): boolean {
		return this.#transition.running && this.#transition.sampleCount > 0;
	}

	/** How many instances to draw while `drawing`. */
	get count(): number {
		return this.#transition.sampleCount;
	}

	/**
	 * The buffer for a column while the samples are drawn, or undefined: the
	 * renderer's own is then the one to bind. Asked at each draw.
	 */
	buffer(name: ColumnName): GPUBuffer | undefined {
		if (!this.drawing) return undefined;
		const t = this.#transition;
		switch (name) {
			case 'dim':
				return t.dim ?? undefined;
			case 'value':
				return t.resolvedA ?? undefined;
			case 'bottom':
				return t.resolvedB ?? undefined;
			case 'series':
				return t.series ?? undefined;
			case 'colour':
				return t.colour ?? undefined;
			case 'facet':
				return t.facet ?? undefined;
			case 'constants':
				return this.#constants ?? undefined;
		}
	}

	/**
	 * The rows the renderer holds, as many as its last commit said: what a
	 * decimator reads this frame. A commit kept for a later frame is not in
	 * the buffers yet, and its count is not theirs. Null when nothing said.
	 */
	get rowCount(): number | null {
		return this.#rows?.count ?? null;
	}

	/**
	 * A commit from the driver, with what it says of its rows; null for a
	 * commit that cannot be resampled (a refused layout, runs a decimator
	 * draws faceted).
	 */
	commit(commit: RendererCommit, said: CommitRows | null): void {
		if (this.#destroyed) return;
		const renderer = this.#options.renderer();
		if (!renderer) return;
		this.#restOwed = true;
		this.#commit(renderer, commit, said);
		this.#sayRest();
	}

	/** The origins the last commit's positions were made for (RendererCommit.originX, originY). */
	#originX = 0;
	#originY = 0;

	/** A commit arrived whose rest has not been said (MarkColumnsOptions.onRest). */
	#restOwed = false;

	/** Say the rest of the last commit, once, if this store holds nothing of it any more. */
	#sayRest(): void {
		if (!this.#restOwed || this.#destroyed) return;
		const t = this.#transition;
		if (this.#pending !== null || t.running || t.armed) return;
		this.#restOwed = false;
		this.#options.onRest?.();
	}

	#commit(renderer: BaseGPURenderer, commit: RendererCommit, said: CommitRows | null): void {
		const rows = rowsOf(said, commit);
		const last = this.#rows;
		// Positions counted from another origin than the last commit's on
		// either axis (RendererCommit.originX, originY) land. Keep it: a path
		// transition's extract writes each side's dims through that side's own
		// scale and its merge mixes them as values, so two origins would mix
		// offsets from both.
		const originX = commit.originX ?? 0;
		const originY = commit.originY ?? 0;
		const rewritten = originX !== this.#originX || originY !== this.#originY;
		this.#originX = originX;
		this.#originY = originY;
		const eligible =
			rows !== null &&
			!said!.lands &&
			!rewritten &&
			this.#options.scales(originX, originY) !== null;
		// Another shape than the rows on screen: resampled below, or landed.
		const reshaped =
			rows !== null &&
			last !== null &&
			(said!.rowsMoved || !sameShape(last, rows)) &&
			!sameRows(last.commit, commit);

		if (this.#transition.running) {
			// The same rows again (a style changed): the samples keep travelling,
			// in the new style. Not for a new origin: the samples were taken at
			// the old one. It lands, below.
			if (!rewritten && last && sameRows(last.commit, commit)) {
				this.#pending = null;
				renderer.commit(commit);
				this.#rows = rows ? { ...rows } : last;
				this.#writeConstants(commit);
				return;
			}
			// Any other rows: the shape on screen travels on to them, from where
			// it is. In the flush, where this frame's kernels are set up.
			if (eligible && last && sameFacets(rows!, last)) {
				this.#keep(commit, rows!);
				return;
			}
			this.#transition.land();
			this.#through(renderer, commit, rows, reshaped);
			return;
		}

		// At rest (or armed): only rows that moved are resampled, and rows
		// among which a series came or went, or begins or ends at another bin
		// (a fold has nowhere to bring a value from, or to take one to). Rows
		// that correspond fold, as they always have, in the renderer.
		// And not the rows already on screen: the rebin source answers per data
		// version, so a style changed after a rebin comes with "moved" still.
		if (eligible && reshaped && sameFacets(rows!, last!)) {
			if (this.#transition.armed && !this.#fits(last, rows!)) {
				// The old side was extracted for a smaller plan. Its rows are
				// still untouched: it is extracted again.
				this.#transition.disarm();
				this.#armedPlan = null;
			}
			this.#keep(commit, rows!);
			return;
		}
		if (this.#transition.armed) {
			this.#transition.disarm();
			this.#armedPlan = null;
		}
		this.#through(renderer, commit, rows, reshaped);
	}

	/**
	 * A commit from a renderer that draws this mark's columns (an outline):
	 * applied in this store's flush, in the frame the mark's own rows are
	 * written, and kept while those are (the frame the old side is read in).
	 * At the flush, not here, so it does not matter which of the two drivers'
	 * effects ran first.
	 */
	commitFollower(follower: BaseGPURenderer, commit: RendererCommit): void {
		if (this.#destroyed) {
			follower.commit(commit);
			return;
		}
		this.#followers.set(follower, commit);
		this.#stage();
	}

	/** A follower going away: its kept commit goes with it. */
	forget(follower: BaseGPURenderer): void {
		this.#followers.delete(follower);
	}

	/**
	 * Straight to the renderer, as a mark with no store commits. `landed`:
	 * the rows are another shape than the ones on screen and are not
	 * resampled, so they LAND (see `#resampled`): nothing else can bring one
	 * shape to another, and a fold would take each value to whatever row is
	 * now at its index.
	 */
	#through(
		renderer: BaseGPURenderer,
		commit: RendererCommit,
		rows: Rows | null,
		landed = false
	): void {
		this.#pending = null;
		renderer.commit(landed ? this.#resampled(commit) : commit);
		this.#rows = rows;
	}

	/**
	 * To the renderer NOW, from inside this store's flush: staged there, a
	 * commit would wait for the next frame, and this one would draw the old
	 * rows once more. Only a commit kept to be resampled comes here, and it
	 * was not: it lands.
	 */
	#now(renderer: BaseGPURenderer, commit: RendererCommit, rows: Rows | null): void {
		this.#pending = null;
		renderer.applyCommit(this.#resampled(commit));
		this.#rows = rows;
	}

	#keep(commit: RendererCommit, rows: Rows): void {
		this.#pending = { commit, rows };
		this.#stage();
	}

	/** Ask for a flush in the next frame that draws the mark, and for that frame. */
	#stage(): void {
		const { host, charts } = this.#options;
		if (!this.#staged) {
			this.#staged = true;
			host.stageWrites(this);
		}
		const ids = charts();
		for (let i = 0; i < ids.length; i++) host.invalidateChart(ids[i]);
	}

	flushCharts(): readonly string[] {
		return this.#options.charts();
	}

	/** The plan from rest between `last` and `next`, or null when it must snap. */
	#planFromRest(last: Rows, next: Rows): TransitionPlan | null {
		const slotSeries = slotsOf(last.seriesIds, next.seriesIds);
		const slots = slotSeries.length * next.facets;
		const stride = planStride(this.#options.curve, slots, next.points(), {
			points: last.points()
		});
		const { facets, facetIds } = next;
		return stride ? { slotSeries, facets, facetIds, ...stride } : null;
	}

	/** Whether the plan an old side was extracted with still serves `next`. */
	#fits(last: Rows, next: Rows): boolean {
		const armed = this.#armedPlan;
		const wanted = this.#planFromRest(last, next);
		if (!armed || !wanted) return false;
		return (
			wanted.stride <= armed.stride &&
			sameFacets(wanted, armed) &&
			wanted.slotSeries.every((id) => armed.slotSeries.includes(id))
		);
	}

	/**
	 * The rows as a side, under `scales`: the renderer's buffers as they
	 * stand, or what draws them in its place (a decimator's output).
	 */
	#side(renderer: BaseGPURenderer, rows: Rows, scales: DrawnScales): PathSide | null {
		if (rows.drawn) {
			const drawn = rows.drawn();
			if (!drawn || this.#options.area || this.#options.faceted) return null;
			return {
				count: drawn.count,
				layout: rows.layout,
				dim: drawn.dim,
				a: drawn.value,
				series: drawn.series,
				colour: drawn.colour,
				dimScale: scales.dim,
				valueScale: scales.value,
				tween: scales.tween ?? undefined
			};
		}
		const b = this.#options.bindings;
		const dim = renderer.bufferFor(b.dim);
		const a = renderer.bufferFor(b.value);
		const area = this.#options.area ?? false;
		const bottom = area && b.bottom !== undefined ? renderer.bufferFor(b.bottom) : undefined;
		const series = renderer.bufferFor(b.series);
		const colour = renderer.bufferFor(b.colour);
		const facet = this.#options.faceted ? renderer.bufferFor(b.facet) : undefined;
		if (!dim || !a || !series || !colour || (area && !bottom)) return null;
		// Faceted runs are told apart by their facet column: without it, no side
		// (the kernel would be bound without it), and the rows land.
		if (this.#options.faceted && rows.layout.kind === 'runs' && !facet) return null;
		return {
			count: rows.count,
			layout: rows.layout,
			dim,
			a,
			b: bottom,
			series,
			colour,
			facet,
			dimScale: scales.dim,
			valueScale: scales.value,
			tween: scales.tween ?? undefined
		};
	}

	/** `commit` as written straight through: every row lands, no hold, no remap. */
	#resampled(commit: RendererCommit): RendererCommit {
		return {
			...commit,
			resampled: true,
			morphed: commit.morphed ? { ...commit.morphed, land: 'all' } : null
		};
	}

	#writeConstants(commit: RendererCommit): void {
		const { device, bindings, constantsFor, label } = this.#options;
		const own = commit.uniforms.find(([binding]) => binding === bindings.constants);
		if (!own) return;
		// The count the samples WILL have: the drawn plan is set by the frame's
		// dispatch, after this flush.
		const plan = this.#armedPlan ?? this.#transition.drawnPlan;
		if (!plan) return;
		const count = plan.slotSeries.length * plan.facets * plan.stride * 2;
		const bytes = constantsFor(own[1], count);
		if (!this.#constants || this.#constants.size < bytes.byteLength) {
			if (this.#constants) this.#options.host.retire(this.#constants);
			this.#constants = device.createBuffer({
				size: bytes.byteLength,
				usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
				label: `${label}-sample-constants`
			});
		}
		device.queue.writeBuffer(this.#constants, 0, bytes as Uint8Array<ArrayBuffer>);
	}

	/**
	 * The frame's flush, while a commit is kept. From rest: extract the old
	 * side and wait a frame; then write the rows and start. While a transition
	 * runs: write the rows and start the next, from the samples on screen.
	 */
	flush(): void {
		this.#staged = false;
		if (this.#destroyed) return;
		this.#flushRows();
		// A kept commit that was landed here, with no transition to land later.
		this.#sayRest();
		// The followers, once the rows they describe are written: not in a frame
		// that only read the old side.
		if (this.#pending === null && this.#followers.size > 0) {
			for (const [follower, commit] of this.#followers) follower.applyCommit(commit);
			this.#followers.clear();
		}
	}

	#flushRows(): void {
		const pending = this.#pending;
		if (!pending) return;
		const renderer = this.#options.renderer();
		const scales = this.#options.scales(this.#originX, this.#originY);
		const last = this.#rows;
		const t = this.#transition;
		if (!renderer || !scales || !last) {
			this.#pending = null;
			t.land();
			if (renderer) this.#now(renderer, pending.commit, pending.rows);
			return;
		}

		if (t.running) {
			const drawn = t.drawnPlan;
			const slotSeries = slotsOf(drawn ? drawn.slotSeries : [], pending.rows.seriesIds);
			const slots = slotSeries.length * pending.rows.facets;
			const stride =
				drawn && sameFacets(drawn, pending.rows)
					? planStride(this.#options.curve, slots, pending.rows.points(), {
							running: { stride: drawn.stride }
						})
					: null;
			if (!stride || !drawn) {
				t.land();
				this.#now(renderer, pending.commit, pending.rows);
				return;
			}
			const { facets, facetIds } = pending.rows;
			const plan: TransitionPlan = { slotSeries, facets, facetIds, ...stride };
			// Each new slot's slot in the transition running: its series' place
			// there, in the same facet, or none for a series that is new.
			const slotMap: number[] = [];
			for (let facet = 0; facet < plan.facets; facet++) {
				for (const id of slotSeries) {
					const at = drawn.slotSeries.indexOf(id);
					slotMap.push(at < 0 ? NO_SLOT : facet * drawn.slotSeries.length + at);
				}
			}
			renderer.applyCommit(this.#resampled(pending.commit));
			const next = this.#side(renderer, pending.rows, scales);
			this.#pending = null;
			this.#rows = pending.rows;
			if (!next) {
				t.land();
				return;
			}
			this.#armedPlan = plan;
			t.start(next, {
				plan,
				drawn: { valueScale: scales.value, tween: scales.tween ?? undefined },
				slotMap
			});
			this.#writeConstants(pending.commit);
			this.#armedPlan = null;
			return;
		}

		if (!t.armed) {
			// Frame N: the old side, from rows this commit has not touched.
			const plan = this.#planFromRest(last, pending.rows);
			const old = plan ? this.#side(renderer, last, scales) : null;
			if (!plan || !old) {
				// More than a transition holds, or nothing on screen: the rows
				// land. Nothing else brings one shape to another.
				this.#now(renderer, pending.commit, pending.rows);
				return;
			}
			t.arm(old, plan);
			this.#armedPlan = plan;
			this.#stage();
			return;
		}

		if (!t.armedAndExtracted) {
			// The frame that was to extract did not run (back-pressure): the
			// rows must not be written yet.
			this.#stage();
			return;
		}

		// Frame N+1: the rows, straight through; the new side; the merge.
		renderer.applyCommit(this.#resampled(pending.commit));
		const next = this.#side(renderer, pending.rows, scales);
		this.#pending = null;
		this.#rows = pending.rows;
		if (!next) {
			t.disarm();
			this.#armedPlan = null;
			return;
		}
		t.start(next);
		this.#writeConstants(pending.commit);
		this.#armedPlan = null;
	}

	destroy(): void {
		if (this.#destroyed) return;
		this.#destroyed = true;
		if (this.#staged) this.#options.host.unstageWrites(this);
		this.#staged = false;
		this.#pending = null;
		// What they kept here goes to them as it would have with no store.
		for (const [follower, commit] of this.#followers) follower.commit(commit);
		this.#followers.clear();
		this.#transition.destroy();
		if (this.#constants) this.#options.host.retire(this.#constants);
		this.#constants = null;
	}
}
