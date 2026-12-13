// =============================================================================
// TimeScaleState.svelte.ts - Time scale drawn as offsets from an origin t0
// =============================================================================

import { scaleUtc } from 'd3-scale';
import { LinearScaleState, extentSource, extentSources } from './LinearScaleState.svelte';
import type { ExtentOptions, LinearScaleOptions } from './LinearScaleState.svelte';
import type { GPUCoordinator } from '$lib/gpu/GPUCoordinator.svelte';
import { formatDate } from './format-date';
import { originDue, originFor } from '$lib/gpu/time-derive';
import type { GpuScaleState } from './LinearScaleState.svelte';

/**
 * TimeScaleState extends LinearScaleState with datetime awareness.
 *
 * Data flow:
 * 1. Receives raw datetime extents from sidecar queries
 * 2. Computes shared origin t0 = global min datetime, floored to a whole second
 * 3. Each mark selects its own columns as offsets: CAST((EPOCH(col) - EPOCH(t0)) AS REAL)
 * 4. All GPU/scale math operates on float offsets (identical to linear)
 * 5. Ticks and labels rehydrate offsets back to datetimes for display
 */
export class TimeScaleState extends LinearScaleState {
	// --- Discriminant override ---
	override get scaleType(): 'time' {
		return 'time';
	}

	// --- Time Metadata ---
	/**
	 * Origin Date (raw global min datetime). State, because SQL is built from
	 * it: a mark's offset select and a brush's predicate are $derived, and one
	 * computed before the first datetime extent landed must rebuild when it
	 * does, or it keeps comparing the raw column with offsets.
	 */
	#t0: Date | null = $state.raw(null);
	#unit: number = 1; // Seconds per offset unit (1 = seconds)

	// --- Datetime Extent Tracking ---
	/**
	 * The datetime extents that set the origin t0, per mark. The domain's own
	 * sources (in epoch ms) are the base class's (`domainSources`); a fit and
	 * an extent given in offsets join those without moving t0.
	 */
	#datetimeExtents: Map<string, [Date, Date]> = new Map(); // Map<markId, [minDate, maxDate]>

	constructor(
		name: string,
		extent: [number, number],
		type: string,
		zoomLimits: [number, number],
		options: LinearScaleOptions,
		gpuCoordinator: GPUCoordinator | null
	) {
		super(name, extent, type ?? 'time', zoomLimits, options, gpuCoordinator);
	}

	// ===========================================================================
	// TIME ORIGIN
	// ===========================================================================

	/**
	 * The origin datetime: a whole second, the earliest registered one's
	 * floor. All offsets are relative to this.
	 */
	get t0(): Date | null {
		return this.#t0;
	}

	/**
	 * The origin in epoch seconds, a whole number: what SQL subtracts from a
	 * column (`epoch(col) - originSeconds`) and what JS counts offsets from,
	 * so a row's offset names the same instant on both sides. Null before an
	 * origin.
	 */
	get originSeconds(): number | null {
		return this.#t0 ? this.#t0.getTime() / 1000 : null;
	}

	/** Seconds per offset unit. */
	get unit(): number {
		return this.#unit;
	}

	// ===========================================================================
	// GPU ORIGIN
	// ===========================================================================

	/**
	 * The point the GPU counts this scale's time from, in seconds from t0: a
	 * whole number. An f32 of seconds from t0 is too coarse far from it (32 s
	 * ten years out), so the GPU's params are the domain less this, and a
	 * time column is derived for it (gpu/time-derive.ts): numbers near the
	 * view, which an f32 holds exactly enough. 0 until something derives its
	 * columns for the scale and moves it (setGpuOrigin): until then the GPU
	 * sees offsets from t0, as it always has.
	 *
	 * The GPU's alone: t0, the domain, ticks, labels, brushes and bins are in
	 * seconds from t0 and do not know of it.
	 */
	#gpuOrigin = 0;
	#gpuOriginVersion = 0;
	#drawnScratch = new Float64Array(2);
	/**
	 * The same number as state, for what sends VALUES on this scale to the
	 * GPU from Svelte (an axis's ticks, a grid's lines, a constant rule): they
	 * send a value less the origin, and write it again when the origin moves.
	 * Apart from the plain field, which the frame's own code reads (packing
	 * the params, whether a step is due) without subscribing whatever effect
	 * it runs in.
	 */
	#gpuOriginSeen = $state(0);

	override get gpuOrigin(): number {
		return this.#gpuOriginSeen;
	}

	/** The GPU origin read without subscribing: for a frame's own code (a derived column's params). */
	get gpuOriginNow(): number {
		return this.#gpuOrigin;
	}

	/** Moves with every change of the GPU origin (a step, or a new t0): what a derived column is checked against. */
	get gpuOriginVersion(): number {
		return this.#gpuOriginVersion;
	}

	/**
	 * Move the GPU origin: the caller derives every time column on the scale
	 * for it in the same frame (what is drawn through the new params from
	 * columns at the old origin is displaced by the difference). Returns
	 * whether it moved.
	 */
	setGpuOrigin(seconds: number): boolean {
		if (!Number.isFinite(seconds) || seconds === this.#gpuOrigin) return false;
		this.#gpuOrigin = seconds;
		this.#gpuOriginSeen = seconds;
		this.#gpuOriginVersion++;
		this.refreshGpuState();
		return true;
	}

	/**
	 * Whether the domain as drawn wants a new GPU origin: 'no', 'soft' (at the
	 * next rest) or 'hard' (now). 'no' while any mark on the scale draws its
	 * time channel from offsets from t0 (setDerived).
	 */
	gpuOriginDue(): 'no' | 'soft' | 'hard' {
		if (!this.#allDerived) return 'no';
		const d = this.drawnDomainInto(this.#drawnScratch);
		return originDue(d[0], d[1] - d[0], this.#gpuOrigin);
	}

	/** The GPU origin the domain as drawn would take (originFor); 0 while a mark is not derived. */
	gpuOriginWanted(): number {
		if (!this.#allDerived) return 0;
		const d = this.drawnDomainInto(this.#drawnScratch);
		return originFor(d[0], d[1] - d[0]);
	}

	// --- Exact values are asked for only once the view has gone deep ---

	#exactWanted = $state(false);

	/**
	 * Whether the scale's marks should carry their time channels' exact
	 * values: false until the view as drawn is first far enough from t0 for
	 * one f32 of seconds from t0 to show (originDue with the origin at 0: 64
	 * view-widths, about a hundredth of a pixel). Until then a mark's query
	 * is the one it always was, its channel one f32 a row, and the GPU origin
	 * stays 0. Reactive: a mark's query parts read it, so the marks on the
	 * scale query again, with them, when it turns true.
	 *
	 * It latches: a view that came back out would otherwise ask the same
	 * marks to query again each time it crossed.
	 */
	get exactWanted(): boolean {
		return this.#exactWanted;
	}

	// --- An origin near the view, for a mark's query to count from ---

	#queryOriginNow = 0;
	#queryOrigin = $state(0);

	/**
	 * Where a mark that counts its time channels from an origin of its own
	 * (QueryParts.timeOrigins) counts them from, in seconds from t0: 0 while
	 * the view as drawn is within 64 view-widths of t0 (an f32 is then good to
	 * a hundredth of a pixel, and the query is the one it always was), else a
	 * multiple of a power of two seconds near the view's middle (originFor).
	 * It moves only when the view has gone more than 64 widths from it, back
	 * to 0 where that is near enough: a zoom from ten years to a minute moves
	 * it a few times, a pan at that depth once every 64 screens.
	 *
	 * Reactive: a mark's query parts read it, and the mark queries again when
	 * it moves. Each result says the origin it was counted from, and is drawn
	 * through params counted from the same one (RendererCommit.originX), so
	 * marks re-based one by one need not wait for each other.
	 */
	get queryOrigin(): number {
		return this.#queryOrigin;
	}

	/** The query origin read without subscribing: for a frame's own code (the GPU origin follows it). */
	get queryOriginNow(): number {
		return this.#queryOriginNow;
	}

	/**
	 * Wherever the drawn domain is written (a frame, a domain set at once, a
	 * reset): a compare or two; state is written only when an origin moves.
	 */
	protected override drawnDomainMoved(min: number, max: number): void {
		if (!this.#t0) return;
		const span = max - min;
		if (!this.#exactWanted && originDue(min, span, 0) !== 'no') this.#exactWanted = true;
		if (originDue(min, span, this.#queryOriginNow) === 'no') return;
		const next = originDue(min, span, 0) === 'no' ? 0 : originFor(min, span);
		if (next === this.#queryOriginNow) return;
		this.#queryOriginNow = next;
		this.#queryOrigin = next;
	}

	// --- The guard: the origin moves only when every mark is derived ---

	/** The marks' extents (`extentSource`) whose time channel is drawn from a derived column. */
	#derived = new Set<string>();
	/** Whether every mark holding a datetime extent is one of them: kept, so a frame asks without walking the marks. */
	#allDerived = false;

	/**
	 * A mark says whether it draws its time channel on `axis` from a column
	 * derived for this scale (gpu/TimeColumns), under the axis it registered
	 * its datetime extent with. Only such a column follows the GPU origin: a
	 * mark drawing offsets from t0 through params counted from elsewhere
	 * would be displaced by the difference. So the origin moves only while
	 * every mark with a datetime extent here has said yes, and is put back to
	 * 0 the moment one has not: a mark that joins, or one that goes back to
	 * its offsets.
	 *
	 * Call outside a frame, and in this order: `true` once the derived
	 * column is what the mark draws, `false` before it draws anything else.
	 * (A derived column is right at any origin; offsets only at 0.)
	 */
	setDerived(markId: string, axis: ExtentOptions['axis'], derived: boolean): void {
		const source = extentSource(markId, axis);
		if (derived) this.#derived.add(source);
		else this.#derived.delete(source);
		this.#guardOrigin(derived ? '' : `not derived: ${source}`);
	}

	/**
	 * A mark that will draw its time channel from a derived column says so as
	 * it mounts, before it has an extent here or anything to draw: its extent
	 * then does not put the origin of a scale shared with derived marks back
	 * to 0 while its first result is read. Nothing changes for a mark that
	 * already has an extent: it may be drawing offsets, and says yes with
	 * `setDerived` once it draws a column.
	 */
	claimDerived(markId: string, axis: ExtentOptions['axis']): void {
		const source = extentSource(markId, axis);
		if (!this.#datetimeExtents.has(source)) this.#derived.add(source);
	}

	/** Whether every mark on the scale is derived, so its GPU origin may move. */
	get allDerived(): boolean {
		return this.#allDerived;
	}

	/**
	 * For a test page: how often the guard stopped the origin from moving
	 * (a mark not derived joined, or one stopped being), how often that put
	 * it back to 0, and what did so last.
	 */
	guardStats = { offs: 0, resets: 0, last: '' };

	#guardOrigin(why = ''): void {
		const was = this.#allDerived;
		let all = this.#datetimeExtents.size > 0;
		for (const source of this.#datetimeExtents.keys()) {
			if (!this.#derived.has(source)) {
				all = false;
				break;
			}
		}
		this.#allDerived = all;
		if (was && !all) {
			this.guardStats.offs++;
			this.guardStats.last = why;
		}
		if (!all && this.#gpuOrigin !== 0) {
			this.guardStats.resets++;
			this.setGpuOrigin(0);
		}
	}

	/** Linear in offsets, counted from the GPU origin. */
	protected override transformForGpu(min: number, max: number, out: GpuScaleState): void {
		const g = this.#gpuOrigin;
		const range = max - min;
		out.domainMin = min - g;
		out.domainMax = max - g;
		out.domainScale = range === 0 ? 0 : 1 / range;
		out.p4 = 0;
	}

	// ===========================================================================
	// DATETIME EXTENT MANAGEMENT
	// ===========================================================================

	/**
	 * Register a mark's datetime extent.
	 * Computes t0, converts all extents to offsets, updates parent.
	 */
	addDatetimeExtent(
		datetimeRange: [Date | number | bigint | string, Date | number | bigint | string],
		markId: string,
		options: ExtentOptions = {}
	): void {
		const minDate = toDate(datetimeRange[0]);
		const maxDate = toDate(datetimeRange[1]);
		const source = extentSource(markId, options.axis);
		this.#datetimeExtents.set(source, [minDate, maxDate]);
		// A mark that has not said it is derived: the GPU origin goes back to 0.
		this.#guardOrigin(`extent: ${source}`);

		// Recompute t0 (marks re-query their offsets when it changes)
		this.#recomputeT0();

		this.domainSources.setData(source, minDate.getTime(), maxDate.getTime());
		this.refreshExtent(options.instant ?? false);
	}

	/**
	 * A data extent in offsets from t0, from a caller that does not know the
	 * axis is a time axis (a sidecar's aggregates). It joins the domain
	 * without moving t0. Before there is an origin, an offset names no
	 * instant: ignored.
	 */
	override addMark(range: number[], identifier: string, options: ExtentOptions = {}): this {
		if (range.length === 0 || !this.#t0) return this;
		const [lo, hi] = this.#offsetsToMs(Math.min(...range), Math.max(...range));
		this.domainSources.setData(extentSource(identifier, options.axis), lo, hi);
		this.refreshExtent(options.instant ?? false);
		return this;
	}

	/**
	 * A mark's fit, in offsets from t0. Joins the domain's fit layer in epoch
	 * ms and does not move t0: a fit within a zoomed window must not re-base
	 * the axis. Before there is an origin, ignored.
	 */
	override setFit(
		range: readonly [number, number],
		identifier: string,
		options: ExtentOptions = {}
	): void {
		if (!this.#t0) return;
		const [lo, hi] = this.#offsetsToMs(range[0], range[1]);
		this.domainSources.setFit(extentSource(identifier, options.axis), lo, hi);
		this.refreshExtent(options.instant ?? false, true);
	}

	#offsetsToMs(lo: number, hi: number): [number, number] {
		const t0 = this.#t0!.getTime();
		const unitMs = this.#unit * 1000;
		return [t0 + lo * unitMs, t0 + hi * unitMs];
	}

	/**
	 * Register a mark's extent using offset values (seconds from t0).
	 * Useful when data is already in offset form (e.g., from binned queries).
	 * Converts offsets back to datetimes and delegates to addDatetimeExtent.
	 */
	addOffsetExtent(
		offsetRange: [number, number],
		markId: string,
		options: ExtentOptions = {}
	): void {
		if (!this.#t0) {
			console.warn(`[TimeScaleState] Cannot add offset extent: t0 not set yet`);
			return;
		}
		const minDate = this.offsetToDate(offsetRange[0])!;
		const maxDate = this.offsetToDate(offsetRange[1])!;
		this.addDatetimeExtent([minDate, maxDate], markId, options);
	}

	/**
	 * Remove a mark's datetime extent, and the origin it set with it.
	 * (`removeMark` takes the mark's range out of the domain and leaves t0.)
	 */
	removeDatetimeExtent(markId: string): void {
		for (const source of extentSources(markId)) {
			this.#datetimeExtents.delete(source);
			this.#derived.delete(source);
		}
		this.#guardOrigin(`removed: ${markId}`);

		if (this.#datetimeExtents.size === 0) {
			this.#t0 = null;
			this.invalidateTicks();
		} else {
			this.#recomputeT0();
		}

		super.removeMark(markId);
	}

	/**
	 * Time-aware nice: the union in epoch ms rounded to calendar boundaries,
	 * as offsets from t0.
	 */
	protected override niceExtent(lo: number, hi: number, out: Float64Array): void {
		const [niceMin, niceMax] = scaleUtc()
			.domain([new Date(lo), new Date(hi)])
			.nice()
			.domain();
		const t0 = this.#t0?.getTime() ?? 0;
		const unitMs = this.#unit * 1000;
		out[0] = (niceMin.getTime() - t0) / unitMs;
		out[1] = (niceMax.getTime() - t0) / unitMs;
	}

	/**
	 * A pinned end, a Date, an ISO string or epoch milliseconds, as an offset
	 * from the origin. Before the data gives an origin there is none, and the
	 * end applies once it does: the axis shows nothing until then anyway.
	 */
	protected override pinnedToScale(value: unknown): number | null {
		if (!this.#t0) return null;
		const ms =
			value instanceof Date
				? value.getTime()
				: typeof value === 'number' || typeof value === 'string'
					? toDate(value).getTime()
					: NaN;
		if (Number.isFinite(ms)) return (ms - this.#t0.getTime()) / (this.#unit * 1000);
		this.warnPinned(`has an end that is not a date (${String(value)})`);
		return null;
	}

	// ===========================================================================
	// CONVERSION UTILITIES
	// ===========================================================================

	/**
	 * Convert an offset (seconds from t0) to a Date object.
	 */
	offsetToDate(offset: number): Date | null {
		if (!this.#t0) return null;
		return new Date(this.#t0.getTime() + offset * this.#unit * 1000);
	}

	/**
	 * Convert a Date object to an offset (seconds from t0).
	 */
	dateToOffset(date: Date | number | bigint | string): number | null {
		if (!this.#t0) return null;
		const dateMs = toDate(date).getTime();
		return (dateMs - this.#t0.getTime()) / (this.#unit * 1000);
	}

	// ===========================================================================
	// D3 TIME SCALE INTERFACE
	// ===========================================================================

	/**
	 * Generate calendar-nice tick values in offset space.
	 */
	protected override ticksFor(min: number, max: number, count: number): number[] {
		if (!this.#t0) return [];

		const minDate = new Date(this.#t0.getTime() + min * this.#unit * 1000);
		const maxDate = new Date(this.#t0.getTime() + max * this.#unit * 1000);

		const timeScale = scaleUtc().domain([minDate, maxDate]);
		const dateTicks = timeScale.ticks(count);

		// Convert Date ticks back to offsets
		const t0Ms = this.#t0.getTime();
		const unitMs = this.#unit * 1000;
		return dateTicks.map((d) => (d.getTime() - t0Ms) / unitMs);
	}

	/**
	 * Returns a formatter function that converts offsets to datetime strings.
	 * Uses d3's multi-resolution time format (adapts to zoom level).
	 */
	tickFormat(): (offset: number) => string {
		this._version; // Svelte reactivity dependency (must be before #t0 check)
		if (!this.#t0) return (v: number) => String(v);
		const [renderMin, renderMax] = this.domainForReactivity;
		const minDate = new Date(this.#t0.getTime() + renderMin * this.#unit * 1000);
		const maxDate = new Date(this.#t0.getTime() + renderMax * this.#unit * 1000);

		const d3Formatter = scaleUtc().domain([minDate, maxDate]).tickFormat();
		const t0Ms = this.#t0.getTime();
		const unitMs = this.#unit * 1000;

		return (offset: number) => {
			const date = new Date(t0Ms + offset * unitMs);
			return d3Formatter(date);
		};
	}

	/**
	 * Format a single offset value to a datetime string.
	 * Uses d3's multi-resolution tick format (adapts to zoom level).
	 */
	formatValue(offset: number): string {
		return this.formatTooltipValue(offset);
	}

	/**
	 * Format an offset for tooltip display.
	 * Shows all precision present in the data — never drops detail.
	 */
	formatTooltipValue(offset: number): string {
		const date = this.offsetToDate(offset);
		return date ? formatDate(date) : String(offset);
	}

	// ===========================================================================
	// PRIVATE
	// ===========================================================================

	/**
	 * Recompute t0 from all datetime extents.
	 * A changed t0 makes every offset another date: ticks are invalidated, and marks rebuild their offset select from it.
	 */
	#recomputeT0(): void {
		let minMs = Infinity;
		for (const [minDate] of this.#datetimeExtents.values()) {
			minMs = Math.min(minMs, minDate.getTime());
		}

		// A whole second: SQL subtracts the origin in whole seconds, and an
		// origin with a fraction put every JS offset (ticks, tooltips, pins,
		// brush dates) that fraction away from the rows SQL computed.
		const newT0 = new Date(Math.floor(minMs / 1000) * 1000);

		if (this.#t0 && this.#t0.getTime() === newT0.getTime()) return;

		this.#t0 = newT0;
		// Every offset is another instant now, the GPU origin's too: from t0 again
		// (the marks re-query their offsets, and derive for it).
		// A derived column is seconds from t0 + the GPU origin: behind now,
		// whatever that origin was.
		const moved = this.#gpuOrigin !== 0 || this.#queryOriginNow !== 0;
		// The query origin likewise: from t0, until the view as drawn says
		// otherwise (drawnDomainMoved, which writing the params again asks).
		this.#queryOriginNow = 0;
		this.#queryOrigin = 0;
		this.#gpuOrigin = 0;
		this.#gpuOriginSeen = 0;
		this.#gpuOriginVersion++;
		// The params were counted from the old origin. A view held from outside
		// (setExternalDomain) is not reset by the new extent, so nothing else
		// would write them again. Only when an origin moved: from 0 they are
		// unchanged.
		if (moved) this.refreshGpuState();
		// The same offsets are other dates now: ticks and labels kept by domain are stale.
		this.invalidateTicks();
	}
}

/**
 * What to add to an offset on `from` to name the same instant on `to`. A time
 * scale counts from its own origin t0 (its marks' earliest date), so two time
 * scales (two date columns, or one column on two tables) disagree by the gap
 * between their origins: a window copied between them as raw offsets lands
 * shifted. 0 when either is not a time scale (offsets are values there); null
 * while either time scale has no origin yet, when an offset names no instant.
 */
export function originShift(from: LinearScaleState, to: LinearScaleState): number | null {
	if (!(from instanceof TimeScaleState) || !(to instanceof TimeScaleState)) return 0;
	if (from === to) return 0;
	const origin = from.t0;
	return origin && to.t0 ? to.dateToOffset(origin) : null;
}

// =============================================================================
// HELPERS
// =============================================================================

/**
 * Convert various datetime representations to a Date object.
 * Handles: Date, number (ms), BigInt (microseconds from Arrow), string.
 */
function toDate(value: Date | number | bigint | string): Date {
	if (value instanceof Date) return value;
	if (typeof value === 'number') return new Date(value);
	if (typeof value === 'bigint') return new Date(Number(value / 1000n)); // microseconds → ms
	return new Date(value);
}
