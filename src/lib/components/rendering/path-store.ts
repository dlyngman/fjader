import type { ChannelScale, ClockHost } from '$lib/gpu/MorphedChannels';
import { foldScaleKind } from '$lib/gpu/ScaleNormalize';
import { TRANSITION_TOTAL_MAX, type PathScale } from '$lib/gpu/PathTransitionShader';
import type { RebinSource } from '$lib/gpu/bin-remap';
import type { M4Decimator } from '$lib/gpu/decimation/M4Decimator.svelte';
import type { RowLayout } from '$lib/components/marks/lifecycle/row-layout';
import type { ChartContext, CurveType } from '$lib/types';
import { untrack } from 'svelte';
import type { BaseGPURenderer } from './BaseGPURenderer.svelte';
import {
	MarkColumns,
	type ColumnName,
	type CommitRows,
	type DrawnScales,
	type MarkColumnsHost,
	type MarkColumnsOptions
} from './MarkColumns';

/**
 * What a path driver's store (MarkColumns) reads from its chart, the same for
 * a line and an area: the scales its sides are drawn under, the value axis's
 * scale for the resolve, and the band axis's clock.
 */

/**
 * A scale state as a side is drawn under it, over `pxLen` pixels from `px0`,
 * its domain counted from `origin` (what the side's positions are counted
 * from: RendererCommit.originX, originY).
 */
function pathScale(state: unknown, px0: number, pxLen: number, origin: number): PathScale | null {
	const scale = state as ChannelScale | null | undefined;
	const kind = scale ? foldScaleKind(scale.scaleType) : null;
	if (!scale || !kind) return null;
	const g = scale.gpuState;
	const shift = (scale.gpuOriginNow ?? 0) - origin;
	return {
		kind,
		p: [g.domainMin + shift, g.domainMax + shift, g.domainScale, g.p4],
		px0,
		pxLen
	};
}

/**
 * `scales`, `valueScale` and `clockHost` for a path whose dim runs along x
 * (`alongDimX`) or along y, in `chartContext`. Each is asked when needed:
 * the scales arrive after the mark, and change.
 *
 * `spread`: the scale of a path spread across the bands of its value axis (a
 * violin), a mark's own. Its values are then measured from the middle of a
 * band, over half of it: which band a curve is in is its lane's, and moves
 * none of its points against another. `spreadShare` is the part of the band
 * a curve has to itself, where the band is split by a group.
 */
export function pathStoreScales(
	chartContext: ChartContext,
	alongDimX: boolean,
	spread: (() => ChannelScale | null) | null = null,
	spreadShare: () => number = () => 1
): Pick<MarkColumnsOptions, 'scales' | 'valueScale' | 'clockHost'> {
	const valueState = () =>
		(spread ? spread() : alongDimX ? chartContext.yScaleState : chartContext.xScaleState) as
			| ChannelScale
			| null
			| undefined;
	/** Half a band, or half a group's part of one, in pixels: what a spread scale's domain is drawn over. */
	const halfBand = () => {
		const [state, size] = alongDimX
			? [chartContext.yScaleState, chartContext.innerHeight]
			: [chartContext.xScaleState, chartContext.innerWidth];
		const band = state as { bandwidth?(size: number): number } | null | undefined;
		return ((band?.bandwidth?.(size) ?? 0) * spreadShare()) / 2;
	};
	return {
		scales: (originX, originY): DrawnScales | null => {
			const { innerWidth, innerHeight } = chartContext;
			const across = spread ? halfBand() : 0;
			if (spread && !(across > 0)) return null;
			const own = spread ? pathScale(spread(), 0, across, 0) : null;
			const x =
				spread && !alongDimX ? own : pathScale(chartContext.xScaleState, 0, innerWidth, originX);
			const y =
				spread && alongDimX
					? own
					: pathScale(chartContext.yScaleState, innerHeight, -innerHeight, originY);
			if (!x || !y) return null;
			const tween = valueState()?.tween;
			return {
				dim: alongDimX ? x : y,
				value: alongDimX ? y : x,
				tween: tween ? { segment: tween.segment, f: tween.f } : null
			};
		},
		valueScale: () => valueState() ?? null,
		// The band axis's clock, as the renderer's own morph adopts it.
		clockHost: () => {
			const state = alongDimX ? chartContext.xScaleState : chartContext.yScaleState;
			const slots = (state as { slots?: Partial<ClockHost> } | null | undefined)?.slots;
			return slots?.clock && slots.startTransition ? (slots as ClockHost) : null;
		}
	};
}

/**
 * Where each (facet, series) of a padded grid has values: its first and last
 * bin with one, each plus one, or 0 and 0 for a series with none. Two numbers
 * a slot, in row order (`2 · (f · S + s)`), for a store to tell rows whose
 * SHAPE changed from rows that only changed value (MarkColumns' `extents`).
 *
 * Two things a fold cannot draw, and neither the ids nor the row count say:
 * - a series that came or went. One a path's topN left out is padded as a gap
 *   in EVERY bin, under its id. Not bin 0 alone: a kept series of means has no
 *   value in a bin with no rows.
 * - a series whose values begin or end at another bin: a share of a total
 *   that is none is no value (`expand` over an empty bin), so a filter moves
 *   where a band starts. A value cannot travel from a gap, so the end would
 *   appear, or go, at once.
 * A gap that opens or closes INSIDE a series is not seen here, and does so at
 * once, as before.
 *
 * `values` is the padded result, row `(f · B + b) · S + s`: binned data,
 * bounded by the padding's row limit. Each series is read from both ends up
 * to its first value, so it costs its gaps at the ends, and a series with
 * none its bins.
 */
export function gridExtents(
	values: ArrayLike<number>,
	grid: { facets: number; bins: number; series: number }
): Uint32Array {
	const { facets, bins, series } = grid;
	const extents = new Uint32Array(facets * series * 2);
	for (let f = 0; f < facets; f++) {
		for (let s = 0; s < series; s++) {
			const first = f * bins * series + s;
			let from = 0;
			while (from < bins && values[first + from * series] !== values[first + from * series]) from++;
			if (from === bins) continue;
			let to = bins - 1;
			while (values[first + to * series] !== values[first + to * series]) to--;
			const at = (f * series + s) * 2;
			extents[at] = from + 1;
			extents[at + 1] = to + 1;
		}
	}
	return extents;
}

/**
 * How a path's renderer is over bins, for its commits: one object, so the
 * renderer sees the same binning on every commit and resets nothing.
 */
export const PATH_BINNING = { geometry: 'point' } as const;

// ----- Runs, as a driver says them to its store -----

/** The one series of a mark that groups by none. */
export const ONE_SERIES: readonly number[] = [0];

/**
 * The ids runs of `series` series may have, the NULL series (−1) first: the
 * series scale's, never read from the rows. One list kept per driver and
 * handed out again while the count is the same, so a store that compares two
 * results' ids compares one array with itself.
 */
export function runSeriesIds(): (series: number) => readonly number[] {
	let ids: readonly number[] = [];
	return (series) => {
		if (ids.length !== series + 1) ids = Array.from({ length: series + 1 }, (_, k) => k - 1);
		return ids;
	};
}

/**
 * The most rows a series has among `count` rows of runs: the longest stretch
 * of one series id, in one facet when `facet` is given. Runs are contiguous
 * by facet, then series (row-layout.ts), so that is the longest series a
 * transition lays out in one slot: a series that ends one facet and starts
 * the next is two. Without `series`, the longest facet.
 *
 * FOR AGGREGATED ROWS ONLY: one pass over the series column, which the
 * data's own rows never get. `runPoints` is how a driver asks.
 *
 * Above half the transition's vertex total it is not read at all and the
 * count is the answer: such a result cannot fit whatever its series are
 * (`slots · stride ≥ rows`, and a transition holds `2 · slots · stride`
 * samples), so the walk would only cost.
 */
export function maxSeriesRun(
	series: ArrayLike<number> | null,
	count: number,
	facet: ArrayLike<number> | null = null
): number {
	if (count > TRANSITION_TOTAL_MAX / 2) return count;
	let longest = 0;
	let run = 0;
	let id = NaN;
	let cell = NaN;
	for (let r = 0; r < count; r++) {
		const s = series ? series[r] : 0;
		const f = facet ? facet[r] : 0;
		if (s === id && f === cell) {
			run++;
		} else {
			if (run > longest) longest = run;
			id = s;
			cell = f;
			run = 1;
		}
	}
	return run > longest ? run : longest;
}

/**
 * A bound on a series' rows for a store's `points`, asked in the frame and
 * only when a transition is planned: the exact longest series for aggregated
 * runs (read once, then kept), the row count otherwise. A result at rest, or
 * one that snaps, reads nothing; neither does a mark with one series.
 */
export function runPoints(
	series: ArrayLike<number> | null | undefined,
	count: number,
	aggregated: boolean,
	facet: ArrayLike<number> | null = null
): () => number {
	if (!aggregated || (!series && !facet)) return () => count;
	let longest = -1;
	return () => {
		if (longest < 0) longest = maxSeriesRun(series ?? null, count, facet);
		return longest;
	};
}

// ----- The path core: what a line's and an area's driver share -----

/** Offsets in a path driver's uniform that its samples' copy rewrites. */
export interface PathUniformOffsets {
	pointCount: number;
	/** The opacity slot the renderer eases (RendererHost `opacity`). */
	opacity: number;
	gridBins: number;
	gridSeries: number;
	sampled: number;
	layerAlpha: number;
}

export interface PathCoreOptions {
	device(): GPUDevice;
	host: MarkColumnsHost;
	/** Asked when the store is made: unique per mark. */
	label(): string;
	renderer(): BaseGPURenderer | null;
	chartContext: ChartContext;
	curve: CurveType;
	/** The path's dim runs along x (a line on x, a vertical area). */
	alongDimX: boolean;
	faceted: boolean;
	bindings: MarkColumnsOptions['bindings'];
	offsets: PathUniformOffsets;
	/** The scale of a path spread across bands (pathStoreScales); absent: the chart's value axis. */
	spread?: (() => ChannelScale | null) | null;
	/** The part of its band each of its curves has (pathStoreScales). */
	spreadShare?: () => number;
	/** An area: two edges, and its stack's seam (MarkColumnsOptions). */
	area?: boolean;
	seam?(): boolean;
	onRest?(): void;
	/**
	 * A grid after runs is rows that moved: after runs there is no map (theirs
	 * is no grid's side), and a grid's rows are aggregates, other values then.
	 * A line's rule; an area's is to be reproduced first.
	 */
	gridAfterRunsMoved?: boolean;
}

/** One result's rows, as a path driver hands them to `PathCore.rows`. */
export interface PathRows {
	layout: RowLayout;
	count: number;
	seriesData: Float32Array | null;
	/** The series scale's count, asked only for runs. */
	seriesCount(): number;
	facetData: Float32Array | null;
	rebinSource: RebinSource | null;
	lands: boolean;
	/** A grid's extents, asked only for a grid (a stack's bands). */
	extents?(grid: { facets: number; bins: number; series: number }): Uint32Array | undefined;
	/** Runs a decimator draws (a line's M4), or none. */
	decimator?: M4Decimator | null;
	/** Runs are said only along this axis when decimated (M4 bins along x). */
	decimatedAlongX?: boolean;
}

/**
 * What a line's and an area's driver share around their store (MarkColumns):
 * the uniform for a transition's samples, the store itself with every binding
 * routed through it, the rows it is told of each result, and its end. Each
 * driver keeps its shader, its draw and what is its own (a line's M4 and
 * source, an area's stack extents).
 */
export class PathCore {
	#options: PathCoreOptions;
	#store: MarkColumns | null = null;
	#destroyed = false;
	/** Whether the result before this one was runs (`gridAfterRunsMoved`). */
	#saidRuns = false;
	#seriesIdsOf = runSeriesIds();

	constructor(options: PathCoreOptions) {
		this.#options = options;
	}

	/** The store, once made. Not reactive: asked at each draw. */
	get store(): MarkColumns | null {
		return this.#store;
	}

	/** The uniform for `count` samples drawn as runs: the mark's style, no grid. A new array. */
	sampleConstants = (uniform: Uint8Array, count: number): Uint8Array => {
		const { offsets, renderer } = this.#options;
		const r = renderer();
		const bytes = uniform.slice();
		const view = new DataView(bytes.buffer);
		view.setUint32(offsets.pointCount, count, true);
		view.setUint32(offsets.gridBins, 0, true);
		view.setUint32(offsets.gridSeries, 0, true);
		view.setUint32(offsets.sampled, 1, true);
		view.setFloat32(offsets.layerAlpha, r?.layerAlpha ?? 1, true);
		// The opacity as drawn now: one easing goes on in the copy.
		view.setFloat32(offsets.opacity, r?.opacity ?? 1, true);
		return bytes;
	};

	/**
	 * The store, made the first time it is needed: by the commit or by
	 * `ready`, whichever runs first. The renderer's resources are announced
	 * (and a commit's effect may run) before `ready` is called; a first commit
	 * that missed the store would leave it with no rows to compare the next
	 * with, and the first rebin would not travel.
	 */
	ensure(r: BaseGPURenderer): MarkColumns | null {
		if (this.#store || this.#destroyed) return this.#store;
		const o = this.#options;
		const columns = new MarkColumns({
			device: o.device(),
			host: o.host,
			label: o.label(),
			renderer: o.renderer,
			charts: () => r.flushCharts() as string[],
			curve: o.curve,
			swap: !o.alongDimX,
			faceted: o.faceted,
			area: o.area,
			// Asked at each start: untracked there, it follows the mark.
			seam: o.seam,
			bindings: o.bindings,
			...pathStoreScales(o.chartContext, o.alongDimX, o.spread, o.spreadShare),
			constantsFor: this.sampleConstants,
			onRest: o.onRest
		});
		this.#store = columns;
		// Every binding asks the store at the draw: the samples' buffer while a
		// transition's are drawn, this renderer's own otherwise.
		const from = (name: ColumnName, binding: number) => () =>
			columns.buffer(name) ?? r.getBuffer(binding);
		(Object.keys(o.bindings) as ColumnName[]).forEach((name) => {
			const binding = o.bindings[name];
			if (binding === undefined || (name === 'facet' && !o.faceted)) return;
			r.setExternalBinding(binding, from(name, binding));
		});
		return columns;
	}

	/**
	 * What the store needs to know of a result's rows, to resample them; null
	 * for rows it cannot (a refused layout, runs whose series or facets are
	 * not there yet). The rebin source and the facet scale are read untracked:
	 * the commit's effect does not follow them.
	 */
	rows(p: PathRows): CommitRows | null {
		const { layout, count, seriesData, rebinSource } = p;
		const m4 = p.decimator ?? null;
		let said: CommitRows | null = null;
		if (layout.kind === 'grid' && !m4 && !(this.#options.faceted && !p.facetData)) {
			const afterRuns = this.#options.gridAfterRunsMoved && this.#saidRuns;
			said = {
				count,
				layout,
				// A grid's rows are bin first: its series are its first rows.
				seriesIds: seriesData ? Array.from(seriesData.subarray(0, layout.series)) : [0],
				// And facet before bin: a facet's id is its first row's.
				facetIds: this.#options.faceted
					? Array.from(
							{ length: layout.facets },
							(_, f) => p.facetData![f * layout.bins * layout.series]
						)
					: undefined,
				// A stack's bands: which of them there are and over which bins,
				// since one a topN left out keeps its rows and its id, and a share
				// of an empty total is a gap at a band's end.
				extents: p.extents?.(layout),
				// The rebin source's word, asked without holding: any decision at
				// all says the rows are not the ones on screen.
				rowsMoved: rebinSource
					? untrack(
							() =>
								rebinSource.takeRebin(false) !== null ||
								(!!afterRuns && (rebinSource.aggregated?.() ?? false))
						)
					: false,
				lands: p.lands
			};
			this.#saidRuns = false;
		} else if (layout.kind === 'runs' && count > 1 && !(this.#options.faceted && m4)) {
			// Runs: an unbinned aggregate (a sum a date), bins finer than padding
			// holds, or a line's raw rows. Their series are the scale's, with the
			// NULL series (a decimator drops it): no row is read for them.
			// Faceted, their facets are the facet scale's ids, the same for every
			// result; none said until the facet column and scale are there.
			const { chartContext, faceted } = this.#options;
			const series = !seriesData ? 0 : m4 ? m4.series : p.seriesCount();
			const facets = faceted ? untrack(() => chartContext.facetBandScale?.idSpan ?? 0) : 1;
			const facetsReady = !faceted || (!!p.facetData && facets > 0);
			if ((!seriesData || series > 0) && (!m4 || p.decimatedAlongX) && facetsReady) {
				// Only AGGREGATES are a shape that moved: other values under a
				// filter or other bins. The data's own rows stay where they are.
				const moved = rebinSource ? untrack(() => rebinSource.aggregated?.() ?? false) : false;
				said = {
					count,
					layout,
					seriesIds: seriesData ? this.#seriesIdsOf(series) : ONE_SERIES,
					facets,
					rowsMoved: moved,
					lands: p.lands,
					// What a decimator says a series has; else the longest series in
					// one facet, read from aggregated rows only and only when one
					// travels.
					points: m4
						? () => m4.pointsFor(count)
						: runPoints(seriesData, count, moved, faceted ? p.facetData : null),
					drawn: m4
						? () => {
								const out = m4.outputFor(count);
								return (
									out && {
										dim: out.x,
										value: out.y,
										series: out.series,
										colour: out.color,
										count: out.count
									}
								);
							}
						: undefined
				};
			}
		}
		if (layout.kind === 'runs') this.#saidRuns = true;
		return said;
	}

	/** The store goes; nothing is made after. */
	destroy(): void {
		this.#destroyed = true;
		this.#store?.destroy();
		this.#store = null;
	}
}
