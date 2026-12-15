import type { DensityContext, DensityHost } from './DensityHost.svelte';

/** Signed Shift+scroll scrubbing contract on a scrubbable ParamDescriptor. */
export interface ParamScrub {
	/** Apply a signed wheel step (shiftWheelDelta); returns true if the value changed. */
	readonly step: (wheel: number) => boolean;
	/** Short readout for ChartReadout (e.g. "1 h bins · finest", "top 5", "smooth 7, centered"). */
	readonly readout: () => string | null;
	/** Whether the param is currently pinned at its min or max bound. */
	readonly bound: () => 'min' | 'max' | null;
	/**
	 * Which bound a wheel step (shiftWheelDelta) pushes toward: a scroll at a
	 * bound is a push past it only this way, not a step away from it that has
	 * not added up to a change yet. Absent: never a push.
	 */
	readonly towards?: (wheel: number) => 'min' | 'max';
}

/** Diagnostic readout row rendered alongside a param in the palette. */
export interface ParamReadout {
	readonly label: string;
	readonly value: string;
	readonly active?: boolean;
}

/**
 * Plain data descriptor for a scrubbable or palette-editable parameter.
 * Declared by the recipe, transform, or mark that owns the value.
 */
export interface ParamDescriptor {
	/** Stable param id (e.g. 'bin.multiplier', 'topN.n', 'smooth.window', 'dots.threshold'). */
	readonly id: string;
	/** Label shown in the command palette. */
	readonly label: string;
	/** Current effective value (override if active, else authored base). */
	readonly get: () => number | string;
	/** Write a new value (persisted to ChartConfig's override channel). */
	readonly set: (value: number | string) => void;
	/** Numeric bounds and step sizes for numeric palette inputs. */
	readonly range?: {
		readonly min: number;
		readonly max: number;
		readonly step: number;
		readonly bigStep?: number;
	};
	/** Discrete option values for option-cycling palette controls. */
	readonly options?: readonly string[];
	/** Present only on Shift+scroll-scrubbable params (absent on palette-only tunables). */
	readonly scrub?: ParamScrub;
	/** Optional diagnostic readouts shown alongside this param in the palette. */
	readonly readouts?: () => ReadonlyArray<ParamReadout>;
	/** Short summary for the collapsed palette row (e.g. "24 bins", "±7", "top 5"). */
	readonly summary?: () => string | null;
}

/** Re-bin event recorded by AdaptiveBinRung for diagnostic/benchmark logs. */
export interface BinRebinEvent {
	readonly t: number;
	readonly axis: 'x' | 'y';
	readonly lo: number;
	readonly hi: number;
	readonly level: number;
	readonly from: number;
	readonly multiplier: number;
	readonly why: 'level' | 'multiplier';
}

/** Non-reactive diagnostic snapshot exposed by MarkParamSurface for test/benchmark pages. */
export interface MarkLODDiagnostics {
	readonly bins?: {
		readonly binStep: number;
		readonly numVisibleBins: number;
		readonly binWidthPx: number;
		readonly frameCallbackCount: number;
		readonly history: ReadonlyArray<BinRebinEvent>;
	};
	readonly dotRadius?: number;
	/**
	 * A line's M4 mode: 'auto' lets the GPU decide each frame, 'decimate'
	 * forces it, 'off' has no decimator.
	 */
	readonly decimation?: 'auto' | 'decimate' | 'off';
}

/**
 * What a suggestion to show a mark another way (mark-suggestions.ts) asks of
 * it: read when a suggestion is weighed, never per frame.
 */
export interface MarkSuggestionFacts {
	/**
	 * A mark binned on x and y: its fill summed over the bins that meet the
	 * view. With a count() fill, the rows in view (bins at the edge count
	 * whole). Null: not binned on both axes, or no data yet.
	 */
	readonly binnedFillInView: number | null;
	/** The table's rows, once counted; null before, or when they cannot be counted. */
	readonly tableRows: number | null;
	/** The most rows a resident scatter can hold on this device; null without one. */
	readonly maxResidentRows: number | null;
	/** The plot's area in CSS pixels, for how much dots would cover it; null before layout. */
	readonly plotArea: number | null;
}

/**
 * Per-mark parameter surface registered with ChartConfig.
 * Provides generic param iteration for the palette, Shift+scroll scrubbing,
 * and density/LOD diagnostics.
 */
export interface MarkParamSurface {
	/** All live params on this mark, in palette order (cached; do not mutate). */
	getParams(): readonly ParamDescriptor[];
	/** First Shift+scroll-scrubbable param on this mark, or null if none. */
	getScrubParam(): ParamDescriptor | null;
	/** Shift+scroll over the mark: routes to its first scrub-enabled param. */
	scrub(wheel: number): boolean;
	/** Short readout from the mark's scrub param; null if none. */
	readout(): string | null;
	/** Current bound of the mark's scrub param ('min' | 'max' | null). */
	bound(): 'min' | 'max' | null;
	/** Which bound a wheel step pushes the scrub param toward (ParamScrub.towards); null: none. */
	towards?(wheel: number): 'min' | 'max' | null;
	/** Density context for palette/diagnostic display (null if no DensityHost). */
	getDensityCtx(): DensityContext | null;
	/** DensityHost for non-reactive diagnostic polling (queryLatencyMs, frameCallbackCount, etc.). */
	getDensityHost(): DensityHost | null;
	/** Optional diagnostic snapshot for test pages (bin metrics/history, dotRadius). */
	getDiagnostics?(): MarkLODDiagnostics;
	/** What suggestions to show the mark another way ask of it (mark-suggestions.ts). */
	suggestionFacts?(): MarkSuggestionFacts;
}
