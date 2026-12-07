// =============================================================================
// AdaptiveBinRung — adaptive query modifier rung for histogram re-binning
//
// Owns domain watching and re-bin triggering. Frame callback provides proven
// post-render timing semantics. Multiplier changes flow through
// chartContext.setBinStepMultiplier → AutoBinNode reads at resolve time —
// rung and node are decoupled.
//
// A re-bin is decided from the VIEW alone: its rebin level (sql/bin.ts,
// rebinLevel), against the level the mark's bins were last resolved at. No
// baseline of the rung's own, so two marks on one field re-bin on the same
// frame, whenever each was mounted or last re-binned.
//
// No DensityHost — bin metrics are derived geometrically from data.
// =============================================================================

import type { GPUCoordinator } from '$lib/gpu/GPUCoordinator.svelte';
import type { ChartContext } from '$lib/types';
import type {
	BinRebinEvent,
	MarkLODDiagnostics,
	ParamDescriptor,
	ParamReadout
} from './param-types';
import {
	BIN_MULTIPLIER_MAX,
	BIN_MULTIPLIER_MIN,
	isCoarserWheel,
	multiplierBound
} from './bin-multiplier';

export interface AdaptiveBinRungConfig {
	/** Which axes have bin channels. */
	binAxes: ('x' | 'y')[];
	/** Getter for mark data (MarkLifecycle.data). */
	getData: () => { getColumn(ch: string): ArrayLike<unknown> | null; length: number } | null;
	/**
	 * The rebin level of a view [lo, hi] on a binned axis (rebinLevel over the
	 * binned field's extent). Called every frame: no allocation.
	 */
	levelOf: (axis: 'x' | 'y', lo: number, hi: number) => number;
	/**
	 * Whether the mark's bins, resolved at the view [lo, hi], differ from the
	 * ones it has. Asked only when the level changed: neighbouring levels often
	 * round to the same nice step, and a re-bin to the same bins changes nothing.
	 */
	binsDiffer: (axis: 'x' | 'y', lo: number, hi: number) => boolean;
	/** Trigger re-bin on MarkLifecycle. */
	triggerReBin: (axis: string, domain: number[]) => void;
	/**
	 * Whether the mark's bins are held at a bound: `finest` (a path mark's, which
	 * must stay padded) or `coarsest` (the fewest a path may have). For the
	 * palette's readout.
	 */
	held?: () => 'finest' | 'coarsest' | null;
	/**
	 * Each frame's viewport on a binned axis while no rebin is due, for the
	 * mark's bin window (bin-window.ts). Not called while a rebin is due: the
	 * rebin carries the window, and moving it first would query the old step.
	 * The domain is the rung's own buffer: read it, do not keep it.
	 */
	onViewport?: (axis: 'x' | 'y', domain: [number, number]) => void;
	/**
	 * The bins as they are planned for the view `lo..hi` now (at the current
	 * multiplier), in words: `1 h bins`, `bins of 2.5`. For the readout.
	 */
	binLabel?: (axis: 'x' | 'y', lo: number, hi: number) => string | null;
}

export class AdaptiveBinRung {
	destroyed: boolean = false;

	// --- Dependencies ---
	#gpuCoordinator: GPUCoordinator;
	#chartContext: ChartContext;
	#binAxes: ('x' | 'y')[];
	#getData: () => { getColumn(ch: string): ArrayLike<unknown> | null; length: number } | null;
	#levelOf: (axis: 'x' | 'y', lo: number, hi: number) => number;
	#binsDiffer: (axis: 'x' | 'y', lo: number, hi: number) => boolean;
	#triggerReBin: (axis: string, domain: number[]) => void;
	#held: (() => 'finest' | 'coarsest' | null) | null;
	#binLabel: ((axis: 'x' | 'y', lo: number, hi: number) => string | null) | null;
	#onViewport: ((axis: 'x' | 'y', domain: [number, number]) => void) | null;

	// --- Internal state ---
	#frameCallback: ((isAnimating: boolean) => void) | null;
	#prevMultiplier: number;
	/**
	 * The level each axis's bins were last resolved at. 0 until a re-bin: a
	 * mark's first bins are of the field's whole extent, unless they were
	 * planned at a view (`resolvedAt`).
	 */
	#level = { x: 0, y: 0 };
	/**
	 * A view the mark's first bins were planned at (`resolvedAt`), per axis,
	 * until its level is taken: on the first frame with rows, when the field's
	 * extent is known. Reused arrays: nothing is allocated to say it.
	 */
	#plannedAt: { x: [number, number]; y: [number, number] } = { x: [0, 0], y: [0, 0] };
	#planned = { x: false, y: false };
	/** The level of the view last read, per axis; NaN before the first. */
	#viewLevel = { x: NaN, y: NaN };
	/** Whether the mark has had rows: re-bins start with its first. */
	#seenData = false;
	/** The view read this frame, per axis: reused, so a frame allocates nothing. */
	#view: { x: [number, number]; y: [number, number] } = { x: [0, 0], y: [0, 0] };
	#rebinTimeout: ReturnType<typeof setTimeout> | null = null;

	// --- Diagnostics (non-reactive, polled) ---
	frameCallbackCount: number = 0;
	/**
	 * The last re-bins, oldest first: when, on which axis, the view and its
	 * level, the level before, the step multiplier, and what asked (`level`: the
	 * view reached another level; `multiplier`: shift+scroll). For a test page's
	 * log: a re-bin nobody asked for shows here with the view that caused it.
	 */
	readonly history: BinRebinEvent[] = [];

	/** The first bin's width in data units, from the rows on screen. For the palette. */
	get binStep(): number {
		const data = this.#getData();
		if (!data || data.length < 1) return 0;
		const axis = this.#binAxes[0];
		const lower = data.getColumn(axis === 'x' ? 'x1' : 'y1');
		const upper = data.getColumn(axis === 'x' ? 'x2' : 'y2');
		if (!lower || !upper) return 0;
		return Math.abs(Number(upper[0]) - Number(lower[0]));
	}

	/** About how many bins the view holds. For the palette. */
	get numVisibleBins(): number {
		const step = this.binStep;
		const axis = this.#binAxes[0];
		if (!(step > 0) || !this.#readView(axis)) return 0;
		const view = this.#view[axis];
		return (view[1] - view[0]) / step;
	}

	/** A bin's width in device pixels. For the palette. */
	get binWidthPx(): number {
		const bins = this.numVisibleBins;
		if (!(bins > 0)) return 0;
		const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
		const extent =
			this.#binAxes[0] === 'x' ? this.#chartContext.innerWidth : this.#chartContext.innerHeight;
		return (extent * dpr) / bins;
	}

	/** Current bound in multiplier space: 'max' at finest, 'min' at coarsest, else null. */
	bound(): 'min' | 'max' | null {
		const b = this.#held?.() ?? multiplierBound(this.#chartContext.binStepMultiplier ?? 1.0);
		return b === 'finest' ? 'max' : b === 'coarsest' ? 'min' : null;
	}

	/** Expose chart-level `bin.multiplier` as a ParamDescriptor for palette and Shift+scroll. */
	param(): ParamDescriptor {
		return {
			id: 'bin.multiplier',
			label: 'multiplier',
			get: () => this.#chartContext.binStepMultiplier ?? 1.0,
			set: (v) => this.#chartContext.setBinStepMultiplier?.(Number(v)),
			range: { min: BIN_MULTIPLIER_MIN, max: BIN_MULTIPLIER_MAX, step: 0.1, bigStep: 0.5 },
			scrub: {
				step: (wheel) => this.adjustResolution(wheel),
				// Finer is the multiplier's max (bound).
				towards: (wheel) => (isCoarserWheel(wheel) ? 'min' : 'max'),
				readout: () => this.readout(),
				bound: () => this.bound()
			},
			readouts: () => {
				const rows: ParamReadout[] = [
					{ label: 'bins', value: String(Math.round(this.numVisibleBins)) },
					{ label: 'bin width', value: `${this.binWidthPx.toFixed(1)} px` },
					{ label: 'step', value: this.binStep.toPrecision(3) }
				];
				const held = this.#held?.() ?? null;
				if (held) {
					rows.push({
						label: held,
						value: held === 'finest' ? 'at the padding limit' : 'the fewest a path draws',
						active: true
					});
				}
				return rows;
			},
			summary: () => `${Math.round(this.numVisibleBins)} bins`
		};
	}

	/** Diagnostic snapshot for test and benchmark pages. */
	diagnostics(): NonNullable<MarkLODDiagnostics['bins']> {
		return {
			binStep: this.binStep,
			numVisibleBins: this.numVisibleBins,
			binWidthPx: this.binWidthPx,
			frameCallbackCount: this.frameCallbackCount,
			history: this.history
		};
	}

	constructor(
		gpuCoordinator: GPUCoordinator,
		chartContext: ChartContext,
		config: AdaptiveBinRungConfig
	) {
		this.#gpuCoordinator = gpuCoordinator;
		this.#chartContext = chartContext;
		this.#binAxes = config.binAxes;
		this.#getData = config.getData;
		this.#levelOf = config.levelOf;
		this.#binsDiffer = config.binsDiffer;
		this.#triggerReBin = config.triggerReBin;
		this.#held = config.held ?? null;
		this.#binLabel = config.binLabel ?? null;
		this.#onViewport = config.onViewport ?? null;
		this.#prevMultiplier = chartContext.binStepMultiplier ?? 1.0;

		// Frame callback for domain watching
		this.#frameCallback = (_isAnimating: boolean) => this.#onFrame();
		gpuCoordinator.addFrameCallback(this.#frameCallback);
	}

	/**
	 * The mark's first bins were planned at the view [lo, hi] (Bins'
	 * `seedInitialView`), not at the field's whole extent. Without this the
	 * rung counts them at level 0, and a view that IS at level 0 then never
	 * re-bins them: bins planned for a view the chart no longer shows (a scale
	 * that kept another column's view) would stay.
	 */
	resolvedAt(axis: 'x' | 'y', lo: number, hi: number): void {
		const at = this.#plannedAt[axis];
		at[0] = lo;
		at[1] = hi;
		this.#planned[axis] = true;
	}

	// =========================================================================
	// Frame callback — re-bin triggering
	// =========================================================================

	#onFrame(): void {
		if (this.destroyed) return;
		this.frameCallbackCount++;

		// 1. Check multiplier changes BEFORE data gate — shift+scroll must
		//    trigger re-bins even while a previous query is in-flight.
		const multiplier = this.#chartContext.binStepMultiplier ?? 1.0;
		if (multiplier !== this.#prevMultiplier) {
			this.#prevMultiplier = multiplier;
			const axis = this.#binAxes[0];
			if (this.#readView(axis)) this.#reBin(axis, 'multiplier');
			return;
		}

		// 2. Nothing to re-bin before the mark's first rows. Asked until it has
		//    some, not on every frame after.
		if (!this.#seenData) {
			const data = this.#getData();
			if (!data || data.length < 1) return;
			this.#seenData = true;
		}

		// 3. Each binned axis: a re-bin when its view is at another level. The
		//    level is worked out when the view moved, not on every frame: most
		//    frames are of another chart, or of this one's marks, not its view.
		for (const axis of this.#binAxes) {
			if (this.#planned[axis]) {
				// The first bins were planned at a view: its level is the one they
				// are at, and a view at another level is a re-bin like any other.
				this.#planned[axis] = false;
				const at = this.#plannedAt[axis];
				this.#level[axis] = this.#levelOf(axis, at[0], at[1]);
			}
			const view = this.#view[axis];
			const lo = view[0];
			const hi = view[1];
			if (!this.#readView(axis)) continue;
			if (view[0] !== lo || view[1] !== hi || Number.isNaN(this.#viewLevel[axis])) {
				this.#viewLevel[axis] = this.#levelOf(axis, view[0], view[1]);
			}
			if (this.#viewLevel[axis] !== this.#level[axis]) {
				this.#debouncedReBin(axis);
			} else {
				this.#onViewport?.(axis, view);
			}
		}
	}

	// =========================================================================
	// Domain reading + re-bin decision
	// =========================================================================

	/** The axis's target domain into `#view[axis]`; false when it has none. */
	#readView(axis: 'x' | 'y'): boolean {
		const scaleState =
			axis === 'x' ? this.#chartContext.xScaleState : this.#chartContext.yScaleState;
		if (!scaleState || !('domain' in scaleState)) return false;
		const domain = (scaleState as { domain?: { target?: [number, number] } }).domain;
		if (!domain?.target) return false;
		const [lo, hi] = domain.target;
		if (!isFinite(lo) || !isFinite(hi) || lo >= hi) return false;
		const view = this.#view[axis];
		view[0] = lo;
		view[1] = hi;
		return true;
	}

	#debouncedReBin(axis: 'x' | 'y'): void {
		if (this.#rebinTimeout !== null) return;
		this.#rebinTimeout = setTimeout(() => {
			this.#rebinTimeout = null;
			if (this.destroyed) return;
			// Read live domain at execution time — during fast zoom the domain
			// may have moved significantly since the re-bin was scheduled.
			if (!this.#readView(axis)) return;
			const view = this.#view[axis];
			const level = this.#levelOf(axis, view[0], view[1]);
			if (level === this.#level[axis]) return;
			// The same bins at this level (a nice step spans several): nothing to
			// query. The level is taken, so the question is not asked every frame.
			if (!this.#binsDiffer(axis, view[0], view[1])) {
				this.#level[axis] = level;
				return;
			}
			this.#reBin(axis, 'level');
		}, 16);
	}

	/** Re-bin at the view in `#view[axis]`, and take its level. */
	#reBin(axis: 'x' | 'y', why: 'level' | 'multiplier'): void {
		const view = this.#view[axis];
		const from = this.#level[axis];
		this.#level[axis] = this.#levelOf(axis, view[0], view[1]);
		if (this.history.length >= 64) this.history.shift();
		this.history.push({
			t: performance.now(),
			axis,
			lo: view[0],
			hi: view[1],
			level: this.#level[axis],
			from,
			multiplier: this.#chartContext.binStepMultiplier ?? 1.0,
			why
		});
		this.#triggerReBin(axis, [view[0], view[1]]);
	}

	// =========================================================================
	// Shift+scroll — adjust multiplier
	// =========================================================================

	/**
	 * Whether it changed the bins: not when the multiplier is at its bound, nor
	 * when the bins are already held at the bound it asks past (the finest for
	 * a finer step, the coarsest for a coarser one), where a changed multiplier
	 * gives the same bins. There the multiplier is left as it is: moved on, it
	 * ran up a debt of steps that changed nothing on screen, and turning back
	 * first paid it off, gesture after gesture, before the bins moved at all.
	 *
	 * `wheel`: the gesture's signed step (shiftWheelDelta), negative for finer.
	 */
	adjustResolution(wheel: number): boolean {
		if (wheel === 0) return false;
		const delta = isCoarserWheel(wheel) ? -0.035 : 0.035;
		const held = this.#held?.() ?? null;
		if (held === (delta > 0 ? 'finest' : 'coarsest')) return false;
		// Apply to chartContext (which clamps and persists to ChartConfig); frame callback detects the change.
		return this.#chartContext.adjustBinMultiplier?.(delta) ?? false;
	}

	/**
	 * The bins Shift+scroll just set, as planned at the view now: the readout
	 * changes on the wheel tick, not a query later. With the bound they are
	 * at, where a step further changes nothing: `1 h bins · finest`. A path
	 * mark's own (held), else the multiplier's range.
	 */
	readout(): string | null {
		const axis = this.#binAxes[0];
		if (!axis || !this.#readView(axis)) return null;
		const view = this.#view[axis];
		const label = this.#binLabel?.(axis, view[0], view[1]) ?? null;
		if (!label) return null;
		const bound = this.#held?.() ?? multiplierBound(this.#chartContext.binStepMultiplier ?? 1.0);
		return bound ? `${label} · ${bound}` : label;
	}

	// =========================================================================
	// Lifecycle
	// =========================================================================

	destroy(): void {
		this.destroyed = true;

		if (this.#frameCallback) {
			this.#gpuCoordinator.removeFrameCallback(this.#frameCallback);
			this.#frameCallback = null;
		}

		if (this.#rebinTimeout !== null) {
			clearTimeout(this.#rebinTimeout);
			this.#rebinTimeout = null;
		}
	}
}
