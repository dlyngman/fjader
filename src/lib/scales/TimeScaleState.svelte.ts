// =============================================================================
// TimeScaleState.svelte.ts - Time scale drawn as offsets from an origin t0
// =============================================================================

import { scaleUtc } from 'd3-scale';
import { untrack } from 'svelte';
import { LinearScaleState, extentSource, extentSources } from './LinearScaleState.svelte';
import type { ExtentOptions, LinearScaleOptions } from './LinearScaleState.svelte';
import type { GPUCoordinator } from '$lib/gpu/GPUCoordinator.svelte';
import { EasedValue } from '$lib/animation/EasedValue';
import { formatDate, utcFormatter } from './format-date';
import { rowsForStep, rowsOfSpecifier } from './date-rows';
import { PerView } from './point-format';
import { originFar, originFor } from './time-origin';
import type { GpuScaleState, ValueFormat } from './LinearScaleState.svelte';

/** The periods' glide once the axis rests: critically damped, there in about 150 ms. */
const PERIOD_GLIDE = { stiffness: 1700, precision: 0.01 };

/** By a period's text: the first tick in it, and what its label rides with. */
type PeriodAnchors = Map<string, { first: number; anchor: number }>;

/** A time axis's ticks in two rows (TimeScaleState.tickRows). */
export interface TickRows {
	/** The first row: a tick's own label. */
	format: (offset: number) => string;
	/**
	 * The second: each period, the index of the first tick in it, and the offset
	 * its label rides with while the axis moves (periodGlide).
	 */
	periods: { tick: number; text: string; anchor: number }[];
}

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
		this.#glide = new EasedValue(1, {
			loop: gpuCoordinator,
			...PERIOD_GLIDE,
			charts: () => options.registry?.chartsUsing(this) ?? [],
			write: (value) => (this.#glideDrawn = value)
		});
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
	 * The point the GPU counts this scale's charts from, in seconds from t0: a
	 * whole number. An f32 of seconds from t0 is too coarse far from it (32 s
	 * ten years out), so the charts' params are the domain less this: numbers
	 * near the view, which an f32 holds exactly enough. It follows the query
	 * origin, after a frame's submit (GPUCoordinator: setGpuOrigin). Every mark
	 * and guide layer on a time scale says the origins its values count from
	 * (RendererCommit.originX) and is drawn through params counted from those:
	 * this is only the default for a layer that says none, and nothing in
	 * Svelte reads it.
	 *
	 * The GPU's alone: t0, the domain, ticks, labels, brushes and bins are in
	 * seconds from t0 and do not know of it.
	 */
	#gpuOrigin = 0;

	/** The GPU origin: for a frame's own code (packing params, layer shifts). Not reactive. */
	get gpuOriginNow(): number {
		return this.#gpuOrigin;
	}

	/** Move the GPU origin, outside a frame. Returns whether it moved. */
	setGpuOrigin(seconds: number): boolean {
		if (!Number.isFinite(seconds) || seconds === this.#gpuOrigin) return false;
		this.#gpuOrigin = seconds;
		this.refreshGpuState();
		return true;
	}

	// --- An origin near the view, for a mark's query to count from ---

	#queryOriginNow = 0;
	#queryOrigin = $state(0);

	/**
	 * Where a mark that counts its time channels from an origin of its own
	 * (QueryParts.timeOrigins) counts them from, in seconds from t0: 0 while
	 * the target view is within 64 view-widths of t0 (an f32 is then good to
	 * a hundredth of a pixel, and the query is the one it always was), else a
	 * multiple of a power of two seconds near the target's middle (originFor).
	 * It moves only when the target has gone more than 64 widths from it, back
	 * to 0 where that is near enough (targetMoved): an animated jump of any
	 * length moves it once, a drag-pan at depth once every 64 screens, a
	 * zoom-out not at all.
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
	 * Wherever the target is written (a pan, a zoom, a domain set, a tween
	 * segment, a grab), not per frame of the motion toward it: the origin is
	 * keyed to the view the scale is heading to, like every other
	 * view-dependent query input, so an animated jump of any length moves it
	 * once, and every mark re-queries once. A compare or two; state is
	 * written only when the origin moves.
	 *
	 * In flight, the drawn view is far from this origin: a result that lands
	 * mid-jump is counted from the target's origin, and `value − origin` is an
	 * f32 good to about (distance in drawn view-widths) × 2⁻²⁴ × plot width:
	 * ~15 px flying past at speed on an 8-year jump at a 1 h view, shrinking to
	 * the 64-width bound (a hundredth of a pixel) as the spring settles. At
	 * rest and while drag-panning (a drag writes the target as it goes),
	 * marks are exact.
	 */
	protected override targetMoved(min: number, max: number): void {
		if (!this.#t0) return;
		const span = max - min;
		if (!originFar(min, span, this.#queryOriginNow)) return;
		const next = originFar(min, span, 0) ? originFor(min, span) : 0;
		if (next === this.#queryOriginNow) return;
		this.#queryOriginNow = next;
		this.#queryOrigin = next;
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
		}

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
	 * Offsets as datetime strings: d3's multi-resolution format (adapts to the
	 * zoom), or a d3 time specifier where one is set (`"%b %Y"`), in UTC.
	 * Where two ticks would read alike in the specifier, d3's: a date has no
	 * decimals to add (#tellsTicks).
	 */
	protected override buildTickFormat(
		count: number = 5,
		specifier?: string
	): (offset: number) => string {
		if (!this.#t0) return (v: number) => String(v);
		const [renderMin, renderMax] = this.domainForReactivity;
		if (specifier && this.#tellsTicks.of(specifier, renderMin, renderMax, count)) {
			const fmt = utcFormatter(specifier);
			return (offset: number) => {
				const date = this.offsetToDate(offset);
				return date ? fmt(date) : String(offset);
			};
		}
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
	 * The ticks `values` (of `count` asked for) in two rows (date-rows.ts): how
	 * each is written, and the periods they are in, each at its first tick. In
	 * an author's specifier with a `\n` while that tells the ticks apart, else in
	 * the rows their step asks for. Reads the drawn view, with no dependency on
	 * it: the ticks change when the rows do.
	 */
	tickRows(values: readonly number[], count: number, specifier: string | null): TickRows {
		const [min, max] = untrack(this.#view);
		const own = specifier === null ? null : rowsOfSpecifier(specifier);
		let step = Infinity;
		for (let i = 1; i < values.length; i++) step = Math.min(step, values[i] - values[i - 1]);
		if (step === Infinity) step = (max - min) / Math.max(1, count);
		const rows =
			own && this.#tellsTicks.of(specifier!, min, max, count)
				? own
				: // Rounded: an offset is seconds, and a day of them can be a hair short.
					rowsForStep(Math.round(step * this.#unit * 1000));
		const periods: TickRows['periods'] = [];
		const key = `${count} ${specifier}`;
		const before = this.#anchors.get(key);
		const anchors: PeriodAnchors = new Map();
		this.#anchors.set(key, anchors);
		if (rows.second) {
			const write = this.#offsetFormat(rows.second);
			let last: string | null = null;
			for (let tick = 0; tick < values.length; tick++) {
				const text = write(values[tick]);
				if (text !== last) {
					const first = values[tick];
					const anchor = (this.#moving ? before?.get(text)?.anchor : undefined) ?? first;
					anchors.set(text, { first, anchor });
					periods.push({ tick, text, anchor });
				}
				last = text;
			}
		}
		return { format: this.#offsetFormat(rows.first), periods };
	}

	// --- The periods' labels while the axis moves ---
	//
	// At rest a period is said under the first tick in it. That tick changes as
	// the axis moves, and the label would jump from one to the next: it rides
	// with the one it was under (its anchor), which the shader stops at the
	// plot's left edge, and glides under the first tick once the axis rests.

	/** By tick count and format, as asked for: each period's first tick when last written, and its anchor. */
	#anchors = new Map<string, PeriodAnchors>();
	/** From when the axis starts to move until its labels have glided back. */
	#moving = false;
	#glide: EasedValue;
	#glideDrawn = $state(1);

	/** How far the labels are from their anchors (0) to their first ticks (1). */
	get periodGlide(): number {
		return this.#glideDrawn;
	}

	protected override movingChanged(moving: boolean): void {
		if (moving) {
			if (this.#moving && this.#glide.now > 0) this.#regrab();
			this.#moving = true;
			if (this.#anchors.size > 0) this.#glide.set(0);
			return;
		}
		let away = false;
		for (const anchors of this.#anchors.values()) {
			for (const { first, anchor } of anchors.values()) away ||= first !== anchor;
		}
		if (away) this.#glide.easeTo(1, this.#glided);
		else {
			this.#moving = false;
			this.#glide.set(1);
		}
	}

	/** The labels are under their first ticks: the ticks are written again, anchored there. */
	#glided = (): void => {
		this.#moving = false;
		super.invalidateTicks();
	};

	/** The axis moves again as they glide: each rides on from where it is. */
	#regrab(): void {
		const min = this.domain.current[0];
		const glide = this.#glide.now;
		for (const anchors of this.#anchors.values()) {
			for (const at of anchors.values()) {
				const from = Math.max(at.anchor, min);
				at.anchor = from + (at.first - from) * glide;
			}
		}
		super.invalidateTicks();
	}

	override destroy(): void {
		this.#glide.stop();
		super.destroy();
	}

	/** A specifier's formatter of offsets: the same function until the origin moves. */
	#offsetFormat(specifier: string): (offset: number) => string {
		let format = this.#offsetFormats.get(specifier);
		if (!format) {
			const write = utcFormatter(specifier);
			format = (offset: number) => {
				const date = this.offsetToDate(offset);
				return date ? write(date) : String(offset);
			};
			this.#offsetFormats.set(specifier, format);
		}
		return format;
	}
	#offsetFormats = new Map<string, (offset: number) => string>();

	/** An offset for tooltip display: as formatValue, in the chart axis's format where one is given. */
	formatTooltipValue(offset: number, format: ValueFormat | null = null): string {
		return this.formatValue(offset, format);
	}

	/**
	 * One offset for point display: all the precision present in the data,
	 * never dropping detail, or the d3 time specifier where one is set and the
	 * axis's ticks are written in it (#tellsTicks).
	 */
	protected override formatPointValue(offset: number, specifier?: string): string {
		const date = this.offsetToDate(offset);
		if (!date) return String(offset);
		if (!specifier) return formatDate(date);
		// Untracked: a readout is written again when its value is, not on every
		// frame of a zoom.
		const view = untrack(this.#view);
		return this.#tellsTicks.of(specifier, view[0], view[1], null)
			? utcFormatter(specifier)(date)
			: formatDate(date);
	}
	#view = () => this.domain.current;

	/**
	 * Whether a specifier writes no two ticks of the view alike: not `%b %Y`
	 * zoomed in to days, nor `%H:%M` zoomed out past one. With fewer than two
	 * ticks, whether it tells the view's ends apart.
	 */
	#tellsTicks = new PerView((specifier, min, max, count) => {
		const fmt = utcFormatter(specifier);
		const ticks = this.ticksFor(min, max, count);
		const labels = (ticks.length < 2 ? [min, max] : ticks).map((v) => fmt(this.offsetToDate(v)!));
		return new Set(labels).size === labels.length;
	});

	/** The origin moved: the same offsets are other dates. */
	protected override invalidateTicks(): void {
		this.#tellsTicks.invalidate();
		this.#offsetFormats.clear();
		this.#anchors.clear();
		super.invalidateTicks();
	}

	/** A custom format function on a time axis is handed the instant, as a Date. */
	protected override adaptCustomFormat(fn: (value: unknown) => string): (offset: number) => string {
		let adapted = this.#adapted.get(fn);
		if (!adapted) {
			adapted = (offset: number) => {
				const date = this.offsetToDate(offset);
				return date ? fn(date) : String(offset);
			};
			this.#adapted.set(fn, adapted);
		}
		return adapted;
	}
	#adapted = new WeakMap<(value: unknown) => string, (offset: number) => string>();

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

		const oldT0 = this.#t0;
		if (oldT0 && oldT0.getTime() === newT0.getTime()) return;

		this.#t0 = newT0;
		if (oldT0) {
			// Every offset names another instant now. What the scale holds in
			// offsets (the drawn and target views, the extent, the selection)
			// moves by the change, so it stays on its instants: a view held from
			// outside (setExternalDomain) does not sweep back across the gap, and
			// a linked chart finds the same window and is not set again.
			this.shiftOffsets((oldT0.getTime() - newT0.getTime()) / (this.#unit * 1000));
			// The origins were counted from the old t0: from the new one, picked
			// afresh from the target below (the marks re-query for the new t0
			// anyway), the GPU's from t0 until the next submit moves it.
			this.#gpuOrigin = 0;
			this.#queryOriginNow = 0;
			// The params were counted from the old t0 and the old view.
			this.refreshGpuState();
		}
		// Also on the first t0: a target set before it (a domain set, an initial
		// view) had no origin to key.
		this.targetMovedNow();
		if (this.#queryOrigin !== this.#queryOriginNow) this.#queryOrigin = this.#queryOriginNow;
		// The same offsets are other dates now: ticks and labels kept by domain are stale.
		this.invalidateTicks();
	}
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
