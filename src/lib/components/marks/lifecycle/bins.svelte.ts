/**
 * A mark's bins: how its bin() channels resolve (the plan), the window it
 * pads and queries around the viewport, and what a result computed from
 * other bins is to the rows drawn before it (a rebin).
 *
 * No effects of its own. The plan is read by the deriveds that build the
 * mark's query; the viewport arrives every frame from the rebin watch
 * (AdaptiveBinRung), which its owner wires to `viewLevel`, `binsDifferAt`,
 * `onViewport` and `rebinTo`; a renderer asks for a rebin through
 * `rebinSource`. Takes getters, not values, so what it reads is tracked by
 * whoever reads it. What runs every frame allocates nothing.
 *
 * The arithmetic is elsewhere: sql/bin.ts (levels and steps), bin-window.ts
 * (windows), rebin.ts and gpu/bin-remap.ts (maps between results).
 */

import type { DataAccessor } from '$lib/data/DataAccessor';
import {
	oncePerVersion,
	REBIN_FADE,
	REBIN_MOVED,
	buildBinCut,
	buildBinRemap,
	isNested,
	type BinCut,
	NEST_EPSILON,
	type BinRemapSide,
	type ForwardWhy,
	type RebinDecision,
	type RebinSource
} from '$lib/gpu/bin-remap';
import type { MarkHandle } from '$lib/query-engine/MarkHandle.svelte';
import { intervalWidthMs, type AutoBinNode, isBinExpression, rebinLevel } from '$lib/sql/bin';
import { isComputedChannel } from '$lib/sql/expression-utils';
import { binLimit } from '$lib/transforms';
import type { BinPadding, BinWindow, ChannelIdentity } from '$lib/types';
import type { ResolvedFit } from '../utils/fit-domain';
import {
	binExtent,
	binWindowFor,
	binWindowNeedsMove,
	MARGIN,
	viewInBinUnits,
	windowCoversRange,
	windowPaddedBins
} from './bin-window';
import type { QueryParts } from '$lib/query-engine/query-builder';
import { binRowsMoved, binSpecKey, heldCoversView, isRebin } from './rebin';
import type { ResultGrid } from './result-grid';
import type { RowLayout } from './row-layout';

/** One result's rows as a remap reads them, with the bins and window they were computed over. */
type TakenSide = BinRemapSide & { binKey: string | null; window: BinWindow | null };

/** A side's span: its first facet's first and last bins, at the series stride. */
function sideSpan(side: TakenSide): [number, number] | null {
	const { bins, series } = side.layout;
	if (bins === 0) return null;
	return [Number(side.lower[0]), Number(side.upper[(bins - 1) * series])];
}

/**
 * A side's bin width, read at its middle bin: the end bins can be clipped to
 * the extent, and months differ by a few days, which is still far from a
 * rebin's factor.
 */
function middleBinWidth(side: TakenSide): number {
	const { bins, series } = side.layout;
	const at = Math.floor(bins / 2) * series;
	return Number(side.upper[at]) - Number(side.lower[at]);
}

/**
 * The fewest steps across the view a path mark's view-scaled bins may have
 * (AutoBinNode's `minSteps`). The chart's step multiplier goes down to a tenth,
 * and a view far wider than the data coarsens the bins further: a histogram of
 * two bars is still a histogram, a line of two points is a segment.
 */
const PATH_MIN_STEPS = 8;

export interface BinsHost {
	/** The mark's select, as it was given: the bin() channels are found in it. */
	readonly select: Record<string, unknown>;
	/** A mark that joins its rows into a path (a line, an area): its bins are bounded so it stays padded. */
	readonly path: boolean;
	readonly passiveScales: boolean;
	/** MIN and MAX of the mark's continuous fields, or null before setup. */
	readonly fieldStats: () => Record<string, { column: string; min: number; max: number }> | null;
	/** The chart's resolved scale type on an axis. */
	readonly scaleTypeOf: (axis: 'x' | 'y') => string;
	/** A time axis's origin in epoch seconds, or null: not a time axis, or no origin yet. */
	readonly timeOrigin: (axis: 'x' | 'y') => number | null;
	/** The chart's bin step multiplier. */
	readonly stepMultiplier: () => number | null | undefined;
	/** The mark's channels that carry category ids, or null before identity setup. */
	readonly identity: () => Record<string, ChannelIdentity> | null;
	/** The mark's registration, or null. */
	readonly handle: () => MarkHandle | null;
	/** The mark's current query parts, or null. */
	readonly parts: () => QueryParts | null;
	/** The mark's processed data, or null. */
	readonly data: () => DataAccessor | null;
	readonly dataVersion: () => number;
	/** How the current result's rows are laid out. */
	readonly rowLayout: () => RowLayout;
	/** The current result as a grid, or null: no result, or one with no rows. */
	readonly grid: () => ResultGrid | null;
	/** Whether JS transforms follow the mark's query: such a mark is not padded. */
	readonly hasJSTransforms: () => boolean;
	/** Whether a transform needs every bin, not a window's (a density's total). */
	readonly needsWholeExtent?: () => boolean;
	/** The mark's fit, or null. */
	readonly fit: () => ResolvedFit | null;
	/** Whether the mark's data-derived domains are registered. */
	readonly domainsSet: () => boolean;
	/**
	 * The chart's current view on `axis`, consulted by `seedInitialView()` once
	 * setup has registered this mark's continuous domains on the chart's scales:
	 * a mark that mounts into a zoomed chart (a scatter replaced by a heatmap)
	 * bins at the zoom. The view is not known to be this field's: a scale that
	 * is the chart's own, or a named group's, still holds the view of the
	 * column it showed before when this is read. So the lifecycle does not seed
	 * one that replaces the mark's own, and the rung is told what was taken.
	 */
	readonly initialView?: (axis: 'x' | 'y') => [number, number] | null;
}

export class Bins {
	#host: BinsHost;
	/** The mark's bin() channels. Fixed per mark. */
	#nodes: Map<string, AutoBinNode> = new Map();
	/** The view each binned axis was last re-binned at: what its bins resolve from. */
	#lastBinDomain = $state<Record<string, [number, number]>>({});

	constructor(host: BinsHost) {
		this.#host = host;
		for (const [channel, value] of Object.entries(host.select)) {
			if (isBinExpression(value)) this.#nodes.set(channel, value);
		}
	}

	/**
	 * Seed `#lastBinDomain` from the chart's current ready view on each binned
	 * axis that has not been re-binned yet. Called by the lifecycle after
	 * setup has updated the axis scales with this mark's own continuous extent.
	 *
	 * `onSeed` is told each view taken: the bins are then planned at that
	 * view's level, not at the whole extent's, and whoever watches the view
	 * for a rebin (AdaptiveBinRung) must count from there. A view that turns
	 * out not to be this field's (a scale that outlived a column switch) is
	 * then another level than the one the chart settles at, and is re-binned.
	 */
	seedInitialView(onSeed?: (axis: 'x' | 'y', lo: number, hi: number) => void): void {
		if (!this.#host.initialView) return;
		for (const axis of new Set(this.axes)) {
			if (this.#lastBinDomain[axis]) continue;
			const view = this.#host.initialView(axis);
			if (view && isFinite(view[0]) && isFinite(view[1]) && view[0] < view[1]) {
				this.#lastBinDomain[axis] = [view[0], view[1]];
				onSeed?.(axis, view[0], view[1]);
			}
		}
	}

	/** How many bin() channels the mark has. */
	get size(): number {
		return this.#nodes.size;
	}

	/**
	 * The bin() channels on `axis`, in the select's order: one (a bar's `x`)
	 * or two (a rect's `x1` and `x2`, the bin's two edges).
	 */
	channelsOf(axis: 'x' | 'y'): string[] {
		return [...this.#nodes.keys()].filter((ch) => ch.startsWith(axis));
	}

	/** The axis of each bin() channel, in the select's order. */
	get axes(): ('x' | 'y')[] {
		return [...this.#nodes.keys()].map((ch) => (ch.startsWith('x') ? 'x' : 'y') as 'x' | 'y');
	}

	/**
	 * A bin channel's concrete expression: its bins at the axis's last re-bin
	 * view. Reactive reads, from the derived that calls it.
	 */
	resolve(channel: string, node: AutoBinNode): unknown {
		const { fieldInfo, scaleType, currentDomain, multiplier, maxBins, minSteps, paddedCount } =
			this.#binArgs(channel);
		return node.resolve(
			fieldInfo,
			scaleType,
			currentDomain,
			multiplier,
			maxBins,
			minSteps,
			paddedCount
		);
	}

	/**
	 * What a bin channel resolves with: the field's stats, the axis's scale
	 * type and last re-bin domain, and the chart's step multiplier. One place,
	 * so the bin expression and its padding cannot be resolved differently.
	 * Reactive reads, from the deriveds that call it.
	 *
	 * A path mark's bins are capped by what its padding holds (#maxBins): the
	 * window's bins while it pads one (`paddedCount`), else the whole extent's.
	 * `padsWindow` asks for a window about to be set (#windowBand).
	 */
	#binArgs(channel: string, padsWindow?: boolean) {
		const axis = channel.startsWith('x') ? 'x' : 'y';
		return {
			axis,
			fieldInfo: this.#host.fieldStats() as Record<
				string,
				{ min?: number; max?: number; type?: string }
			>,
			scaleType: this.#host.scaleTypeOf(axis),
			currentDomain: this.#lastBinDomain[axis] ?? null,
			multiplier: this.#host.stepMultiplier() || 1.0,
			maxBins: this.#maxBins(),
			// A path of two points is not a line of anything: see PATH_MIN_STEPS.
			minSteps: this.#host.path ? PATH_MIN_STEPS : 1,
			// #padsWindow read for a path only: any other mark's bins must not depend
			// on its window, or setting or clearing one would re-register it.
			paddedCount:
				this.#host.path && axis === this.binnedAxis() && (padsWindow ?? this.#padsWindow)
					? windowPaddedBins
					: undefined
		} as const;
	}

	/**
	 * Whether the mark pads a window now (a window is set on its handle). A
	 * boolean of its own, so a window that moves does not recompute the bins.
	 */
	#padsWindow: boolean = $derived.by(() => this.#host.handle()?.params.binWindow != null);

	/**
	 * The most bins this mark's binned axis may have: a bound for a PATH mark,
	 * which is only right when padded. An unpadded stacked area skips the series
	 * with no row in a bin and its bands overlap; an unpadded line of means draws
	 * across the gap its empty bin was. Padding refuses past its row limit, and
	 * bins that follow the view pass it under zoom, so they are held where bins
	 * × series × facets still fits (transforms' binLimit, the limit's own
	 * arithmetic). Applied always, not only under zoom: a path with so many
	 * series that its default bins pass the limit gets fewer bins, and is padded.
	 *
	 * Infinity for a mark that draws each row on its own (bars survive missing
	 * rows, and a windowed histogram pads only its view), before identity setup,
	 * and where the series alone pass the limit. Read from the deriveds that
	 * resolve the bins, so it follows identity setup.
	 */
	#maxBins(): number {
		if (!this.#host.path) return Infinity;
		const identity = this.#host.identity();
		if (!identity) return Infinity;
		const keys: string[] = [];
		const binned = new Set<string>();
		for (const [channel, value] of Object.entries(this.#host.select)) {
			if (value == null) continue;
			if (isBinExpression(value)) {
				binned.add(channel);
			} else if (!isComputedChannel(value)) {
				keys.push(channel);
			}
		}
		if (binned.size === 0) return Infinity;
		// The chart's facet is a group key the select does not hold.
		if ('__facet' in identity) keys.push('__facet');
		return binLimit(keys, identity, binned);
	}

	/**
	 * Whether a binned axis's bins are held at a bound: `finest` at #maxBins (the
	 * view or the step multiplier asks for more than can be padded), `coarsest`
	 * at a path's fewest steps. For the palette's readout, and for
	 * the count a line's dots are judged by (countInView).
	 */
	get held(): 'finest' | 'coarsest' | null {
		if (!this.#host.fieldStats()) return null;
		for (const [channel, node] of this.#nodes) {
			const {
				axis,
				fieldInfo,
				scaleType,
				currentDomain,
				multiplier,
				maxBins,
				minSteps,
				paddedCount
			} = this.#binArgs(channel);
			// At the view as it is, not at the last re-bin's: a held mark does not
			// re-bin (the bins at the next level are the same bins), so the domain
			// of its last re-bin stays one from before the bound, and asked there
			// the bins are never held.
			const view = axis === this.binnedAxis() && this.#lastView ? this.#lastView : currentDomain;
			return node.held(fieldInfo, scaleType, view, multiplier, maxBins, minSteps, paddedCount);
		}
		return null;
	}

	/**
	 * The bins of each numeric bin channel, for dense() to pad from; null without
	 * any. With `at`, the bins they would have with that axis's view at `domain`
	 * (and, given, with or without a window: #binArgs).
	 */
	padding(at?: {
		axis: 'x' | 'y';
		domain: [number, number];
		padsWindow?: boolean;
	}): Record<string, BinPadding> | null {
		if (this.#nodes.size === 0 || !this.#host.fieldStats()) return null;
		let out: Record<string, BinPadding> | null = null;
		for (const [ch, value] of Object.entries(this.#host.select)) {
			if (!isBinExpression(value)) continue;
			const {
				axis,
				fieldInfo,
				scaleType,
				currentDomain,
				multiplier,
				maxBins,
				minSteps,
				paddedCount
			} = this.#binArgs(ch, at?.padsWindow);
			const padding = value.padding(
				fieldInfo,
				scaleType,
				at?.axis === axis ? at.domain : currentDomain,
				multiplier,
				this.#host.timeOrigin(axis),
				maxBins,
				minSteps,
				paddedCount
			);
			if (padding) (out ??= {})[ch] = padding;
		}
		return out;
	}

	/** The binned field's extent per axis, for #viewLevel: recomputed when the stats change. */
	#levelExtent: { stats: unknown; xType: string; yType: string; x: number; y: number } = {
		stats: null,
		xType: '',
		yType: '',
		x: NaN,
		y: NaN
	};

	/**
	 * The rebin level of a view [lo, hi] on a binned axis (sql/bin.ts,
	 * rebinLevel): what the bins are resolved from, and what the rung compares to
	 * decide a re-bin. 0 where the axis's bins do not follow the view, or before
	 * the field's statistics. Called every frame by the rung: allocates nothing
	 * once the extents are cached.
	 */
	viewLevel(axis: 'x' | 'y', lo: number, hi: number): number {
		const stats = this.#host.fieldStats();
		if (!stats) return 0;
		const cache = this.#levelExtent;
		const xType = this.#host.scaleTypeOf('x');
		const yType = this.#host.scaleTypeOf('y');
		if (cache.stats !== stats || cache.xType !== xType || cache.yType !== yType) {
			cache.stats = stats;
			cache.xType = xType;
			cache.yType = yType;
			cache.x = NaN;
			cache.y = NaN;
			for (const [channel, node] of this.#nodes) {
				const of = channel.startsWith('x') ? 'x' : 'y';
				if (!node.followsView || !Number.isNaN(cache[of])) continue;
				cache[of] = node.extentWidth(stats, of === 'x' ? xType : yType);
			}
		}
		return rebinLevel(hi - lo, cache[axis]);
	}

	/**
	 * Whether the bins resolved with `axis`'s view at [lo, hi] are other bins
	 * than the current parts'. Neighbouring levels often round to the same nice
	 * step, and those need no query. True when either cannot be told (no padding:
	 * a time axis without an origin yet, a field with one value).
	 */
	binsDifferAt(axis: 'x' | 'y', lo: number, hi: number): boolean {
		const current = this.#host.parts()?.binKey ?? null;
		const next = binSpecKey(this.padding({ axis, domain: [lo, hi] }));
		return current === null || next === null || current !== next;
	}

	// --- Rebin results ---
	/** The bin spec the last result was computed from (#takeBinStep). */
	#lastBinSpec: string | null = null;
	/** A view in the bins' units, reused: #onViewport runs every frame (no allocation). */
	#viewScratch: [number, number] = [0, 0];
	/** The last viewport on the binned axis, in the scale's units (a hold's coverage). */
	#lastView: [number, number] | null = null;
	/**
	 * The rows the renderer last committed (`rebinSource`), as a remap reads
	 * them. Holds references to that result's columns, so the previous table
	 * stays in memory until the next commit: binned data, bounded by the dense
	 * row limit.
	 */
	#takenSide: TakenSide | null = null;
	/**
	 * The bin spec of the rows last committed, and of the result last taken
	 * (what `commitLayout` commits): for any mark, a grid or not, so a rebin
	 * with no map can still be told from the same bins (#takeRebin's `fade`).
	 */
	#takenKey: string | null = null;
	#pendingKey: string | null = null;
	/** The side the last `takeRebin` read: what `commitLayout` commits. */
	#pendingSide: TakenSide | null = null;

	/** The steps across the view of the binned axis's bins while they follow it; null when they do not. */
	nominalSteps(): number | null {
		for (const [channel, node] of this.#nodes) {
			const { multiplier, minSteps } = this.#binArgs(channel);
			return node.viewSteps(multiplier, minSteps);
		}
		return null;
	}

	/**
	 * This mark's side of a rebin, for its renderer (`RebinSource`). The
	 * renderer asks once per data version, on that version's first write, and
	 * commits when it has written the layout: so a map is always from what is
	 * on the GPU, even when versions in between were never written.
	 */
	readonly rebinSource: RebinSource = {
		dataVersion: () => this.#host.dataVersion(),
		// One decision per data version for every renderer of the mark.
		takeRebin: oncePerVersion(
			() => this.#host.dataVersion(),
			(canHold) => this.#takeRebin(canHold)
		),
		commitLayout: () => {
			this.#takenSide = this.#pendingSide;
			this.#takenKey = this.#pendingKey;
		},
		// A window's values are aggregates too (a rolling sum over the rows
		// before each): a filter or a rebin gives other values, and the path
		// travels to them. Its parts say hasAggregates false, since nothing
		// groups its rows by that alone.
		aggregated: () => {
			const parts = this.#host.handle()?.resultParts;
			return !!(parts?.hasAggregates || parts?.hasWindowAggregates);
		},
		layout: () => this.#host.rowLayout()
	};

	/**
	 * The current result against the rows last committed: a hold when it
	 * merges them into bins that nest them (`#holdMap`), a forward map when it
	 * is any other rebin of them (`buildBinRemap`), else null. Null when the
	 * bins did not change, or the rows on either side are not the dense layout,
	 * or do not correspond (the rebin then snaps).
	 *
	 * While the renderer holds, nothing new is committed, so every result is
	 * taken against the held rows: a filter result or a further nested merge
	 * holds again (a new gather), anything else ends the hold.
	 *
	 * Reads the result's columns at stride (O(B + F·S)) and builds the map in
	 * one pass over both sides' bins: binned data, bounded by the dense row
	 * limit.
	 */
	#takeRebin(canHold: boolean): RebinDecision {
		const side = this.#remapSide();
		const last = this.#takenSide;
		this.#pendingSide = side;
		this.#pendingKey = this.#host.handle()?.resultParts?.binKey ?? null;
		// Other bins with no rows to map from (a mark binned on both axes is
		// not padded): the renderer crossfades. Not a moved window of the same
		// bins, whose rows in common are the same.
		if (!side || !last) return this.#otherBins() ? REBIN_FADE : null;
		// Other bins, or the same bins over a moved window: both stamped on the
		// results, so a pan's window moving while a query flies cannot mislead.
		if (!binRowsMoved(last.binKey, last.window, side.binKey, side.window)) return null;
		// A path: that its rows moved is all there is to say. Its store resamples
		// the shape drawn; no row is mapped onto another, and nothing holds.
		if (this.#host.path) return REBIN_MOVED;
		const held = this.#holdMap(last, side, canHold);
		if (held instanceof Uint32Array) return { kind: 'hold', map: held };
		if (typeof held === 'object') {
			// The GPU will hold the pieces: they are what the next result maps from.
			this.#pendingSide = {
				...held.side,
				binKey: `cut:${last.binKey}>${side.binKey}`,
				window: last.window
			};
			return { kind: 'cut', cut: held };
		}
		// Forward: each new bar starts where the old bars it covers were drawn.
		const map = buildBinRemap(last, side, 0);
		if (map) return { kind: 'forward', map, why: held };
		return this.#otherBins() ? REBIN_FADE : null;
	}

	/** Whether the result last taken is at other bins than the rows committed (path marks aside). */
	#otherBins(): boolean {
		if (this.#host.path) return false;
		const last = this.#takenKey;
		const next = this.#pendingKey;
		return last !== null && next !== null && last !== next;
	}

	/**
	 * The gather for holding `held` through a merge into `next`, or null when
	 * it should not hold:
	 * - not a rebin (the same bins over a moved window: the forward map is
	 *   already exact);
	 * - a catch-up result, which lands at once;
	 * - the bins do not nest (weeks into months straddle): then the held bars
	 *   are cut at the new edges (`buildBinCut`) and the pieces hold;
	 * - the held rows do not cover the view: a zoom out past the window's
	 *   margin would show blank strips until the swap.
	 * Why not, as a string, for the transition log.
	 */
	#holdMap(held: TakenSide, next: TakenSide, canHold: boolean): Uint32Array | BinCut | ForwardWhy {
		if (held.binKey === next.binKey) return 'window';
		// Finer bins: a split, which goes forward by design.
		if (middleBinWidth(next) < middleBinWidth(held)) return 'split';
		if (!canHold) return 'renderer cannot hold';
		if (this.#host.handle()?.resultCause === 'catchUp') return 'catch-up';
		if (!this.#heldCoversView(held, next)) return 'not covered';
		const map = buildBinRemap(next, held, NEST_EPSILON);
		if (map && isNested(map)) return map;
		return buildBinCut(held, next) ?? 'not nested';
	}

	/**
	 * Whether the held rows cover what the new rows draw in the last viewport
	 * on the binned axis (`heldCoversView`). In the scale's units: the bin
	 * edges are what the bars are drawn with. Each side's span is its first
	 * facet's first and last bins, at the series stride.
	 */
	#heldCoversView(held: TakenSide, next: TakenSide): boolean {
		const view = this.#lastView;
		if (!view) return false;
		const h = sideSpan(held);
		const n = sideSpan(next);
		if (!h || !n) return false;
		return heldCoversView(h, n, view, middleBinWidth(next));
	}

	/** The current result as one side of a remap, or null when it is not the dense layout. */
	#remapSide(): TakenSide | null {
		const grid = this.#host.grid();
		const parts = grid?.parts;
		if (!grid || !parts) return null;
		const bins = grid.bins;
		if (!bins) return null;
		const { lower, upper, layout } = bins;
		const data = grid.data;
		// The crossed keys, as dense() ordered the rows by them: the series and,
		// faceted, the facet. Their ids are what must match slot for slot.
		const aligned = grid.aligned;
		const ids: ArrayLike<number>[] = [];
		for (const channel of aligned?.slice(1) ?? []) {
			const column = data.getColumn(channel) as ArrayLike<number> | null;
			if (!column) return null;
			ids.push(column);
		}
		return {
			lower,
			upper,
			layout,
			ids,
			binKey: parts.binKey ?? null,
			window: grid.window
		};
	}

	/**
	 * Whether the current result is a rebin result: computed from other bins
	 * than the last one (see rebin.ts). A fact of the result rather than a flag
	 * set when the rebin was asked for, which a filter result landing in
	 * between could take. Read from the parts the result was computed from (the
	 * handle's `resultParts`, stamped by the query that produced it), whose
	 * `binKey` was built with them: a string compare per result.
	 *
	 * A mark binned on both axes takes it too: its colour re-registers from each
	 * result at other bins, in whatever order results land (brushed in and
	 * back out quickly, the finer bins' result can land after the coarser's
	 * rebin was asked for).
	 */
	takeBinStep(): boolean {
		if (!this.binnedAxis() && !this.binnedBoth()) return false;
		// A path mark's too: its transition resolves both sides in pixel space,
		// each under the value scale it was drawn with, so it rides the value
		// axis's tween to the new unit as a histogram's bars do (PathTransition).
		const key = this.#host.handle()?.resultParts?.binKey ?? null;
		const last = this.#lastBinSpec;
		this.#lastBinSpec = key;
		return isRebin(last, key);
	}

	/**
	 * The binned axis, when this mark pads and queries a window around the
	 * viewport there (bin-window.ts). JS transforms are not padded at all.
	 *
	 * - A path mark (a line or an area): always, once its domains are
	 *   registered. Padding its whole extent grows with zoom depth, and a path is
	 *   only right padded. Its value axis is registered from its first result
	 *   and never again (#takeBinStep), so a window cannot change it; the first
	 *   result must cover the whole extent, so no window before it has landed.
	 *   Its curve reads one point past each end of what it draws: the window's
	 *   cut ends are at least half a view off screen, four bins at its fewest
	 *   steps (PATH_MIN_STEPS).
	 * - A mark binned on x and y (a heatmap): x, once its domains are
	 *   registered. Its query groups the whole extent into the view's cells
	 *   otherwise, which grows with zoom depth. Only its first result
	 *   registers x and y (registersPositional): later ones, a rebin's
	 *   included, register only its colour, fitted to the window's cells at
	 *   each rebin. y is not windowed: its zoom is rare.
	 * - Any other mark: when it fits its value axis from the visible bins
	 *   (`fitDomain`), so the whole extent is not needed for y. Without one it
	 *   pads its whole extent: its y is re-registered from each rebin's result.
	 */
	#windowedAxis(): 'x' | 'y' | null {
		if (this.#host.hasJSTransforms()) return null;
		// A density divides by the total of every bin: a window's result holds
		// the window's only (TransformCompiler.needsWholeExtent).
		if (this.#host.needsWholeExtent?.()) return null;
		if (this.binnedBoth()) {
			return this.#host.domainsSet() || this.#host.passiveScales ? 'x' : null;
		}
		const axis = this.binnedAxis();
		if (!axis) return null;
		if (this.#host.path) {
			return this.#host.domainsSet() || this.#host.passiveScales ? axis : null;
		}
		const fit = this.#host.fit();
		return fit?.axis === (axis === 'x' ? 'y' : 'x') ? axis : null;
	}

	/**
	 * Re-bin `axis` at the view `domain`: the window around it first, for a
	 * mark that pads one, then the bins (#lastBinDomain), so the parts change
	 * once and their first query carries the window. The rebin watch's
	 * (AdaptiveBinRung.triggerReBin), and a first window (#onViewport), which
	 * places it `around` a view of its own (the drawn domain's centre).
	 */
	rebinTo(axis: string, domain: readonly number[], around: readonly number[] = domain): void {
		if (axis === 'x' || axis === 'y') this.#noteView(axis, [domain[0], domain[1]]);
		// The window around the new view, set before the parts change: the
		// re-registration's first query reads it as it is sent.
		if (this.#windowedAxis() === axis) {
			const scratch = this.#viewScratch;
			scratch[0] = around[0];
			scratch[1] = around[1];
			const view = viewInBinUnits(scratch, this.#host.timeOrigin(axis), scratch);
			const band = this.#windowBand(axis, [domain[0], domain[1]]);
			// A path whose window would hold the whole extent pads it without one:
			// the same bins, and the SQL its first query at these bins had. The
			// same check as #onViewport's, so the two cannot disagree on one view
			// (a first window re-binning on every frame).
			const whole = this.#dropsCoveringWindow() && this.#windowCoversField(axis, view);
			this.#host.handle()?.setBinWindow(whole ? null : binWindowFor(view, band), false);
		}
		this.#lastBinDomain[axis] = [domain[0], domain[1]];
		// #lastBinDomain is $state: the query parts that resolve from it recompute.
		// The rebin is taken from the result itself (#takeBinStep), which
		// re-registers the value axis, or a heatmap's colour. Not by clearing the
		// domains here, which armed them for whichever result came next: a
		// filter result re-registered y from the whole extent over the fit, a
		// rebin that kept its nice step sends no result at all (the same SQL,
		// the same cached table), and a heatmap's colour was taken from a result
		// at the bins before.
	}

	/**
	 * Whether a window around `view` (in the bins' units) would hold the binned
	 * field's whole extent, from its statistics: the bins are planned from the
	 * same min and max. One answer per view, whatever bins are asked about.
	 * Allocates nothing once the field's name is known.
	 */
	#windowCoversField(axis: 'x' | 'y', view: readonly [number, number]): boolean {
		const stats = this.#fieldStatsOf(axis);
		if (!stats) return false;
		return windowCoversRange(view, Number(stats.min), Number(stats.max));
	}

	/** The binned field's statistics on `axis` (its min and max in the bins' units), or null. */
	#fieldStatsOf(axis: 'x' | 'y'): { min?: unknown; max?: unknown } | null {
		let name = this.#binFieldNames.get(axis);
		if (name === undefined) {
			const node =
				this.#nodes.get(`${axis}1`) ?? this.#nodes.get(`${axis}2`) ?? this.#nodes.get(axis);
			if (!node) return null;
			name = typeof node.field === 'string' ? node.field : node.field.toString();
			this.#binFieldNames.set(axis, name);
		}
		return (this.#host.fieldStats()?.[name] as { min?: unknown; max?: unknown }) ?? null;
	}

	/**
	 * Whether a rebin at the `target` view would set a window that holds the
	 * domain as `drawn` (AdaptiveBinRung's rebinCovers), as far as the field
	 * has data: the rebin waits until it does, so new bins over a window do not
	 * leave the plot's edges empty while the drawn domain is still wider. True
	 * for a mark that pads no window there, and where the window would hold the
	 * whole extent (none is set). Against the window before snapping, which
	 * only widens it. Allocates nothing: asked every frame a rebin is due.
	 */
	rebinCovers(
		axis: 'x' | 'y',
		target: readonly [number, number],
		drawn: readonly [number, number]
	): boolean {
		if (this.#windowedAxis() !== axis) return true;
		const origin = this.#host.timeOrigin(axis);
		const t = viewInBinUnits(target, origin, this.#viewScratch);
		if (this.#dropsCoveringWindow() && this.#windowCoversField(axis, t)) return true;
		const width = t[1] - t[0];
		const lo = t[0] - MARGIN * width;
		const hi = t[1] + MARGIN * width;
		const d = viewInBinUnits(drawn, origin, this.#drawnScratch);
		const stats = this.#fieldStatsOf(axis);
		const min = stats ? Number(stats.min) : -Infinity;
		const max = stats ? Number(stats.max) : Infinity;
		return Math.max(d[0], min) >= lo && Math.min(d[1], max) <= hi;
	}
	/** The drawn domain in the bins' units, for rebinCovers and #onViewport: reused. */
	#drawnScratch: [number, number] = [0, 0];
	/** A window's view in the scale's units (#onViewport): reused. */
	#placedScratch: [number, number] = [0, 0];
	/** The binned field's name per axis, for #windowCoversField. Plain: fixed per mark. */
	#binFieldNames = new Map<string, string>();

	/**
	 * The bin grid a window set for a view at `domain` is snapped to. A path
	 * mark: the bins it will have there with the window, which its cap counts
	 * (windowPaddedBins assumes the window is snapped to its own bins). Any
	 * other mark: the bins on screen, as the new step's is not resolved yet;
	 * still outward, so the view is covered, and the SQL snaps exactly.
	 *
	 * Unless the view is narrower than one of the bins on screen: a view set
	 * many levels down at once (a domain set by code, a detail chart driven by
	 * a brush), not a zoom that passes each level. Snapped outward to that
	 * grid the window is whole bins of the OLD step, thousands of views wide,
	 * and the new bins over it are past the padding's row limit: no padding,
	 * so every update snaps until the next re-bin sets another window. There,
	 * the bins the view itself resolves to.
	 */
	#windowBand(axis: 'x' | 'y', domain: [number, number]): BinPadding | undefined {
		if (this.#host.path) return this.padding({ axis, domain, padsWindow: true })?.[`${axis}1`];
		const onScreen = this.#host.parts()?.bins?.[`${axis}1`];
		if (!onScreen) return undefined;
		// Both in the scale's units: a time scale's are seconds.
		const step =
			onScreen.kind === 'number'
				? onScreen.alpha
				: (intervalWidthMs(onScreen.interval) ?? 0) / 1000;
		if (step > domain[1] - domain[0]) return this.padding({ axis, domain })?.[`${axis}1`];
		return onScreen;
	}

	/**
	 * Each frame's viewport on a binned axis (AdaptiveBinRung): moves the
	 * window when it no longer serves the view, and re-queries. A mark that
	 * stops windowing (fitDomain off) goes back to the whole extent.
	 */
	onViewport(
		axis: 'x' | 'y',
		domain: [number, number],
		drawn: readonly [number, number] = domain
	): void {
		this.#noteView(axis, domain);
		const handle = this.#host.handle();
		if (!handle) return;
		const current = handle.params.binWindow ?? null;
		const windowed = this.#windowedAxis();
		if (windowed === null) {
			if (current) handle.setBinWindow(null, true);
			return;
		}
		// The other axis of a mark binned on both: its window is x's.
		if (windowed !== axis) return;
		// A window set that no query went out with (set quietly for a query that
		// then never came): send it, so the rows on screen are not left behind.
		// First: a window cleared quietly is one too.
		if (current !== handle.sentWindow) {
			handle.setBinWindow(current, true);
			return;
		}
		// A path's (or a heatmap's) first window, once its first result has
		// registered its domains, and only once the window would leave part of the extent out: one
		// that covers it pads the same bins as none, and its other SQL would miss
		// the cache for the same rows (a second query for every path at load).
		// Checked each frame without allocating.
		//
		// Set as a rebin to the view it is placed around (#rebinTo): the bins may
		// still be planned at an older view, several levels off (the watch moves
		// level without a rebin when the bins come out the same), and the cap the
		// window lifts must be counted at the view the window is around. The
		// parts change once, and their re-registration's query carries it.
		//
		// Placed at the drawn domain's centre, at the target's width: a brush
		// dragged fast leads its drawn domain by more than the window's margin,
		// and a window around the target cut the drawn domain's trailing edge.
		// The target's width, as the bins (and a path's cap on them) are the
		// target's: the drawn domain is within a level of it.
		const placed = this.#placedScratch;
		const half = (domain[1] - domain[0]) / 2;
		const centre = (drawn[0] + drawn[1]) / 2;
		placed[0] = centre - half;
		placed[1] = centre + half;
		const origin = this.#host.timeOrigin(axis);
		if (!current && this.#dropsCoveringWindow()) {
			if (!this.#host.parts()?.bins?.[`${axis}1`]) return;
			const view = viewInBinUnits(placed, origin, this.#viewScratch);
			if (this.#windowCoversField(axis, view)) return;
			this.rebinTo(axis, domain, placed);
			return;
		}
		const band = this.#host.parts()?.bins?.[`${axis}1`];
		// Moved when it no longer serves the domain as drawn.
		const seen = viewInBinUnits(drawn, origin, this.#drawnScratch);
		if (!binWindowNeedsMove(current, seen, band ? binExtent(band) : null)) return;
		const view = viewInBinUnits(placed, origin, this.#viewScratch);
		// A path (or a heatmap) zoomed out until its window would hold the whole
		// extent drops it,
		// as a rebin there would (#rebinTo): its query meets the whole extent's in
		// the cache, and its bins are capped for the extent again. Not by clearing
		// the window alone, which would send the window's bins unwindowed.
		if (this.#dropsCoveringWindow() && this.#windowCoversField(axis, view)) {
			this.rebinTo(axis, domain, placed);
			return;
		}
		handle.setBinWindow(binWindowFor(view, band), true);
	}

	/** The viewport on the binned axis, as the rung reads it each frame (no allocation). */
	#noteView(axis: 'x' | 'y', domain: readonly [number, number]): void {
		if (axis !== this.binnedAxis()) return;
		const view = (this.#lastView ??= [0, 0]);
		view[0] = Math.min(domain[0], domain[1]);
		view[1] = Math.max(domain[0], domain[1]);
	}

	/** The axis a bin() channel is on, when exactly one is; null without bins or with both. */
	binnedAxis(): 'x' | 'y' | null {
		const x = this.#nodes.has('x1') || this.#nodes.has('x2');
		const y = this.#nodes.has('y1') || this.#nodes.has('y2');
		return x === y ? null : x ? 'x' : 'y';
	}

	/** Whether bin() channels are on both axes (a heatmap). */
	binnedBoth(): boolean {
		return (
			(this.#nodes.has('x1') || this.#nodes.has('x2')) &&
			(this.#nodes.has('y1') || this.#nodes.has('y2'))
		);
	}

	/**
	 * Whether a window that would hold the binned field's whole extent is
	 * dropped (#windowCoversField): a path, whose bins are capped for a window,
	 * and a mark binned on both axes. Their query without a window is the one
	 * the whole extent already sent, so the cache answers it.
	 */
	#dropsCoveringWindow(): boolean {
		return !!this.#host.path || this.binnedBoth();
	}
}
