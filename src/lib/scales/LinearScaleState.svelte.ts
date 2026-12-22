// =============================================================================
// LinearScaleState.svelte.ts - Refactored with SpringPair physics
// =============================================================================

import { noteTransition, transitionsObserved } from '$lib/animation/transition-log';
import { scaleLinear } from 'd3-scale';
import type { ScaleLinear, ScaleContinuousNumeric } from 'd3-scale';
import { extent as d3Extent, tickStep } from 'd3-array';
import { DT, Spring, SpringPair, SPRING_PRESETS } from '$lib/animation';
import { finerFormat, tickSpecifier } from './point-format';
import { ContinuousDomain, applyPins, fitHolds } from './ContinuousDomain';
import type { GPUCoordinator } from '$lib/gpu/GPUCoordinator.svelte';
import { untrack } from 'svelte';

/**
 * A value format, as an axis's tickFormat gives it: a d3 specifier, applied
 * as the scale type formats (`'$,.0f'`, a time axis's `'%b %Y'`), or a
 * function (a time axis hands it a Date).
 */
export type ValueFormat = string | ((value: unknown) => string);
import { countScaleRead, READ_LINEAR } from './debug/scale-reads.svelte';
import { LINEAR_SPACE, toSpace, type ScaleSpace } from './scale-space';
import { Claims, tighter, wider, type PinnedRange } from './claims';
import { HoverPoint } from './HoverPoint.svelte';

/** How far past the data a user may pan, in data widths (`xPanLimit` unset). */
export const DEFAULT_PAN_LIMIT = 10;
/**
 * The largest value a log or symlog axis pans to: ticks and marks reach the GPU
 * as f32, and past this they are all Infinity, in one place while the axis moves.
 */
export const MAX_SHOWN = 3.4028234663852886e38;
/** How many times a user may zoom into the data extent (`xZoomLimit` unset). */
export const DEFAULT_ZOOM_LIMIT = 100;

// =============================================================================
// SPRING STIFFNESS PRESETS FOR SCALE INTERACTIONS
// =============================================================================
/**
 * When a unit-change tween is at rest: its coordinates are in units of the
 * plot's height, so 1e-4 is about a twentieth of a pixel on a 500 px plot.
 */
const TWEEN_PRECISION = 1e-4;

/**
 * When the domain spring is at rest, as fractions of the target's span in
 * spring space: each end within span × REST_POSITION of its target (a
 * hundredth of a pixel on a 1000 px axis), moving slower than
 * span × REST_VELOCITY per second. The end is then snapped onto the target.
 */
const REST_POSITION = 1e-5;
const REST_VELOCITY = 1e-4;

/**
 * The floor of a tween's `a` (target width over drawn width): the drawn
 * domain at most 1e4 times the target's width, which is far past anything a
 * rebin produces, and keeps the width finite and positive.
 */
const TWEEN_MIN_A = 1e-4;

const SCALE_SPRING_PRESETS = {
	default: SPRING_PRESETS.default.stiffness, // 400 - general animations
	pan: SPRING_PRESETS.pan.stiffness, // 600 - responsive dragging
	zoom: SPRING_PRESETS.zoom.stiffness, // 400 - smooth zoom
	reset: SPRING_PRESETS.reset.stiffness, // 150 - gentle reset animation
	externalDomain: 600 // Brush-driven domain tracking (snappy, like pan)
};

// =============================================================================
// TYPES
// =============================================================================

/** The axis a mark's extent is drawn on, where one scale can be both. */
export type ExtentAxisName = 'x' | 'y';

export interface ExtentOptions {
	instant?: boolean;
	axis?: ExtentAxisName;
}

/** Where a mark's extent on `axis` is kept: the mark id, with the axis when given. */
export function extentSource(identifier: string, axis?: ExtentAxisName): string {
	return axis ? `${identifier}@${axis}` : identifier;
}

/** The sources `identifier` may hold on `axis`, or on any axis (and none). */
export function extentSources(identifier: string, axis?: ExtentAxisName): string[] {
	return axis
		? [extentSource(identifier, axis)]
		: [identifier, extentSource(identifier, 'x'), extentSource(identifier, 'y')];
}

export interface LinearScaleOptions {
	/** Who to ask which charts use this scale. Set by ScaleRegistry. */
	registry?: { chartsUsing(scale: unknown): string[] } | null;
	disableZoom?: boolean;
}

/** What a chart's axis asks of its scale (LinearScaleState.claim). */
export interface AxisClaim {
	zoomLimit?: number;
	panLimit?: number;
	disableZoom?: boolean;
	pinned?: PinnedRange | null;
}

interface PanContext {
	/** The domain as grabbed, in spring space: a drag moves it by whole pixels there. */
	initialMin: number;
	initialMax: number;
	/** The plot's size along the axis, in the pointer's pixels. */
	screenSize: number;
	axis: 'x' | 'y';
	startScreenPos: number;
}

export interface GpuScaleState {
	domainMin: number;
	domainMax: number;
	domainScale: number;
	p4: number; // scale-type-specific: symlog constant C, 0 for linear/log/time
}

/**
 * One tick as the axis and the grid draw it (`tickFrame`): its value, where it
 * sits along the plot (0 at the domain's min, 1 at its max: the scale's own
 * linear space, so log and time are exact), its opacity, and whether it
 * belongs to the set being faded in (the one at rest once the change ends).
 */
export interface TickEntry {
	value: number;
	position: number;
	alpha: number;
	target: boolean;
}

/** A frozen tick set of a crossfade: its domain in spring space, its values, its opacity. */
interface TickSet {
	lo: number;
	hi: number;
	values: number[];
}

/**
 * One count's crossfade: its sets, the segment they were frozen for, each
 * tick's opacity when that segment began (by tickId), and the last frame built.
 */
interface TickFade {
	segment: number;
	sets: TickSet[];
	alpha0: Map<string, number>;
	version: number;
	frame: TickEntry[];
	/** Each frame entry's opacity when the segment began, by index. */
	a0: number[];
	/** Whether `frame` holds this segment's entries (built once per segment). */
	built: boolean;
}

/**
 * One count's ticks at rest: the frame, the render domain it was positioned
 * for, and for a plain linear scale the tick spec its values came from.
 */
interface RestTicks {
	frame: TickEntry[];
	min: number;
	max: number;
	/** d3's tick spec (i1, i2, inc) of `frame`, or NaN when not known. */
	spec: Float64Array;
	/** Set when `frame`'s values change (from a counter that only grows): what tickFormatFor keys on. */
	revision: number;
}

const E10 = Math.sqrt(50);
const E5 = Math.sqrt(10);
const E2 = Math.sqrt(2);

/**
 * d3-array's tickSpec (3.2.4), written into \`out\` instead of a new array:
 * the ticks d3 gives for [start, stop] are exactly i1..i2 at inc, so an
 * unchanged spec is unchanged ticks, found with no allocation. Kept verbatim
 * so it agrees with d3 to the bit; start < stop, count > 0.
 */
function tickSpecInto(start: number, stop: number, count: number, out: Float64Array): void {
	const step = (stop - start) / Math.max(0, count);
	const power = Math.floor(Math.log10(step));
	const error = step / Math.pow(10, power);
	const factor = error >= E10 ? 10 : error >= E5 ? 5 : error >= E2 ? 2 : 1;
	let i1: number, i2: number, inc: number;
	if (power < 0) {
		inc = Math.pow(10, -power) / factor;
		i1 = Math.round(start * inc);
		i2 = Math.round(stop * inc);
		if (i1 / inc < start) ++i1;
		if (i2 / inc > stop) --i2;
		inc = -inc;
	} else {
		inc = Math.pow(10, power) * factor;
		i1 = Math.round(start / inc);
		i2 = Math.round(stop / inc);
		if (i1 * inc < start) ++i1;
		if (i2 * inc > stop) --i2;
	}
	if (i2 < i1 && 0.5 <= count && count < 2) return tickSpecInto(start, stop, count * 2, out);
	out[0] = i1;
	out[1] = i2;
	out[2] = inc;
}

/** Two sets' ticks within this share of the plot are one tick (a value in both). */
const SAME_TICK = 1e-3;

/** Two pinned domains alike: the same ends, a Date by its time. */
function samePinned(
	a: readonly [unknown, unknown] | null,
	b: readonly [unknown, unknown] | null
): boolean {
	if (a === null || b === null) return a === b;
	const same = (x: unknown, y: unknown) =>
		(x ?? null) === (y ?? null) ||
		(x instanceof Date && y instanceof Date && x.getTime() === y.getTime());
	return same(a[0], b[0]) && same(a[1], b[1]);
}

/** A tick as drawn: its value at its place (to SAME_TICK), whichever sets it is in. */
const tickId = (value: number, position: number) => `${value}@${Math.round(position / SAME_TICK)}`;

/**
 * How long the axis crossfade takes, in seconds: its own clock, not the
 * tween's. The ticks do not move while they fade, so they need not keep the
 * bars' pace; on the tween's spring the fade ran in about 110 ms and read as
 * the values just appearing. Tuned on device.
 */
export const FADE_SECONDS = 0.4;

/**
 * How far a crossfade has gone at its clock's progress `p` (elapsed over
 * FADE_SECONDS): smootherstep, 6p⁵ − 15p⁴ + 10p³. One curve for both sets,
 * so their shares always add up and the axis never empties; flat at both
 * ends, so a run of rebins, each restarting the clock, changes little in its
 * first moments instead of flashing; steep in the middle, so the two sets are
 * both strong only briefly (at p = 0.3 the incoming set is at 16%, where a
 * linear fade shows 30%).
 */
export const fadeProgress = (f: number) => {
	const t = Math.min(1, Math.max(0, f));
	return t * t * t * (t * (6 * t - 15) + 10);
};

/**
 * A unit-change tween as morphing marks read it (`LinearScaleState.tween`).
 * A new `segment` means the domain retargeted: re-anchor from what is on
 * screen. `f` is the progress this frame was rendered at; `targetParams` the
 * target domain as the shaders read it.
 */
export interface ScaleTween {
	segment: number;
	f: number;
	targetParams: GpuScaleState;
}

interface DomainAccessor {
	readonly current: Float64Array;
	readonly target: [number, number];
	/** The target domain in a reused buffer, for per-frame and per-query reads. */
	readonly targetBuffer: Float64Array;
	set(newValue: [number, number], options?: { instant?: boolean }): void;
}

/** The most a frame's wheel input zooms by, either way, as the log of the factor. */
const MAX_LOG_ZOOM = 700;

// =============================================================================
// LINEAR SCALE STATE CLASS
// =============================================================================
/**
 * LinearScaleState manages the animated domain of a linear scale.
 *
 * Uses SpringPair for physics simulation:
 * - springPair.a = domain minimum
 * - springPair.b = domain maximum
 *
 * Key features:
 * - Spring-based animation for smooth pan/zoom
 * - Shared across charts via ScaleRegistry
 * - GPU-ready state via gpuState object
 * - Domain limits and zoom constraints
 */
export class LinearScaleState {
	// --- Discriminant for union narrowing ---
	get scaleType(): 'linear' | 'time' | 'log' | 'symlog' {
		return 'linear';
	}

	/** The space this scale is linear in (scale-space.ts). One object, so reading it allocates nothing. */
	get space(): ScaleSpace {
		return LINEAR_SPACE;
	}

	/** Whether this scale supports interactive pan and zoom. */
	get supportsPanZoom(): boolean {
		return true;
	}

	// --- Scale type (for GPU registration) ---
	type: string = 'linear';

	// --- Svelte Reactive State ---
	name: string = $state('');
	ready: boolean = $state(false);
	/** Where the pointer is on this axis, in any chart sharing it. */
	readonly hover = new HoverPoint();
	get currentDataPoint(): number | null {
		return this.hover.value;
	}

	/** Reactivity trigger, bumped when render state changes (every animated frame). Read through the accessor, which the measuring counter sees (debug/scale-reads). */
	#version = $state(0);
	get _version(): number {
		countScaleRead(READ_LINEAR);
		return this.#version;
	}
	set _version(value: number) {
		this.#version = value;
	}
	_targetVersion: number = $state(0); // Increments only when target changes, not every frame

	/**
	 * The ticks' signal: bumped when a tick consumer's ticks change, not on
	 * every frame of a pan. At rest and through a gesture that is when the tick
	 * set changes for a count some consumer asked for (#restTicks); through a
	 * crossfade, every frame (its opacities move); and on a discrete change (an
	 * instant domain, a crossfade's start or end, invalidated ticks). What
	 * `tickFrame`, `tickFormatFor` and `crossfading` read, so an axis or grid
	 * drawn on the GPU (tick values projected by the shader) re-runs only then.
	 */
	#ticksVersion = $state(0);
	get _ticksVersion(): number {
		countScaleRead(READ_LINEAR);
		return this.#ticksVersion;
	}
	/** Frames rendered: what a crossfade's frame is kept by, read without subscribing. */
	#frameNo = 0;
	/** Set by #checkTicks when a cached count's ticks moved this frame. */
	#ticksMoved = false;
	/** For each cached count: whether its ticks change at the domain drawn now (no allocation). */
	#checkTicks = (rest: RestTicks, count: number): void => {
		if (this.#ticksMoved) return;
		const min = this.#renderMin;
		const max = this.#renderMax;
		if (rest.min === min && rest.max === max) return;
		const plain = this.ticksFor === LinearScaleState.prototype.ticksFor;
		if (!plain || !(count > 0 && min < max && Number.isFinite(min) && Number.isFinite(max))) {
			// Log, symlog and time ticks are not known without making them: as
			// before, their consumers re-read on every frame the domain moves.
			this.#ticksMoved = true;
			return;
		}
		const spec = this.#specScratch;
		tickSpecInto(min, max, count, spec);
		if (spec[0] !== rest.spec[0] || spec[1] !== rest.spec[1] || spec[2] !== rest.spec[2])
			this.#ticksMoved = true;
	};

	/** Bump the ticks' signal if a crossfade runs or a consumer's ticks moved (#checkTicks). */
	#signalTicks(): void {
		if (this.#crossfading) {
			this.#ticksVersion++;
			return;
		}
		this.#ticksMoved = false;
		this.#restTicks.forEach(this.#checkTicks);
		if (this.#ticksMoved) this.#ticksVersion++;
	}

	// --- Identity ---
	id: string;

	// --- Spring Physics ---
	#springPair: SpringPair;
	#springOutput: Float64Array = new Float64Array(2);
	/** For reads of the current or target endpoints (#currentSpring, #targetSpring). */
	#springOutputScratch: Float64Array = new Float64Array(2);

	//
	#domainCurrentBuffer: Float64Array = new Float64Array(2);
	#domainTargetBuffer: Float64Array = new Float64Array(2);
	#clampResult = { min: 0, max: 0 };

	// --- Cached Render Values (updated via updateRenderState) ---
	#renderMin: number = 0;
	#renderMax: number = 1;

	// --- Extent ---
	/** What the marks registered: data and fit layers per source (ContinuousDomain). */
	#domain = new ContinuousDomain({
		sanitize: (value) => this.sanitizeValue(value),
		nice: (lo, hi, out, round) => this.niceExtent(lo, hi, out, round)
	});
	/** The niced union of the sources, in scale units: the extent before the pins. */
	#extent: Float64Array = new Float64Array(2);
	/** The extent with the pins in place (`effectiveExtent`), as of the last limits update. */
	#resolved: Float64Array = new Float64Array(2);
	#resolveScratch: Float64Array = new Float64Array(2);
	/** Set while a fit's change resets the view: it springs even to a domain that does not overlap. */
	#fitChange = false;

	// --- D3 Scale (reused to avoid allocation) ---
	#sharedScale: ScaleLinear<number, number> = scaleLinear();

	// --- GPU State (mutated in place for zero-alloc) ---
	gpuState = {
		domainMin: 0,
		domainMax: 1,
		domainScale: 1,
		p4: 0
	};

	/** Nesting of `discrete()` calls; an instant change while above 0 tweens (`#tweenTo`). */
	#foldDepth = 0;

	// --- Discrete change: the axis crossfade ---
	/**
	 * Whether the running tween is a discrete change, whose axis crossfades in
	 * place (`tickFrame`) instead of re-ticking live. Set by a segment a
	 * discrete change starts; a retarget mid-way (a fit, another rebin) keeps
	 * it; a gesture ends it (direct manipulation re-ticks live), and so does
	 * the tween's end.
	 */
	#crossfading = false;
	/** Frozen tick sets, per tick count asked for (the axis and the grid may differ). */
	#tickFades = new Map<number, TickFade>();
	/**
	 * The crossfade's own clock: seconds since the current segment began,
	 * advanced by `step()` at the fixed rate, and the progress this frame was
	 * drawn at (`updateRenderState`, extrapolated). The fade can outlast the
	 * tween: the scale keeps animating until it ends.
	 */
	#fadeElapsed = 0;
	#fadeRendered = 1;
	#tickScratch = new Float64Array(2);
	/** The ticks at rest, per count (tickFrame): rebuilt only when their values change. */
	#restTicks = new Map<number, RestTicks>();
	#specScratch = new Float64Array(3);
	/** The revisions handed to RestTicks: unique, so a dropped count's next frame is new too. */
	#tickRevision = 0;
	/**
	 * tickFormatFor's formatters with the tick revision each was made for, by
	 * count and then by format: consumers asking for different counts, or
	 * charts sharing this scale and formatting it each their own way, do not
	 * replace each other's. A specifier (or none) by value; a function by
	 * identity, weakly, so a chart's inline closure goes with the chart.
	 */
	#formatCache = new Map<
		number,
		Map<string | null, { fn: (value: number) => string; revision: number }>
	>();
	#fnFormatCache = new WeakMap<
		(value: unknown) => string,
		Map<number, { fn: (value: number) => string; revision: number }>
	>();
	/** Each chart's axis format on this scale, by chart id (setAxisFormat). */
	#axisFormats = new Map<string, ValueFormat>();
	/**
	 * The format the charts on this scale agree on, for a reader that passes
	 * none: the one set where every chart that set one set the same, else null
	 * (none set, or two disagree), whatever order they mounted in.
	 */
	#sharedFormat: ValueFormat | null = $state(null);

	// --- Unit-change tween ---
	/**
	 * A unit change's tween, while one runs: the render domain moves so every
	 * value on the scale travels linearly in pixels from where it was drawn to
	 * where the target domain puts it, on ONE progress `f: 0 → 1` (#tweenTo).
	 *
	 * In coordinates normalized to the target — `a = S · W`, `b = (A − c) · S`,
	 * with S = 1 / drawn width, A the drawn min, `c` and `W` the target's min
	 * and width, all in spring space — a value at `u = (g(v) − c) / W` sits at
	 * `a·u − b`. A segment fixes its start `(a₀, b₀)` and moves both on `f`:
	 * `a = a₀ + f·(1 − a₀)`, `b = b₀·(1 − f)`. So a value's position is
	 * `(1 − f)·n(D_start, v) + f·n(D_target, v)`: a straight line in pixels,
	 * and the progress marks morph on (`tween`), so a pure change of unit holds
	 * a bar's height exactly.
	 *
	 * A retarget (another rebin, a fit, a pan or zoom on this axis) starts a NEW
	 * SEGMENT from the domain drawn now, so positions stay continuous. Its
	 * starting velocity is fitted to the old motion (#tweenTo); exact on a
	 * zero-based axis, a small kink otherwise. Runs at the reset stiffness.
	 */
	#tween: Spring | null = null;
	/** The segment's start, in the target's coordinates. */
	#tweenA0 = 1;
	#tweenB0 = 0;
	#tweenPivot = 0;
	#tweenWidth = 1;
	/** Rest precision on `f`: TWEEN_PRECISION plot heights over the segment's longest path. */
	#tweenPrecision = TWEEN_PRECISION;
	/** What marks read (`tween`), mutated in place. `f` is the one this frame rendered. */
	#published: ScaleTween = {
		segment: 0,
		f: 0,
		targetParams: { domainMin: 0, domainMax: 1, domainScale: 1, p4: 0 }
	};

	// --- Constraints ---
	domainLimits = { min: -Infinity, max: Infinity, minWidth: 1e-10 };
	zoomLimits = { max: DEFAULT_PAN_LIMIT, min: DEFAULT_ZOOM_LIMIT }; // max = pan multiplier, min = zoom divisor
	disableZoom: boolean = false; // When true, user zoom/pan is ignored (for auto-scaling axes)

	// --- Selection Extent (set by IntervalX brush, consumed by useXSelection) ---
	// Pre-allocated buffer to avoid per-update GC pressure during continuous brush drag.
	// #selectionActive gates whether the extent is valid (replaces null vs non-null).
	#selectionBuffer = new Float64Array(2);
	#selectionActive: boolean = $state(false);
	#selectionVersion: number = $state(0); // bumped on value change to trigger effects
	#selectionSource: 'brush' | 'external' | null = $state(null);

	// --- External Domain (suppresses data-driven resetZoom while active) ---
	#externalDomainActive = false;

	// --- User Input Tracking (for fitDomain suppression) ---
	// True when the last domain change was from direct user zoom/pan.
	// Set false by data-driven (addMark/resetZoom) or external (setExternalDomain) changes.
	#userDriven = $state(false);

	// --- Animation State ---
	#isAnimating: boolean = false;
	#gpuCoordinator: GPUCoordinator | null = null;
	#registry: { chartsUsing(scale: unknown): string[] } | null = null;

	// --- Pan Context ---
	#panContext: PanContext | null = null;

	// --- Zoom Accumulator (for coalesced wheel events) ---
	#zoomAccumulator = {
		logScale: 0,
		center: 0,
		hasUpdates: false
	};

	// --- Affected Charts Cache (set by GPUCoordinator) ---
	/**
	 * Charts to redraw while this scale animates, asked of the registry rather
	 * than written into this object.
	 *
	 * The registry owns which charts use which scale, and now owns the array
	 * form too. This used to be a plain field that the registry AND the
	 * coordinator's topology handler each assigned — one fact, two writers, on
	 * an object owned by neither, reached by probing for the field. Asking is
	 * also what keeps it current, which is the lesson the frame uniform taught:
	 * a derived value that is pushed goes stale when one writer forgets.
	 *
	 * Returns a held array either way: the loop reads this once per frame for
	 * every source it drives, so it must not build one.
	 */
	get _affectedChartsArray(): string[] {
		return this.#registry?.chartsUsing(this) ?? this.#noCharts;
	}

	/** Returned when no registry owns this scale, as in a unit test. */
	#noCharts: string[] = [];

	// --- Domain Accessor ---
	domain!: DomainAccessor;

	constructor(
		name: string,
		extent: [number, number] = [0, 100],
		type: string = 'linear',
		zoomLimits: [number, number] = [DEFAULT_PAN_LIMIT, DEFAULT_ZOOM_LIMIT],
		options: LinearScaleOptions = {},
		gpuCoordinator: GPUCoordinator | null = null
	) {
		this.id = crypto.randomUUID();
		this.name = name;
		this.type = type;
		this.#gpuCoordinator = gpuCoordinator;
		this.#registry = options.registry ?? null;

		// Apply options
		if (options.disableZoom !== undefined) {
			this.disableZoom = options.disableZoom;
		}

		// The placeholder extent, until a mark registers one
		this.#extent[0] = extent[0];
		this.#extent[1] = extent[1];
		this.#resolved[0] = extent[0];
		this.#resolved[1] = extent[1];

		// Initialize spring pair with default stiffness
		this.#springPair = new SpringPair(
			extent[0],
			extent[1],
			SCALE_SPRING_PRESETS.default,
			1e-6 // precision for isAtRest
		);

		// Sync render state — inline linear math to avoid virtual transformForGpu()
		// call before subclass private fields are initialized (JS inheritance constraint)
		this.#renderMin = extent[0];
		this.#renderMax = extent[1];
		const initRange = extent[1] - extent[0];
		this.gpuState.domainMin = extent[0];
		this.gpuState.domainMax = extent[1];
		this.gpuState.domainScale = initRange === 0 ? 0 : 1 / initRange;
		this.gpuState.p4 = 0;

		// Store zoom limits
		this.zoomLimits.max = zoomLimits[0];
		this.zoomLimits.min = zoomLimits[1];

		this.#ownLimits = { zoom: zoomLimits[1], pan: zoomLimits[0], disabled: this.disableZoom };

		// Create domain accessor object
		this.domain = this.#createDomainAccessor();
	}

	// ===========================================================================
	// DOMAIN ACCESSOR
	// ===========================================================================

	#createDomainAccessor(): DomainAccessor {
		const self = this;
		return {
			/** Current render domain (for reactive access) */
			get current() {
				self._version; // Register Svelte dependency
				self.#domainCurrentBuffer[0] = self.#renderMin;
				self.#domainCurrentBuffer[1] = self.#renderMax;
				return self.#domainCurrentBuffer;
			},

			/** Target domain (what we're animating toward) */
			get target(): [number, number] {
				self._targetVersion; // Register Svelte dependency (only changes on user input)
				self.#targetSpring(self.#springOutputScratch);
				return [
					self.fromSpringSpace(self.#springOutputScratch[0]),
					self.fromSpringSpace(self.#springOutputScratch[1])
				];
			},

			/**
			 * The target domain, like `target`, but written into a reused buffer:
			 * no allocation. Hold it only until the next read.
			 */
			get targetBuffer() {
				self._targetVersion; // Register Svelte dependency (only changes on user input)
				self.#targetSpring(self.#springOutputScratch);
				self.#domainTargetBuffer[0] = self.fromSpringSpace(self.#springOutputScratch[0]);
				self.#domainTargetBuffer[1] = self.fromSpringSpace(self.#springOutputScratch[1]);
				return self.#domainTargetBuffer;
			},

			/** Set domain with optional instant mode */
			set(newValue: [number, number], options: { instant?: boolean } = {}) {
				if (options.instant) {
					self.#setInstant(newValue[0], newValue[1]);
				} else {
					self.#setTarget(newValue[0], newValue[1]);
				}
			}
		};
	}

	// ===========================================================================
	// SELECTION EXTENT (for overview+detail linked domains)
	// ===========================================================================

	/**
	 * Current selection extent (set by brush interactor).
	 * Returns the pre-allocated buffer (read-only by convention) or null.
	 * Callers must not mutate the returned array.
	 */
	get selectionExtent(): Float64Array | null {
		this.#selectionVersion; // register reactive dependency
		return this.#selectionActive ? this.#selectionBuffer : null;
	}

	/** Whether the last domain change was from direct user zoom/pan (vs data-driven or external). */
	get userDriven(): boolean {
		return this.#userDriven;
	}

	/** Whether the last selection change came from 'brush' or 'external' (detail pan/zoom). */
	get selectionSource(): 'brush' | 'external' | null {
		return this.#selectionSource;
	}

	/** Set the selection extent (called by IntervalX or detail chart pan/zoom). */
	setSelectionExtent(min: number, max: number, source: 'brush' | 'external' = 'brush'): void {
		// Skip if values unchanged — avoids spurious reactivity and downstream effect re-runs
		if (
			this.#selectionActive &&
			this.#selectionBuffer[0] === min &&
			this.#selectionBuffer[1] === max &&
			this.#selectionSource === source
		) {
			return;
		}
		this.#selectionBuffer[0] = min;
		this.#selectionBuffer[1] = max;
		this.#selectionActive = true;
		this.#selectionSource = source;
		this.#selectionVersion++;
	}

	/** Clear the selection extent (called when brush is cleared). */
	clearSelectionExtent(): void {
		if (!this.#selectionActive) return; // already clear
		this.#selectionActive = false;
		this.#selectionSource = null;
		this.#selectionVersion++;
	}

	// ===========================================================================
	// EXTERNAL DOMAIN (for useXSelection consumer scales)
	// ===========================================================================

	/**
	 * Whether the domain is the data's, not the constructor's placeholder
	 * ([0, 100]): an extent has landed (a mark's data, an unused axis's
	 * placeholder extent), another scale drives it (useXSelection), or both
	 * ends are pinned, validly for this scale (fullyPinned: a log axis pinned
	 * at 0 keeps its placeholder). A chart drawing through a scale that is not holds its
	 * last frame (GPUCoordinator): a table switch replaces the axis scales,
	 * and a frame drawn before their first extent showed [0, 100].
	 */
	get domainKnown(): boolean {
		return this.#hadExtent || this.#externalDomainActive || this.fullyPinned;
	}

	/** Set domain from external source (suppresses data-driven resetZoom). */
	setExternalDomain(min: number, max: number): void {
		this.#externalDomainActive = true;
		this.#userDriven = false;
		this.#setStiffness(SCALE_SPRING_PRESETS.externalDomain);
		this.domain.set([min, max]);
	}

	/** Clear external domain and animate back to data extent. */
	clearExternalDomain(): void {
		if (!this.#externalDomainActive) return; // Already inactive, no-op
		this.#externalDomainActive = false;
		this.#showExtent();
	}

	// ===========================================================================
	// PHYSICS INTERFACE (called by GPUCoordinator/AnimationLoop)
	// ===========================================================================

	/**
	 * Process accumulated input before physics step.
	 * Called by GPUCoordinator at the start of each frame.
	 */
	_applyInput(): void {
		// Process accumulated zoom
		if (this.#zoomAccumulator.hasUpdates) {
			// Within what exp() and its inverse can hold: past it the domain is NaN.
			const logScale = this.#zoomAccumulator.logScale;
			const scaleFactor = Math.exp(Math.max(-MAX_LOG_ZOOM, Math.min(MAX_LOG_ZOOM, logScale)));
			this.#applyZoomToTarget(this.#zoomAccumulator.center, scaleFactor);

			// Reset accumulator
			this.#zoomAccumulator.logScale = 0;
			this.#zoomAccumulator.hasUpdates = false;
		}
	}

	/**
	 * Advance physics by one fixed timestep.
	 * Called by AnimationLoop at fixed rate (360Hz).
	 */
	step(): void {
		if (this.#crossfading) {
			this.#fadeElapsed += DT;
			// Done once the tween is too: the newest set is then the live ticks.
			if (!this.#tween && this.#fadeElapsed >= FADE_SECONDS) this.#endCrossfade();
		}
		const tween = this.#tween;
		if (tween) {
			tween.step();
			if (tween.isAtRest(this.#tweenPrecision)) this.#endTween();
			return;
		}
		this.#springPair.step();
	}

	/**
	 * Update render state with extrapolation.
	 * Called once per frame by AnimationLoop.
	 */
	updateRenderState(extrapolationDt: number): void {
		if (this.#tween) {
			// The f marks read is the one this frame's domain was drawn from.
			const f = this.#tween.getRenderable(extrapolationDt);
			this.#published.f = f;
			this.#fromTween(f, this.#springOutput);
		} else {
			this.#springPair.getRenderableInto(extrapolationDt, this.#springOutput);
		}
		this.#renderMin = this.fromSpringSpace(this.#springOutput[0]);
		this.#renderMax = this.fromSpringSpace(this.#springOutput[1]);
		this.#updateGpuState();
		this.#fadeRendered = this.#crossfading
			? Math.min(1, (this.#fadeElapsed + extrapolationDt) / FADE_SECONDS)
			: 1;

		// Trigger Svelte reactivity
		this.#frameNo++;
		this._version++;
		this.#signalTicks();
	}

	/**
	 * Whether the loop can stop driving this scale.
	 *
	 * Measured against the target's span in spring space, not in fixed data
	 * units: a fixed 1e-6 kept a [0, 4000] axis animating for about 500 frames
	 * after every change, and a [0, 1e9] one could not settle at all within
	 * double precision. Within span × 1e-5 of the target (a hundredth of a pixel
	 * on a 1000 px axis), moving slower than span × 1e-4 per second.
	 */
	isAtRest(): boolean {
		if (this.#tween || this.#crossfading) return false;
		// Zoom that came after this frame's input was applied: the next applies it.
		if (this.#zoomAccumulator.hasUpdates) return false;
		const pair = this.#springPair;
		const span = Math.abs(pair.targetB - pair.targetA) || 1;
		return pair.isAtRest(span * REST_POSITION, span * REST_VELOCITY);
	}

	/**
	 * Called by GPUCoordinator when this scale stops animating, before it draws
	 * the frame. Lands exactly on the target: a spring only approaches it, and a
	 * domain that rests a hair below a round end loses that end's tick
	 * (d3 leaves out 4000 from [0, 3999.99999995]).
	 */
	_markAtRest(): void {
		this.#isAnimating = false;
		const pair = this.#springPair;
		// Velocity too: a spring that reached the target with some left would
		// have had this frame's render state extrapolated past it.
		if (
			pair.currentA !== pair.targetA ||
			pair.currentB !== pair.targetB ||
			pair.a.velocity !== 0 ||
			pair.b.velocity !== 0
		) {
			pair.set(pair.targetA, pair.targetB);
			this.updateRenderState(0);
		}
	}

	// ===========================================================================
	// INPUT METHODS
	// ===========================================================================

	/**
	 * Start a pan interaction.
	 */
	setPanContext(context: {
		/** The plot's size along the axis, in the pointer's pixels. */
		screenSize: number;
		axis: 'x' | 'y';
		initialScreenPos: number;
	}): void {
		if (this.disableZoom) return; // Ignore pan for auto-scaling axes
		this.#userDriven = true;
		this.#endCrossfade(); // direct manipulation re-ticks live

		// A grab stops a zoom under the pointer: the span (in spring space, so
		// for every scale type) is the one drawn now and stays it, its ends'
		// velocities made their mean (the zoom's part gone, a pan's momentum
		// kept), wheel input not yet applied dropped. The drag is a pure pan
		// from its first frame: what a pan image can show (pan-image.ts).
		const pair = this.#springPair;
		const v = (pair.a.velocity + pair.b.velocity) * 0.5;
		pair.a.velocity = v;
		pair.b.velocity = v;
		pair.setTarget(pair.currentA, pair.currentB);
		// The target is where the view is now: a grab in the middle of a long
		// jump leaves the jump's target behind.
		this.targetMovedNow();
		this.#zoomAccumulator.logScale = 0;
		this.#zoomAccumulator.hasUpdates = false;

		this.#currentSpring(this.#springOutputScratch);
		this.#panContext = {
			initialMin: this.#springOutputScratch[0],
			initialMax: this.#springOutputScratch[1],
			screenSize: context.screenSize,
			axis: context.axis,
			startScreenPos: context.initialScreenPos
		};

		this.#setStiffness(SCALE_SPRING_PRESETS.pan);
		this.#ensureAnimating();
	}

	/**
	 * Update pan position.
	 * Moved in spring space, so pan is uniform in visual space for all scale
	 * types (linear, log, symlog), and a long one cannot overflow on the way.
	 */
	updatePanPosition(screenX: number, screenY: number): void {
		if (!this.#panContext) return;

		const ctx = this.#panContext;
		const screenDelta =
			ctx.axis === 'x' ? screenX - ctx.startScreenPos : screenY - ctx.startScreenPos;
		const sign = ctx.axis === 'x' ? -1 : 1;

		// Screen motion as a fraction of the plot. The plot's size is given, not
		// worked out from a span: grabbed mid-zoom, the span drawn and the
		// spring's differ by a frame's extrapolation.
		const normalizedDelta = (sign * screenDelta) / ctx.screenSize;

		const shift = normalizedDelta * (ctx.initialMax - ctx.initialMin);
		const clamped = this.#clampDomain(ctx.initialMin + shift, ctx.initialMax + shift);
		this.#setTarget(clamped.min, clamped.max);
	}

	/**
	 * End pan interaction.
	 */
	endPan(): void {
		this.#panContext = null;
		this.#setStiffness(SCALE_SPRING_PRESETS.default);
	}

	/**
	 * Accumulate zoom input (for coalesced wheel events). Returns whether it
	 * took the zoom: not on an axis with zoom disabled, nor for a factor that
	 * is not finite and positive or a centre that is not finite, which would make
	 * the domain NaN. A zoom at the scale's limit is clamped when the
	 * accumulator is applied, as the next frame starts, so it is taken here.
	 * @param visualCenter - Cursor position as a visual fraction [0,1] (0=left/bottom, 1=right/top)
	 */
	accumulateZoom(visualCenter: number, scaleFactor: number): boolean {
		if (this.disableZoom) return false; // Ignore zoom for auto-scaling axes
		if (!(scaleFactor > 0 && Number.isFinite(scaleFactor))) return false;
		// 0 / 0 from the edge of a plot collapsed to no size.
		if (!Number.isFinite(visualCenter)) return false;
		this.#userDriven = true;
		this.#endCrossfade(); // direct manipulation re-ticks live

		this.#zoomAccumulator.logScale += Math.log(scaleFactor);
		this.#zoomAccumulator.center = visualCenter;
		this.#zoomAccumulator.hasUpdates = true;
		this.#setStiffness(SCALE_SPRING_PRESETS.zoom);
		this.#ensureAnimating();
		return true;
	}

	/**
	 * True once a chart drawing this scale has its marks' first data in (its
	 * entrance gate opened). Until then every extent change snaps, and the
	 * axes draw no ticks: the domain is a placeholder, [0, 100], and showing
	 * it, or springing out of it, is the zoom-in on load by another route.
	 */
	entered = $state(false);

	/** Whether an extent has been resolved yet (refreshExtent): the first one snaps. */
	#hadExtent = false;

	/**
	 * Show the extent after it, or what sets the domain, changed. Snaps when the
	 * domain drawn shows nothing of it: another column on the axis (bill_length
	 * to body_mass), where animating between unrelated domains looks like random
	 * motion. Not for a fit's change: a fit intentionally makes large jumps (a
	 * brush moves to a region with very different values) that should still
	 * animate smoothly.
	 */
	#showExtent(instant = false): void {
		if (!instant && this.ready && !this.#fitChange) {
			const [min, max] = this.#effectiveInto(this.#resolveScratch);
			instant = min > this.#renderMax || max < this.#renderMin;
		}
		this.resetZoom(instant);
	}

	/**
	 * Reset zoom to show full extent. Springs there from wherever the view is,
	 * also from past the data: the user panned it there, and sees the way back.
	 */
	resetZoom(instant: boolean = false): void {
		const resolved = this.#effectiveInto(this.#resolveScratch);
		const min = resolved[0];
		const max = resolved[1];
		if (!isFinite(min) || !isFinite(max) || min === max) return;

		// A spring cannot leave a domain that is not finite: NaN stays NaN.
		if (!Number.isFinite(this.#renderMin) || !Number.isFinite(this.#renderMax)) instant = true;

		if (transitionsObserved()) {
			// A unit change inside `discrete()` tweens (#setInstant): it travels.
			const tweens = instant && this.#foldDepth > 0 && this.entered;
			noteTransition(
				'domain',
				(instant && !tweens) || !this.entered,
				() => this._affectedChartsArray,
				this.name
			);
		}

		if (instant || !this.entered) {
			// Instant update - skip animation entirely. A scale's first domain
			// snaps too: the viewport does not move on load. A chart's entrance
			// is its data arriving (see the chart's entrance clock), not the
			// camera travelling to it. So does every extent until a chart drawing
			// this scale has its marks in (`entered`): the axes take the union of
			// that chart's extents before it enters. Not `ready`, which several
			// paths set before the first extent lands (time scales, field stats),
			// and the scale then sprang from its placeholder domain. A chart that
			// shares the scale and lands later springs it, as later data does.
			this.#setInstant(min, max);
		} else {
			// Normal reset
			this.#setStiffness(SCALE_SPRING_PRESETS.reset);
			this.#setTarget(min, max);
		}
	}

	// ===========================================================================
	// D3 SCALE INTERFACE
	// ===========================================================================

	/**
	 * Get a D3 scale configured for the given axis and size.
	 * Reuses internal scale object to avoid allocation.
	 */
	getBaseScale(axis: string, size: number): ScaleContinuousNumeric<number, number> {
		if (axis === 'x') {
			this.#sharedScale.range([0, size]);
		} else {
			this.#sharedScale.range([size, 0]);
		}
		return this.#sharedScale;
	}

	/** The tick count asked for when none is given: `getTicks()`, `tickFrame()`. */
	protected get defaultTickCount(): number {
		return 5;
	}

	/**
	 * Generate tick values for grid lines and axes.
	 * Uses current animated domain (renderMin/renderMax) for smooth updates.
	 */
	getTicks(count: number = 5): number[] {
		this._version; // Register Svelte dependency for reactivity
		return this.ticksFor(this.#renderMin, this.#renderMax, count);
	}

	/**
	 * The scale's ticks for any domain, by its own tick logic (each subclass
	 * overrides it): what the axis shows at rest, and the frozen sets of a
	 * crossfade.
	 */
	protected ticksFor(min: number, max: number, count: number): number[] {
		this.#sharedScale.domain([min, max]);
		return this.#sharedScale.ticks(count);
	}

	/**
	 * The ticks to draw, each with its position along the plot and opacity.
	 *
	 * At rest (and during a gesture): `getTicks(count)` at opacity 1,
	 * positioned through the render domain. During a discrete change's tween
	 * the axis CROSSFADES IN PLACE: each tick set stays at the pixels its own
	 * domain gives it, the old set under the domain the change started from,
	 * the new one under the target, and only opacities move, on the fade's
	 * own clock (FADE_SECONDS from the segment's start, slower than the bars):
	 * incoming `α = α₀ + (1 − α₀)·s(p)`, outgoing `α = α₀·(1 − s(p))`,
	 * `s` = fadeProgress, `α₀` the opacity when the segment began, so a
	 * retarget mid-way continues from what is on screen. Ticks that fly with
	 * the mapping read as the data changing when only the unit did; in a pure
	 * change of unit a bar sits on the same pixel under both sets, so it reads
	 * right against either. At the end the newest set is the live ticks at
	 * rest, at their pixels: the handover is exact.
	 *
	 * A value in two sets at the same place is one tick: incoming if the newest
	 * set has it, fading from its one starting opacity (so a value in both stays
	 * fully drawn). A set leaves once faded out. Reactive: reads the render
	 * version. No allocation per frame: a crossfade's entries are built once per
	 * segment and only their opacities move; at rest the frame is kept while
	 * its values are the same (#restFrame). The array is new exactly when its
	 * entries change, so at rest an unchanged array is unchanged ticks.
	 */
	tickFrame(count: number = this.defaultTickCount): readonly TickEntry[] {
		this._ticksVersion;
		if (!this.#crossfading) {
			if (this.#tickFades.size > 0) this.#tickFades.clear();
			return this.#restFrame(count);
		}
		let fade = this.#tickFades.get(count);
		if (!fade) {
			fade = {
				segment: -1,
				sets: [],
				alpha0: new Map(),
				version: -1,
				frame: [],
				a0: [],
				built: false
			};
			this.#tickFades.set(count, fade);
		}
		const segment = this.#published.segment;
		if (fade.segment !== segment) this.#freezeTicks(fade, count, segment);
		if (fade.version === this.#frameNo) return fade.frame;
		if (!fade.built) this.#buildFade(fade);

		// On the fade's own clock (FADE_SECONDS), not the tween's f. Within a
		// segment only the opacities move: written into the segment's entries.
		const into = fadeProgress(this.#fadeRendered);
		const out = into;
		const frame = fade.frame;
		for (let i = 0; i < frame.length; i++) {
			const e = frame[i];
			const a0 = fade.a0[i];
			e.alpha = e.target ? a0 + (1 - a0) * into : a0 * (1 - out);
		}
		fade.version = this.#frameNo;
		return frame;
	}

	/**
	 * A segment's entries, once: each tick by where it is drawn, once whichever
	 * sets it is in, with its opacity when the segment began and whether the
	 * incoming set has it. Incoming ticks fade in from there, the rest fade
	 * out; a value in both at the same pixel was fully drawn and stays so. An
	 * outgoing tick not drawn when the segment began never is, so it is left
	 * out here. A new array, so a consumer sees the change of entries.
	 */
	#buildFade(fade: TickFade): void {
		// "The same tick" is one test, tickId, here and where opacities carry
		// over (#freezeTicks): a distance test here and a bucket there could split
		// one tick in two at a retarget, its α₀ lost.
		const frame: TickEntry[] = [];
		const byId = new Map<string, TickEntry>();
		const sets = fade.sets;
		for (let i = 0; i < sets.length; i++) {
			const set = sets[i];
			const newest = i === sets.length - 1;
			for (const value of set.values) {
				const position = this.#tickPosition(set, value);
				const id = tickId(value, position);
				const same = byId.get(id);
				if (same) same.target ||= newest;
				else {
					const entry = { value, position, alpha: 0, target: newest };
					byId.set(id, entry);
					frame.push(entry);
				}
			}
		}
		const a0s: number[] = [];
		let shown = 0;
		for (const e of frame) {
			const a0 = fade.alpha0.get(tickId(e.value, e.position)) ?? 0;
			if (e.target || a0 > 0) {
				frame[shown++] = e;
				a0s.push(a0);
			}
		}
		frame.length = shown;
		fade.frame = frame;
		fade.a0 = a0s;
		fade.built = true;
	}

	/**
	 * The ticks at rest (and during a gesture), at opacity 1, positioned through
	 * the render domain. Kept per count while they are the same values: the
	 * same domain is the same frame, untouched; a moved domain with the same
	 * ticks updates the positions in place. A plain linear scale tells whether
	 * its ticks changed from d3's tick spec, with no allocation; the others
	 * compare their ticks. A new array only when the values change, so a
	 * consumer can tell a change by identity.
	 */
	#restFrame(count: number): TickEntry[] {
		// Kept by render domain and count: the ticks (ticksFor) and their labels
		// are assumed to depend on nothing else. A subclass whose ticks do (time:
		// its t0) calls invalidateTicks when that changes.
		const min = this.#renderMin;
		const max = this.#renderMax;
		let rest = this.#restTicks.get(count);
		if (rest && rest.min === min && rest.max === max) return rest.frame;
		if (!rest) {
			rest = {
				frame: [],
				min: NaN,
				max: NaN,
				spec: new Float64Array(3).fill(NaN),
				revision: ++this.#tickRevision
			};
			this.#restTicks.set(count, rest);
		}
		rest.min = min;
		rest.max = max;

		let same = false;
		const plain = this.ticksFor === LinearScaleState.prototype.ticksFor;
		const spec = this.#specScratch;
		const specKnown =
			plain && count > 0 && min < max && Number.isFinite(min) && Number.isFinite(max);
		if (specKnown) {
			tickSpecInto(min, max, count, spec);
			same = spec[0] === rest.spec[0] && spec[1] === rest.spec[1] && spec[2] === rest.spec[2];
		}
		if (!same) {
			const values = this.ticksFor(min, max, count);
			if (!specKnown) {
				same = values.length === rest.frame.length;
				for (let i = 0; same && i < values.length; i++) same = values[i] === rest.frame[i].value;
			}
			if (!same) {
				rest.frame = values.map((value) => ({ value, position: 0, alpha: 1, target: true }));
				rest.revision = ++this.#tickRevision;
			}
			if (specKnown) rest.spec.set(spec);
			else rest.spec.fill(NaN);
		}

		const lo = this.toSpringSpace(min);
		const width = this.toSpringSpace(max) - lo;
		const frame = rest.frame;
		for (let i = 0; i < frame.length; i++) {
			frame[i].position = width > 0 ? (this.toSpringSpace(frame[i].value) - lo) / width : 0;
		}
		return frame;
	}

	/**
	 * A segment began: every set on screen keeps its pixels and starts from its
	 * opacity now (a faded one leaves); with none, the ticks the change
	 * started from, at full opacity. The target's ticks join as the newest set,
	 * from 0.
	 */
	#freezeTicks(fade: TickFade, count: number, segment: number): void {
		const alpha0 = new Map<string, number>();
		let sets: TickSet[];
		if (fade.sets.length === 0) {
			// From rest: the ticks the change started from, fully drawn.
			const start = this.#tickScratch;
			this.#fromTween(0, start);
			const first = this.#tickSet(start[0], start[1], count);
			for (const value of first.values)
				alpha0.set(tickId(value, this.#tickPosition(first, value)), 1);
			sets = [first];
		} else {
			// A retarget: every tick from where the last frame drew it; a set with
			// none still visible leaves.
			for (const e of fade.frame) if (e.alpha > 0) alpha0.set(tickId(e.value, e.position), e.alpha);
			sets = fade.sets.filter((set) =>
				set.values.some((value) => alpha0.has(tickId(value, this.#tickPosition(set, value))))
			);
		}
		const lo = this.#tweenPivot;
		sets.push(this.#tickSet(lo, lo + this.#tweenWidth, count));
		fade.sets = sets;
		fade.alpha0 = alpha0;
		fade.segment = segment;
		fade.version = -1;
		fade.built = false;
	}

	#tickSet(lo: number, hi: number, count: number): TickSet {
		const values = this.ticksFor(this.fromSpringSpace(lo), this.fromSpringSpace(hi), count);
		return { lo, hi, values };
	}

	/** Where a set puts a tick: its fraction of the plot under the set's own domain. */
	#tickPosition(set: TickSet, value: number): number {
		const width = set.hi - set.lo;
		return width > 0 ? (this.toSpringSpace(value) - set.lo) / width : 0;
	}

	/**
	 * Whether the axis is crossfading now: `tickFrame` gives frozen sets, whose
	 * positions are fixed fractions of the plot rather than live values.
	 */
	get crossfading(): boolean {
		this._ticksVersion;
		return this.#crossfading;
	}

	/** End a crossfade: live ticks from here (a gesture, or the tween's end). */
	#endCrossfade(): void {
		if (this.#crossfading) this.#ticksVersion++;
		this.#crossfading = false;
		if (this.#tickFades.size > 0) this.#tickFades.clear();
	}

	/**
	 * The value at `position` along the plot (as `tickFrame` places a tick)
	 * under the domain drawn now: where the grid draws a crossfading tick.
	 */
	valueAt(position: number): number {
		const lo = this.toSpringSpace(this.#renderMin);
		const hi = this.toSpringSpace(this.#renderMax);
		return this.fromSpringSpace(lo + position * (hi - lo));
	}

	/**
	 * A formatter for tick values, in `format` where one is given (a d3
	 * specifier, or a function), else in the format the charts on this scale
	 * agree on (setAxisFormat), else the scale type's own. The format is the
	 * chart axis's (its tickFormat), passed by whoever formats for that chart:
	 * the scale may be shared by charts formatting it differently, so only a
	 * format they all set is the scale's. Decided here, once, for every scale
	 * type: a subclass supplies how
	 * it builds a tick format (buildTickFormat), how it formats one value
	 * (formatPointValue) and what a format function is handed
	 * (adaptCustomFormat), never whether the format applies.
	 */
	tickFormat(count?: number, format: ValueFormat | null = null): (value: number) => string {
		this._version; // Register Svelte dependency for reactivity
		const effective = format ?? this.#sharedFormat;
		if (typeof effective === 'function') return this.adaptCustomFormat(effective);
		return this.buildTickFormat(count, effective ?? undefined);
	}

	/**
	 * A chart's axis format on this scale (its AxisBottom's or AxisLeft's
	 * tickFormat), or null to withdraw it (ChartScales, when the chart's
	 * scale or format changes, or it goes). Charts sharing the scale that set
	 * the same format make it the format of a reader passing none: a linked
	 * chart with no axis format of its own reads like the one that has it.
	 */
	setAxisFormat(chartId: string, format: ValueFormat | null): void {
		if (format == null) this.#axisFormats.delete(chartId);
		else this.#axisFormats.set(chartId, format);
		let shared: ValueFormat | null = null;
		let first = true;
		for (const f of this.#axisFormats.values()) {
			if (first) {
				shared = f;
				first = false;
			} else if (f !== shared) {
				shared = null;
				break;
			}
		}
		if (shared !== this.#sharedFormat) this.#sharedFormat = shared;
	}

	/**
	 * The scale type's tick format for `count` ticks, with a d3 specifier
	 * where one is set. Linear: D3's scale.tickFormat(count, specifier), which
	 * adapts precision to the tick step; one the specifier sets is the least
	 * used (tickSpecifier), so ticks zoomed in on do not repeat.
	 */
	protected buildTickFormat(count: number = 5, specifier?: string): (value: number) => string {
		this.#sharedScale.domain([this.#renderMin, this.#renderMax]);
		const spec =
			specifier &&
			tickSpecifier(
				specifier,
				tickStep(this.#renderMin, this.#renderMax, count),
				Math.max(Math.abs(this.#renderMin), Math.abs(this.#renderMax))
			);
		return this.#sharedScale.tickFormat(count, spec) as (value: number) => string;
	}

	/** A custom format function as this scale hands it a value: as it is here (a time axis gives a Date). */
	protected adaptCustomFormat(fn: (value: unknown) => string): (value: number) => string {
		return fn;
	}

	/**
	 * One value for point display (a tooltip, a margin label), with a d3
	 * specifier where one is set. As its ticks are written, or finer where
	 * `resolution` takes more decimals (formatValue).
	 */
	protected formatPointValue(value: number, specifier?: string, resolution?: number): string {
		const finer = resolution
			? finerFormat(specifier ?? ',f', resolution, tickStep(this.#renderMin, this.#renderMax, 5))
			: null;
		return (finer ?? this.buildTickFormat(undefined, specifier))(value);
	}

	/**
	 * How much of the data one pixel is, on a plot `size` pixels long: the
	 * `resolution` of a value read off the screen. 0 where that is no one
	 * number: any scale but a linear one.
	 */
	pixelResolution(size: number): number {
		if (this.scaleType !== 'linear' || !(size > 0)) return 0;
		return Math.abs(this.#renderMax - this.#renderMin) / size;
	}

	/**
	 * Drop the kept tick frames and formatters: for a subclass whose ticks or
	 * labels depend on more than the domain and the count, when that changes.
	 */
	protected invalidateTicks(): void {
		this.#restTicks.clear();
		// Readers of the ticks re-read them, whether or not the domain moves.
		this._version++;
		this.#ticksVersion++;
	}

	/**
	 * `tickFormat(count)`, made again only when the ticks change values (or the
	 * custom format does): the formatter for every frame of a pan, without a new
	 * closure per frame. d3 picks a format's precision from the tick step, which
	 * the ticks fix. Reactive like `tickFormat`; a consumer comparing formatters
	 * by identity sees one per set of ticks.
	 */
	tickFormatFor(
		count: number = this.defaultTickCount,
		format: ValueFormat | null = null
	): (value: number) => string {
		this._ticksVersion;
		const effective = format ?? this.#sharedFormat;
		this.#restFrame(count);
		const revision = this.#restTicks.get(count)!.revision;
		let entries: Map<number, { fn: (value: number) => string; revision: number }> | undefined;
		let byFormat:
			| Map<string | null, { fn: (value: number) => string; revision: number }>
			| undefined;
		let cached: { fn: (value: number) => string; revision: number } | undefined;
		if (typeof effective === 'function') {
			entries = this.#fnFormatCache.get(effective);
			if (!entries) this.#fnFormatCache.set(effective, (entries = new Map()));
			cached = entries.get(count);
		} else {
			byFormat = this.#formatCache.get(count);
			if (!byFormat) this.#formatCache.set(count, (byFormat = new Map()));
			cached = byFormat.get(effective);
		}
		if (cached && cached.revision === revision) return cached.fn;
		// Untracked: a subclass's tickFormat reads the per-frame version, and the
		// formatter changes only with the ticks (the revision above).
		const fn = untrack(() => this.tickFormat(count, effective));
		if (cached) {
			cached.fn = fn;
			cached.revision = revision;
		} else if (entries) entries.set(count, { fn, revision });
		else byFormat!.set(effective as string | null, { fn, revision });
		return fn;
	}

	/**
	 * Format a single value according to the scale's formatter.
	 * Useful for tooltips, labels, etc.
	 *
	 * `resolution`: the value is known to about this much, so format it at
	 * least this finely. The ticks' decimals say the ticks, and round a finer
	 * value away (3.5 as 4 on an axis of whole numbers). A pixel's worth of
	 * data for a value under the pointer (pixelResolution), stepResolution for
	 * a bin's step or edges. A format function is left as it is, and so is a
	 * time axis, which always writes an instant in full.
	 */
	formatValue(value: number, format: ValueFormat | null = null, resolution?: number): string {
		const effective = format ?? this.#sharedFormat;
		if (typeof effective === 'function') return this.adaptCustomFormat(effective)(value);
		return this.formatPointValue(value, effective ?? undefined, resolution);
	}

	/**
	 * Update a D3 scale's domain with current render values.
	 * Registers Svelte dependency via _version.
	 */
	updateScaleDomain(scale: { domain(d: [number, number]): unknown }): unknown {
		this._version; // Register dependency
		scale.domain([this.#renderMin, this.#renderMax]);
		return scale;
	}

	/**
	 * Reactive getter for domain (triggers Svelte updates).
	 */
	get domainForReactivity(): [number, number] {
		this._version;
		return [this.#renderMin, this.#renderMax];
	}

	// ===========================================================================
	// COORDINATE TRANSFORMS
	// ===========================================================================

	/**
	 * Convert data value to screen position.
	 */
	scaleDataToScreen(dataVal: number, rangeSize: number, isYAxis: boolean = false): number {
		const t = this.normalizeValue(dataVal, this.#renderMin, this.#renderMax);
		return isYAxis ? rangeSize - t * rangeSize : t * rangeSize;
	}

	/**
	 * Convert screen position to data value.
	 */
	invertScreenToData(screenVal: number, rangeSize: number, isYAxis: boolean = false): number {
		if (rangeSize === 0) return this.#renderMin;
		const t = screenVal / rangeSize;
		const frac = isYAxis ? 1 - t : t;
		return this.denormalizeValue(frac, this.#renderMin, this.#renderMax);
	}

	// ===========================================================================
	// EXTENT MANAGEMENT
	// ===========================================================================

	/**
	 * Register a mark's data extent with this scale (its data layer: a fit
	 * from the same mark shadows it, `setFit`). Under the axis it is drawn on,
	 * when given: one scale can be both a chart's x and y (the same column on
	 * both), and the two extents are not one.
	 */
	addMark(range: number[], identifier: string, options: ExtentOptions = {}): this {
		let lo: number;
		let hi: number;
		if (range.length === 2 || range.length === 1) {
			lo = range[0];
			hi = range[range.length - 1];
		} else if (range.length > 2) {
			[lo, hi] = d3Extent(range) as [number, number];
		} else {
			return this;
		}
		this.#domain.setData(extentSource(identifier, options.axis), lo, hi);
		this.refreshExtent(options.instant ?? false);
		return this;
	}

	/**
	 * A mark's fit (`fitDomain`): the extent of what it draws within the
	 * driving axis's window. It shadows the mark's data extent on that axis
	 * until `clearFit`, so a later data write neither overwrites it nor races it.
	 */
	setFit(range: readonly [number, number], identifier: string, options: ExtentOptions = {}): void {
		this.#domain.setFit(extentSource(identifier, options.axis), range[0], range[1]);
		this.refreshExtent(options.instant ?? false, true, true);
	}

	/**
	 * Drop a mark's fit (on `axis`, else on any): the axis returns to the
	 * mark's data extent.
	 */
	clearFit(identifier: string, axis?: ExtentAxisName): void {
		let changed = false;
		for (const source of extentSources(identifier, axis)) {
			changed = this.#domain.clearFit(source) || changed;
		}
		if (changed) this.refreshExtent(false, true);
	}

	/**
	 * Remove a mark from this scale, its data and its fit: on `axis` (the mark
	 * moved that axis to another scale), else on every axis (it left).
	 */
	removeMark(identifier: string, axis?: ExtentAxisName): this {
		let changed = false;
		for (const source of extentSources(identifier, axis)) {
			changed = this.#domain.remove(source) || changed;
		}
		if (changed) this.refreshExtent(false);
		return this;
	}

	/** The sources, for a subclass that registers in its own units (a time axis, in ms). */
	protected get domainSources(): ContinuousDomain {
		return this.#domain;
	}

	/**
	 * Recompute the extent from the sources and, when it moved, the limits and
	 * the view. `fromFit`: the change is a fit's (set or cleared), which
	 * springs even to a domain that does not overlap the one drawn. `hold`: a
	 * fit set on a linear axis, whose union a small correction leaves where it
	 * is (fitHolds); the fit is stored all the same, so a later union of every
	 * mark's fits is of their current ones.
	 */
	protected refreshExtent(instant: boolean, fromFit = false, hold = false): void {
		// No sources left (the axis's last mark left its chart): the domain stays
		// as it was, by design. Collapsing to a default the moment its only mark
		// unmounts would flicker, and a new mark animates in from it.
		const next = this.#resolveScratch;
		if (!this.#domain.resolve(next)) return;

		// The first extent snaps, entered or not: until it, the domain is the
		// constructor's placeholder, never a place to travel from. A scale made
		// after its chart entered (a column switch swaps one in) is marked
		// entered before its extent arrives, and would spring out of [0, 100].
		// Taken before the check below: a first extent equal to the placeholder
		// changes nothing, and is still the first.
		const first = !this.#hadExtent;
		this.#hadExtent = true;

		// Skip if extent hasn't changed (e.g. a shared scale losing a mark
		// whose extent was identical to the remaining marks)
		if (next[0] === this.#extent[0] && next[1] === this.#extent[1]) {
			// A first one that is the placeholder's own ([0, 100]) has set no limits yet.
			if (first) this.resetDomainLimits();
			return;
		}
		if (hold && !first && this.scaleType === 'linear' && fitHolds(next, this.#extent)) return;

		this.#extent[0] = next[0];
		this.#extent[1] = next[1];
		this.#userDriven = false;

		this.resetDomainLimits();
		if (!this.#externalDomainActive) {
			this.#fitChange = fromFit;
			try {
				this.#showExtent(instant || first);
			} finally {
				this.#fitChange = false;
			}
		}
	}

	/** A value as this axis can hold it. Log clamps to its positive floor. */
	protected sanitizeValue(value: number): number {
		return value;
	}

	/**
	 * Round the union [lo, hi] (source units) into `out` (scale units). Not
	 * `round`: a fit's, as it is (ContinuousDomain). A time, log or symlog
	 * axis overrides this and rounds always.
	 */
	protected niceExtent(lo: number, hi: number, out: Float64Array, round = true): void {
		if (!round) {
			out[0] = lo;
			out[1] = hi;
			return;
		}
		const niced = scaleLinear().domain([lo, hi]).nice(5).domain();
		out[0] = niced[0];
		out[1] = niced[1];
	}

	/**
	 * The extent, with the pinned ends (`setPinnedDomain`) in place of the
	 * data's. A pinned end is exact; an end left to the data keeps its nice
	 * rounding.
	 */
	get effectiveExtent(): [number, number] {
		const out = this.#effectiveInto(this.#resolveScratch);
		return [out[0], out[1]];
	}

	#extentSpan = $state(0);

	/**
	 * How wide `effectiveExtent` is in the scale's space: the whole of which a
	 * view's `domainMax - domainMin` in the GPU params is a part. Reactive, to
	 * the extent and its pins, not to a zoom or a pan. 0 before the first extent.
	 */
	get extentSpan(): number {
		return this.#extentSpan;
	}

	/** `effectiveExtent` into `out`, without allocating. */
	#effectiveInto(out: Float64Array): Float64Array {
		const lo = this.#extent[0];
		const hi = this.#extent[1];
		out[0] = lo;
		out[1] = hi;
		const pinned = this.#pinned;
		if (!pinned) return out;
		const pinLo = pinned[0] === null ? null : this.pinnedToScale(pinned[0]);
		const pinHi = pinned[1] === null ? null : this.pinnedToScale(pinned[1]);
		// A pinned end the data's other end has crossed ([0, null] over all
		// negative data): no range to draw, so the data's own.
		if (!applyPins(this.#extent, pinLo, pinHi, out)) {
			this.warnPinned(`gives an empty range [${pinLo ?? lo}, ${pinHi ?? hi}] with the data`);
		}
		return out;
	}

	// ===========================================================================
	// PINNED DOMAIN (ChartContainer xDomain / yDomain)
	// ===========================================================================

	/** The ends the chart fixes, as given; null for an end the data decides. */
	#pinned: readonly [unknown, unknown] | null = null;
	#warnedPinned = false;

	/**
	 * Fix one or both ends of the domain: `[0, 100]`, `[0, null]` (from zero,
	 * up to the data). Null, or `[null, null]`, gives the axis back to the data.
	 * The extent is the data's with these ends in place, so zoom and pan limits
	 * and a double-click reset follow it, and a fitted axis (`fitDomain`) fits
	 * only an end left free.
	 */
	setPinnedDomain(domain: readonly [unknown, unknown] | null): void {
		const next = domain && (domain[0] != null || domain[1] != null) ? domain : null;
		if (samePinned(this.#pinned, next)) return;
		this.#pinned = next ? [next[0] ?? null, next[1] ?? null] : null;
		this.#warnedPinned = false;
		this.#userDriven = false;
		this.resetDomainLimits();
		if (!this.#externalDomainActive) this.#showExtent();
	}

	/** Whether both ends are pinned (and valid): nothing about the data moves this axis. */
	get fullyPinned(): boolean {
		const pinned = this.#pinned;
		if (!pinned || pinned[0] === null || pinned[1] === null) return false;
		const lo = this.pinnedToScale(pinned[0]);
		const hi = this.pinnedToScale(pinned[1]);
		return lo !== null && hi !== null && lo < hi;
	}

	/**
	 * A pinned end in this scale's units, or null where it cannot be one: a
	 * finite number here. A time scale converts dates to its offsets, a log
	 * scale refuses what is not positive.
	 */
	protected pinnedToScale(value: unknown): number | null {
		const n = typeof value === 'number' ? value : value instanceof Date ? value.getTime() : NaN;
		if (Number.isFinite(n)) return n;
		this.warnPinned(`has an end that is not a finite number (${String(value)})`);
		return null;
	}

	/** Once per pinned domain set: a bad end is ignored, and says so. */
	protected warnPinned(reason: string): void {
		if (this.#warnedPinned) return;
		this.#warnedPinned = true;
		console.warn(
			`[${this.constructor.name}] "${this.name}": the pinned domain ${reason}. ` +
				`The data's end is used instead.`
		);
	}

	/**
	 * Reset the pan and zoom limits from the extent with its pins
	 * (`effectiveExtent`): the one extent that zoom depth, pan bounds and a
	 * reset all measure against.
	 */
	resetDomainLimits(): void {
		const resolved = this.#effectiveInto(this.#resolved);
		this.setDomainLimits(resolved[0], resolved[1]);
		// The value, not a version: a zoom limit is set inside an effect, which a
		// `++` would subscribe to what it writes, and run again for ever.
		this.#extentSpan = toSpace(this.space, resolved[1]) - toSpace(this.space, resolved[0]);
	}

	/** The pan and zoom limits around [min, max]. Log and symlog widen them in their own space. */
	protected setDomainLimits(min: number, max: number): void {
		const w = max - min;
		this.domainLimits.min = min - this.zoomLimits.max * w;
		this.domainLimits.max = max + this.zoomLimits.max * w;
		this.domainLimits.minWidth = w / this.zoomLimits.min;
	}

	/**
	 * Set the zoom depth limit (how many times user can zoom into the data extent).
	 */
	setZoomLimit(zoomDivisor: number): void {
		this.zoomLimits.min = zoomDivisor;
		if (this.#domain.size > 0) {
			this.resetDomainLimits();
		}
	}

	/**
	 * Set the pan boundary limit (how far past data edges user can pan).
	 */
	setPanLimit(panMultiplier: number): void {
		this.zoomLimits.max = panMultiplier;
		if (this.#domain.size > 0) {
			this.resetDomainLimits();
		}
	}

	// --- What each chart sharing the scale asks of it ---

	/** The scale's own, where no chart asks for anything. */
	#ownLimits: { zoom: number; pan: number; disabled: boolean };
	#zoomClaims = new Claims<number>();
	#panClaims = new Claims<number>();
	#disableClaims = new Claims<true>();
	#pinClaims = new Claims<PinnedRange>();

	/**
	 * What one chart's axis asks of the scale: how far it zooms and pans, whether
	 * at all, and the ends it pins. Null: nothing, withdrawing what it asked.
	 * `owner`: the chart and its axis, since both of a chart's can be this scale.
	 *
	 * Charts that share it get one answer: the tightest limit, no zoom or pan if
	 * any wants none, and the widest pinned range, so each can show what it asks.
	 */
	claim(owner: string, asked: AxisClaim | null): void {
		this.#zoomClaims.set(owner, asked?.zoomLimit);
		this.#panClaims.set(owner, asked?.panLimit);
		this.#disableClaims.set(owner, asked?.disableZoom || null);
		const pins = asked?.pinned;
		this.#pinClaims.set(owner, pins && (pins[0] != null || pins[1] != null) ? pins : null);

		const own = this.#ownLimits;
		const zoom = this.#zoomClaims.combine(tighter) ?? own.zoom;
		const pan = this.#panClaims.combine(tighter) ?? own.pan;
		if (zoom !== this.zoomLimits.min) this.setZoomLimit(zoom);
		if (pan !== this.zoomLimits.max) this.setPanLimit(pan);
		this.disableZoom = own.disabled || this.#disableClaims.any;
		this.setPinnedDomain(this.#pinClaims.combine(wider));
	}

	/**
	 * Check if scale has a valid domain from marks.
	 * Returns true if at least one mark has contributed extent data.
	 */
	get hasDomain(): boolean {
		return this.#domain.size > 0;
	}

	/**
	 * Mark scale as ready (after initial data load).
	 */
	setReady(): void {
		this.ready = true;
	}

	// ===========================================================================
	// PRIVATE METHODS
	// ===========================================================================

	#setTarget(min: number, max: number): void {
		// A retarget during a unit-change tween (a fit, a zoom) continues it in
		// slope and offset from where it is; the endpoint spring takes over at rest.
		if (this.#tween) {
			this.#tweenTo(min, max);
			return;
		}
		// An ordinary spring moves the domain: frozen tick sets would stand still.
		this.#endCrossfade();
		this.#springPair.setTarget(this.toSpringSpace(min), this.toSpringSpace(max));
		this._targetVersion++; // Trigger reactivity for target watchers
		this.targetMovedNow();
		this.#ensureAnimating();
	}

	#setInstant(min: number, max: number): void {
		// A change of unit (a rebin, inside `discrete()`): tween, so every value
		// on this scale moves linearly in pixels from where it is drawn.
		if (this.#foldDepth > 0 && this.entered) {
			this.#tweenTo(min, max);
			if (this.#tween && !this.#crossfading) {
				this.#crossfading = true;
				this.#ticksVersion++;
			}
			return;
		}
		this.#tween = null;
		this.#endCrossfade();
		this.#springPair.set(this.toSpringSpace(min), this.toSpringSpace(max));
		this.#renderMin = min;
		this.#renderMax = max;
		this.#updateGpuState();
		this.#frameNo++;
		this._version++;
		this.#ticksVersion++;
		this._targetVersion++; // Trigger reactivity for target watchers
		this.targetMovedNow();
	}

	/**
	 * The unit-change tween while one runs, for morphing marks to ride: its
	 * segment (a new number means re-anchor from what is on screen), the
	 * progress `f` this frame was rendered at, and the target domain's params
	 * packed as the shaders read them. Null when no tween runs. Reused: read
	 * it, don't hold it.
	 */
	get tween(): Readonly<ScaleTween> | null {
		return this.#tween ? this.#published : null;
	}

	/**
	 * Start a tween segment to [min, max] (see `#tween`), from where the
	 * domain is drawn now: from the endpoint spring, or from a segment already
	 * running. Positions are continuous. Velocity: the old motion, converted
	 * by the same linear maps as the values, gives each value `u` a velocity
	 * `va·u − vb`; the new segment moves it at `f′·((1 − a₀)·u + b₀)`. One `f′`
	 * cannot match every `u` unless the two are parallel, so it is fitted by
	 * least squares at the target's two ends (u = 0, 1). On a zero-based axis
	 * `b` stays 0 and the fit is exact for every value. Not clamped either way:
	 * a negative `f′` dips `f` below 0 and turns back, as the endpoint spring
	 * keeps its momentum through a retarget, and a fast takeover can overshoot
	 * 1 and come back. Marks mix by the same `f`, so they extrapolate with the
	 * axis, and the width floor holds `a`.
	 *
	 * KNOWN, ACCEPTED: a speed kink when the domain's MINIMUM moves at the seam
	 * (y panned mid-tween, or a fitted mark whose domain does not start at 0).
	 * Straight paths to the new target can point against the old motion, so
	 * low values can reverse: measured 0.46 of the fastest value's speed for
	 * [100, 300] → [150, 200] (unit-tween.test.ts, the hitch tests). A
	 * zero-based axis — every histogram's count axis, the common case — is
	 * exact, and so is panning x during a rebin, which leaves y's minimum
	 * alone. Checked on device and accepted (2026-11). If it ever reads badly:
	 * carry the old velocity the fit misses as a decaying two-float residual
	 * that the axis and the morphing marks both add, not a pan that ends the
	 * segment (that drops marks back onto the live-domain resolve, which dips).
	 */
	#tweenTo(min: number, max: number): void {
		const c = this.toSpringSpace(min);
		const W = this.toSpringSpace(max) - c;
		if (!(W > 0) || !isFinite(W)) {
			this.#tween = null;
			this.#setInstantSpring(min, max);
			return;
		}
		let a: number;
		let b: number;
		let va: number;
		let vb: number;
		const tween = this.#tween;
		if (tween) {
			// Where the segment is, in its own coordinates (pivot c0, width W0)...
			const f = tween.current;
			const fv = tween.velocity;
			const a0 = this.#tweenA0;
			const b0 = this.#tweenB0;
			const a1 = a0 + f * (1 - a0);
			const b1 = b0 * (1 - f);
			const va1 = fv * (1 - a0);
			const vb1 = -fv * b0;
			// ...and in the new target's: a' = a·W/W0, b' = b + (c0 − c)·a/W0.
			const c0 = this.#tweenPivot;
			const W0 = this.#tweenWidth;
			a = (a1 * W) / W0;
			b = b1 + ((c0 - c) * a1) / W0;
			va = (va1 * W) / W0;
			vb = vb1 + ((c0 - c) * va1) / W0;
		} else {
			// From the endpoint spring: A, B and their velocities, spring space.
			const pair = this.#springPair;
			const A = pair.currentA;
			const w = pair.currentB - A;
			if (!(w > 0)) {
				this.#setInstantSpring(min, max);
				return;
			}
			const vA = pair.a.velocity;
			const vW = pair.b.velocity - vA;
			a = W / w;
			b = (A - c) / w;
			va = (-W * vW) / (w * w);
			vb = (vA * w - (A - c) * vW) / (w * w);
		}
		// The path to the target at u = 0 and u = 1, and the velocity there.
		const d0 = b;
		const d1 = 1 - a + b;
		const v0 = -vb;
		const v1 = va - vb;
		const dd = d0 * d0 + d1 * d1;
		const fv = dd > 1e-24 ? (v0 * d0 + v1 * d1) / dd : 0;

		const next = tween ?? new Spring(0, SCALE_SPRING_PRESETS.reset);
		next.set(0);
		next.velocity = fv;
		next.setTarget(1);
		this.#tween = next;
		this.#tweenA0 = a;
		this.#tweenB0 = b;
		this.#tweenPivot = c;
		this.#tweenWidth = W;
		// A path is linear in u, so its longest is at an end.
		this.#tweenPrecision = TWEEN_PRECISION / Math.max(Math.abs(d0), Math.abs(d1), 1e-12);

		const published = this.#published;
		published.segment++;
		published.f = 0;
		// The crossfade's clock restarts with every segment, from the opacities
		// on screen (#freezeTicks).
		this.#fadeElapsed = 0;
		this.#fadeRendered = 0;
		// From the spring-space endpoints the tween lands on (#endTween), not from
		// [min, max]: on a log scale the round trip can differ in the last bit,
		// and marks must mix toward exactly the domain they land in.
		this.transformForGpu(
			this.fromSpringSpace(c),
			this.fromSpringSpace(c + W),
			published.targetParams
		);

		this._targetVersion++; // Trigger reactivity for target watchers
		this.targetMovedNow();
		this.#ensureAnimating();
	}

	/**
	 * Spring-space endpoints [A, B] at the segment's progress `f`. `a` is kept
	 * above a small positive floor: from rest a critically damped spring never
	 * crosses its target, but a segment that takes over a fast-widening
	 * spring's velocity can overshoot, carrying `a` through zero, and the width
	 * would turn infinite or negative for every consumer of the scale.
	 */
	#fromTween(f: number, out: Float64Array): void {
		const a = this.#tweenA0 + f * (1 - this.#tweenA0);
		const b = this.#tweenB0 * (1 - f);
		const width = this.#tweenWidth / Math.max(a, TWEEN_MIN_A);
		const A = this.#tweenPivot + b * width;
		out[0] = A;
		out[1] = A + width;
	}

	/** The tween is done: the endpoint spring takes over, at rest on its target. */
	#endTween(): void {
		const c = this.#tweenPivot;
		this.#tween = null;
		// The crossfade runs on its own clock and may outlast the tween (step).
		this.#springPair.set(c, c + this.#tweenWidth);
	}

	/** The spring-space endpoints drawn now, whichever spring runs. */
	#currentSpring(out: Float64Array): void {
		if (this.#tween) this.#fromTween(this.#tween.current, out);
		else {
			out[0] = this.#springPair.currentA;
			out[1] = this.#springPair.currentB;
		}
	}

	/** The spring-space endpoints being moved toward, whichever spring runs. */
	#targetSpring(out: Float64Array): void {
		if (this.#tween) {
			out[0] = this.#tweenPivot;
			out[1] = this.#tweenPivot + this.#tweenWidth;
		} else {
			out[0] = this.#springPair.targetA;
			out[1] = this.#springPair.targetB;
		}
	}

	/** An instant set that never tweens (a degenerate tween target). */
	#setInstantSpring(min: number, max: number): void {
		this.#endCrossfade();
		this.#springPair.set(this.toSpringSpace(min), this.toSpringSpace(max));
		this.#renderMin = min;
		this.#renderMax = max;
		this.#updateGpuState();
		this.#frameNo++;
		this._version++;
		this.#ticksVersion++;
		this._targetVersion++;
		this.targetMovedNow();
	}

	/**
	 * Run `update` as a DISCRETE change (today: a rebin's change of unit): an
	 * instant domain change it makes runs as a tween segment (#tweenTo) that
	 * morphing marks ride, static marks follow through the render domain, and
	 * the axis crossfades in place (`tickFrame`). The caller decides what is
	 * discrete; the scale does not know why. Not for a change nobody watched
	 * (an entrance, a catch-up). An update that changes nothing, or springs,
	 * is unaffected.
	 */
	discrete(update: () => void): void {
		this.#foldDepth++;
		try {
			update();
		} finally {
			this.#foldDepth--;
		}
	}

	#setStiffness(stiffness: number): void {
		this.#springPair.configure(stiffness);
	}

	#updateGpuState(): void {
		this.transformForGpu(this.#renderMin, this.#renderMax, this.gpuState);
	}

	/** targetMovedNow’s scratch: no array a call. */
	#targetScratch: Float64Array = new Float64Array(2);

	/** Tell `targetMoved` where the target is now, in data units. */
	protected targetMovedNow(): void {
		const out = this.#targetScratch;
		this.#targetSpring(out);
		this.targetMoved(this.fromSpringSpace(out[0]), this.fromSpringSpace(out[1]));
	}

	/**
	 * The target was written, by whatever wrote it (a pan, a zoom, a domain
	 * set, a tween segment, a grab): `[min, max]`, the view the scale is
	 * heading to, in data units. Not called per frame of the motion toward
	 * it. For a subclass that keys something to where the view is going (a
	 * time scale's query origin). Nothing here.
	 */
	// eslint-disable-next-line @typescript-eslint/no-unused-vars
	protected targetMoved(min: number, max: number): void {}

	/**
	 * Every value this scale holds in data units, moved by `d`: what a time
	 * scale does when its origin t0 moves, so the same offsets keep naming the
	 * same instants. The drawn and target domains (velocities kept), a running
	 * tween, a drag's start, the extent and its limits, and the selection.
	 * For a scale whose spring space is its data units (linear, time). The
	 * caller writes the GPU params again (`refreshGpuState`).
	 */
	protected shiftOffsets(d: number): void {
		if (d === 0 || !Number.isFinite(d)) return;
		const pair = this.#springPair;
		pair.a.current += d;
		pair.a.target += d;
		pair.b.current += d;
		pair.b.target += d;
		this.#renderMin += d;
		this.#renderMax += d;
		if (this.#tween) this.#tweenPivot += d;
		const pan = this.#panContext;
		if (pan) {
			pan.initialMin += d;
			pan.initialMax += d;
		}
		// The extent too: refreshExtent compares a new one against it, and
		// unshifted, a same-width extent one shift later would read as unchanged.
		this.#extent[0] += d;
		this.#extent[1] += d;
		this.#resolved[0] += d;
		this.#resolved[1] += d;
		this.domainLimits.min += d;
		this.domainLimits.max += d;
		if (this.#selectionActive) {
			this.#selectionBuffer[0] += d;
			this.#selectionBuffer[1] += d;
			this.#selectionVersion++;
		}
		this._targetVersion++;
	}

	/**
	 * The GPU params again from the domain as drawn: for a subclass whose
	 * `transformForGpu` changed (a time scale's GPU origin). The scale joins
	 * the loop for a frame, so its charts are drawn through the new params.
	 * A running tween's target too: marks riding it mix toward it every frame,
	 * and it was made under the old transform when its segment began.
	 */
	protected refreshGpuState(): void {
		this.#updateGpuState();
		if (this.#tween) {
			const c = this.#tweenPivot;
			this.transformForGpu(
				this.fromSpringSpace(c),
				this.fromSpringSpace(c + this.#tweenWidth),
				this.#published.targetParams
			);
		}
		this.#ensureAnimating();
	}

	/** The domain as drawn, into `out`, read without subscribing. */
	protected drawnDomainInto(out: Float64Array): Float64Array {
		out[0] = this.#renderMin;
		out[1] = this.#renderMax;
		return out;
	}

	/** gpuExtentInto's scratch: no object a call. */
	#extentGpu: GpuScaleState = { domainMin: 0, domainMax: 0, domainScale: 0, p4: 0 };

	/**
	 * The data's extent in the units the GPU params are in (`transformForGpu`:
	 * a log scale's logs, a time scale's offsets), as [lo, hi] into `out`: how
	 * far there is anything to draw, for a pan image (GPUCoordinator).
	 */
	gpuExtentInto(out: Float64Array): Float64Array {
		this.transformForGpu(this.#extent[0], this.#extent[1], this.#extentGpu);
		out[0] = this.#extentGpu.domainMin;
		out[1] = this.#extentGpu.domainMax;
		return out;
	}

	/**
	 * The domain being moved toward in the units the GPU params are in, as
	 * [p1, p2, p3] into `out` from `at`: where a zoom or pan under way will
	 * rest, for a pan image drawn ahead of it (GPUCoordinator).
	 */
	gpuTargetInto(out: Float64Array, at: number): Float64Array {
		this.#targetSpring(this.#springOutputScratch);
		this.transformForGpu(
			this.fromSpringSpace(this.#springOutputScratch[0]),
			this.fromSpringSpace(this.#springOutputScratch[1]),
			this.#extentGpu
		);
		out[at] = this.#extentGpu.domainMin;
		out[at + 1] = this.#extentGpu.domainMax;
		out[at + 2] = this.#extentGpu.domainScale;
		return out;
	}

	/**
	 * The domain as it will be drawn `seconds` from now if no input follows
	 * (the springs' own solution, as updateRenderState extrapolates a frame),
	 * in the units the GPU params are in, as [p1, p2, p3] into `out` from
	 * `at`: where a zoom's next pan image is drawn for.
	 */
	gpuAheadInto(out: Float64Array, at: number, seconds: number): Float64Array {
		const scratch = this.#springOutputScratch;
		if (this.#tween) this.#fromTween(this.#tween.getRenderable(seconds), scratch);
		else this.#springPair.getRenderableInto(seconds, scratch);
		this.transformForGpu(
			this.fromSpringSpace(scratch[0]),
			this.fromSpringSpace(scratch[1]),
			this.#extentGpu
		);
		out[at] = this.#extentGpu.domainMin;
		out[at + 1] = this.#extentGpu.domainMax;
		out[at + 2] = this.#extentGpu.domainScale;
		return out;
	}

	#ensureAnimating(): void {
		if (!this.#isAnimating && this.#gpuCoordinator) {
			this.#isAnimating = true;
			this.#gpuCoordinator.addAnimatingScale(this);
		}
	}

	#applyZoomToTarget(tCenter: number, scaleFactor: number): void {
		this.#targetSpring(this.#springOutputScratch);
		const min = this.fromSpringSpace(this.#springOutputScratch[0]);
		const max = this.fromSpringSpace(this.#springOutputScratch[1]);

		// tCenter is already a visual [0,1] fraction from screen position —
		// no normalizeValue needed, so the cursor stays perfectly anchored
		// regardless of render-vs-target spring lag.
		const newVisualWidth = 1.0 / scaleFactor;

		// Zoom around tCenter: preserve its relative visual position
		const newTMin = tCenter - tCenter * newVisualWidth;
		const newTMax = newTMin + newVisualWidth;

		// Convert back to data space
		let newMin = this.denormalizeValue(newTMin, min, max);
		let newMax = this.denormalizeValue(newTMax, min, max);

		// Enforce minimum zoom level in visual space (works for all scale types),
		// against the extent the limits were set from (pins included)
		const extMin = this.#resolved[0];
		const extMax = this.#resolved[1];
		const minVisualWidth = 1.0 / this.zoomLimits.min;
		const visNewMin = this.normalizeValue(newMin, extMin, extMax);
		const visNewMax = this.normalizeValue(newMax, extMin, extMax);

		if (visNewMax - visNewMin < minVisualWidth) {
			const visMid = (visNewMin + visNewMax) / 2;
			newMin = this.denormalizeValue(visMid - minVisualWidth / 2, extMin, extMax);
			newMax = this.denormalizeValue(visMid + minVisualWidth / 2, extMin, extMax);
		}

		const clamped = this.#clampDomain(this.toSpringSpace(newMin), this.toSpringSpace(newMax));
		this.#setTarget(clamped.min, clamped.max);
	}

	/**
	 * A view held within the pan limits, its width kept: given in spring space,
	 * where the width is what is on screen, for every scale type (kept in data
	 * units, a log axis zoomed at its limit). As data values.
	 */
	#clampDomain(lo: number, hi: number): { min: number; max: number } {
		const limits = this.domainLimits;
		const limitLo = this.toSpringSpace(limits.min);
		const limitHi = this.toSpringSpace(limits.max);
		const width = hi - lo;

		if (width > limitHi - limitLo) {
			this.#clampResult.min = limits.min;
			this.#clampResult.max = limits.max;
			return this.#clampResult;
		}

		if (lo < limitLo) {
			lo = limitLo;
			hi = lo + width;
		}
		if (hi > limitHi) {
			hi = limitHi;
			lo = Math.max(limitLo, hi - width);
		}

		this.#clampResult.min = this.fromSpringSpace(lo);
		this.#clampResult.max = this.fromSpringSpace(hi);
		return this.#clampResult;
	}

	// ===========================================================================
	// PROTECTED METHODS (for subclass access)
	// ===========================================================================

	/**
	 * Reinitialize spring and GPU state after subclass private fields are ready.
	 * Subclasses must call this at the end of their constructor.
	 */
	protected _reinitScale(): void {
		// Re-set spring into transformed space using current render values
		this.#springPair.set(this.toSpringSpace(this.#renderMin), this.toSpringSpace(this.#renderMax));
		this.#springPair.setTarget(
			this.toSpringSpace(this.#renderMin),
			this.toSpringSpace(this.#renderMax)
		);
		this.#updateGpuState();
	}

	// ===========================================================================
	// TEMPLATE METHOD HOOKS (override in LogScaleState, SymlogScaleState)
	// ===========================================================================

	/**
	 * Write GPU SSBO parameters into the output object (zero-alloc).
	 * Override to pre-compute transformed domain values (e.g., log(domainMin)).
	 */
	protected transformForGpu(min: number, max: number, out: GpuScaleState): void {
		const range = max - min;
		out.domainMin = min;
		out.domainMax = max;
		out.domainScale = range === 0 ? 0 : 1 / range;
		out.p4 = 0;
	}

	/**
	 * Normalize a data value to visual [0,1] space within the given domain.
	 * Override for nonlinear mappings (log, symlog).
	 */
	protected normalizeValue(value: number, min: number, max: number): number {
		const range = max - min;
		return range === 0 ? 0 : (value - min) / range;
	}

	/**
	 * Convert a visual [0,1] fraction back to a data value within the given domain.
	 * Override for nonlinear mappings (log, symlog).
	 */
	protected denormalizeValue(t: number, min: number, max: number): number {
		return min + t * (max - min);
	}

	/**
	 * Transform a data value into the space the spring animates in.
	 * Linear: identity. Log: Math.log. Symlog: sign(x)*log1p(|x/C|).
	 * This ensures spring physics produce visually uniform motion.
	 */
	protected toSpringSpace(value: number): number {
		return value;
	}

	/**
	 * Inverse of toSpringSpace — convert spring value back to data space.
	 */
	protected fromSpringSpace(value: number): number {
		return value;
	}

	// ===========================================================================
	// CLEANUP
	// ===========================================================================

	destroy(): void {
		this.#isAnimating = false;
		if (this.#gpuCoordinator?.removeAnimatingScale) {
			this.#gpuCoordinator.removeAnimatingScale(this);
		}
	}
}
