import type { ParamDescriptor } from './param-types';
import type { RollingAvgNode, SmoothMode } from '$lib/sql/rolling-avg';
import type { LODConfig } from '$lib/types';
import { isCoarserWheel } from './bin-multiplier';
import { KDE_COMMON, KDE_PER_SERIES } from '$lib/transforms/kde';

/** Shared authored base values for LineMark's LOD params (used by LineMark and exportSpec). */
export function lodParamBases(
	lod: LODConfig | boolean | undefined,
	dotRadius: number | undefined
): {
	smoothWindow: number;
	smoothMode: SmoothMode;
	dotsThreshold: number;
	dotsR: number;
} {
	const cfg = typeof lod === 'object' && lod ? lod : null;
	const smooth = cfg && typeof cfg.smooth === 'object' ? cfg.smooth : null;
	const dots = cfg && typeof cfg.dots === 'object' ? cfg.dots : null;
	const dr = dotRadius ?? 0;
	return {
		smoothWindow: smooth?.window ?? 0,
		smoothMode: (smooth?.mode ?? 'centered') as SmoothMode,
		dotsThreshold: dots?.threshold ?? 18,
		dotsR: dots?.r ?? (dr > 0 ? dr : 2.5)
	};
}

/** Scroll pixels accumulated per integer step (matches SmoothRung). */
const STEP_PX = 60;
const ROLLING_MAX = 100;

/** The faintest a scrubbed opacity goes: overplotting thinned to about 1 in 50. */
export const OPACITY_MIN = 0.02;
export const OPACITY_MAX = 1;
/** Each Shift+scroll step multiplies or divides the opacity by this: its range is read in ratios. */
const OPACITY_RATIO = 1.25;

export interface OpacityParamOptions {
	/** The mark's authored constant opacity. */
	getBase: () => number;
	/**
	 * Whether Shift+scroll scrubs it (default true): dots thin their overplotting
	 * so; a mark whose opacity is set for it (rects dimmed under a layer) keeps
	 * it in the palette only.
	 */
	scrub?: boolean;
	getParam: <T extends number | string>(paramId: string, base: T) => T;
	setParam: (paramId: string, value: number | string, base: number | string) => void;
}

/** An opacity as said: two significant digits, `0.2`, `0.031`. */
function roundOpacity(value: number): number {
	return Number(Math.min(OPACITY_MAX, Math.max(OPACITY_MIN, value)).toPrecision(2));
}

/**
 * A mark's constant opacity as a Shift+scroll param (`opacity`), for marks
 * whose overplotting is thinned by it, as dots. Finer (up) is fainter, which
 * shows into dense areas; coarser (down) is more opaque, up to 1, where the
 * scroll is at its bound. Stepped by ratios between OPACITY_MIN and 1.
 */
export function createOpacityParam(opts: OpacityParamOptions): ParamDescriptor {
	let scrollAccum = 0;

	const get = (): number => {
		const base = opts.getBase();
		const raw = opts.getParam('opacity', base);
		return typeof raw === 'number' ? raw : base;
	};

	const set = (value: number | string): void => {
		const v = Number(value);
		if (!Number.isFinite(v)) return;
		opts.setParam('opacity', roundOpacity(v), opts.getBase());
	};

	const bound = (): 'min' | 'max' | null => {
		const cur = get();
		if (cur <= OPACITY_MIN) return 'min';
		if (cur >= OPACITY_MAX) return 'max';
		return null;
	};

	return {
		id: 'opacity',
		label: 'opacity',
		get,
		set,
		range: { min: OPACITY_MIN, max: OPACITY_MAX, step: 0.01, bigStep: 0.1 },
		...(opts.scrub !== false && {
			scrub: {
				step(wheel: number): boolean {
					if (wheel === 0) return false;
					scrollAccum += isCoarserWheel(wheel) ? Math.abs(wheel) : -Math.abs(wheel);
					if (Math.abs(scrollAccum) < STEP_PX) return false;
					const steps = Math.trunc(scrollAccum / STEP_PX);
					scrollAccum -= steps * STEP_PX;
					const cur = get();
					const next = roundOpacity(cur * OPACITY_RATIO ** steps);
					if (next === cur) {
						scrollAccum = 0;
						return false;
					}
					opts.setParam('opacity', next, opts.getBase());
					return true;
				},
				// Coarser is more opaque, toward 1.
				towards: (wheel) => (isCoarserWheel(wheel) ? 'max' : 'min'),
				readout(): string {
					const b = bound();
					return `opacity ${get()}${b === 'max' ? ' · opaque' : b === 'min' ? ' · faintest' : ''}`;
				},
				bound
			}
		}),
		summary: () => `opacity ${get()}`
	};
}

export interface TopNParamOptions {
	/** Authored base `n` from the topN transform. */
	getBase: () => number;
	/** Total distinct categories in the ranked dimension, or null if not yet known. */
	getMax: () => number | null;
	/** Whether topN collapses tail categories into an Other bucket. */
	includeOthers: boolean;
	getParam: <T extends number | string>(paramId: string, base: T) => T;
	setParam: (paramId: string, value: number | string, base: number | string) => void;
}

/**
 * Scrubbable `topN.n` ParamDescriptor backed by ChartConfig's `params` channel.
 * Scroll up (`wheel < 0`) increases detail (more categories); scroll down decreases it.
 */
export function createTopNParam(opts: TopNParamOptions): ParamDescriptor {
	let scrollAccum = 0;

	const effectiveMax = (): number => {
		const total = opts.getMax();
		const base = opts.getBase();
		if (total != null && total >= 1) return Math.max(1, total, base);
		return Math.max(100, base);
	};

	const get = (): number => {
		const base = opts.getBase();
		const raw = opts.getParam('topN.n', base);
		return typeof raw === 'number' ? raw : base;
	};

	const set = (value: number | string): void => {
		const n = Math.max(1, Math.min(effectiveMax(), Math.round(Number(value))));
		if (!Number.isFinite(n)) return;
		opts.setParam('topN.n', n, opts.getBase());
	};

	const bound = (): 'min' | 'max' | null => {
		const cur = get();
		if (cur <= 1) return 'min';
		if (cur >= effectiveMax()) return 'max';
		return null;
	};

	return {
		id: 'topN.n',
		label: 'top N',
		get,
		set,
		get range() {
			return { min: 1, max: effectiveMax(), step: 1, bigStep: 5 };
		},
		scrub: {
			step(wheel: number): boolean {
				if (wheel === 0) return false;
				// Up (wheel < 0) = more detail (+1 category); down (wheel > 0) = fewer (-1).
				scrollAccum += -wheel;
				if (Math.abs(scrollAccum) < STEP_PX) return false;
				const steps = Math.trunc(scrollAccum / STEP_PX);
				scrollAccum -= steps * STEP_PX;
				const cur = get();
				const next = Math.max(1, Math.min(effectiveMax(), cur + steps));
				if (next === cur) {
					scrollAccum = 0;
					return false;
				}
				opts.setParam('topN.n', next, opts.getBase());
				return true;
			},
			// Up (wheel < 0) is more categories, toward the max.
			towards: (wheel) => (wheel < 0 ? 'max' : 'min'),
			readout(): string {
				const cur = get();
				const b = bound();
				const other = opts.includeOthers ? ' + Other' : '';
				if (b === 'max' && opts.getMax() != null) return `top ${cur} · all`;
				if (b === 'min') return `top ${cur}${other} · min`;
				return `top ${cur}${other}`;
			},
			bound
		},
		summary: () => `top ${get()}`
	};
}

export interface RollingAvgParamsOptions {
	node: RollingAvgNode;
	getParam: <T extends number | string>(paramId: string, base: T) => T;
	setParam: (paramId: string, value: number | string, base: number | string) => void;
}

/**
 * Scrubbable `rollingAvg.window` and palette-editable `rollingAvg.mode`
 * ParamDescriptors for a standalone RollingAvgNode channel.
 * Scroll up (`wheel < 0`) reduces window (finer); scroll down increases it (smoother).
 */
export function createRollingAvgParams(opts: RollingAvgParamsOptions): ParamDescriptor[] {
	let scrollAccum = 0;

	const getWindow = (): number => {
		const base = opts.node.windowSize;
		const raw = opts.getParam('rollingAvg.window', base);
		return typeof raw === 'number' ? raw : base;
	};

	const getMode = (): SmoothMode => {
		const base = opts.node.mode;
		const raw = opts.getParam('rollingAvg.mode', base);
		return (
			raw === 'trailing' || raw === 'leading' || raw === 'centered' ? raw : base
		) as SmoothMode;
	};

	const bound = (): 'min' | 'max' | null => {
		const w = getWindow();
		if (w <= 0) return 'min';
		if (w >= ROLLING_MAX) return 'max';
		return null;
	};

	const windowParam: ParamDescriptor = {
		id: 'rollingAvg.window',
		label: 'rolling avg',
		get: getWindow,
		set(value: number | string): void {
			const w = Math.max(0, Math.min(ROLLING_MAX, Math.round(Number(value))));
			if (!Number.isFinite(w)) return;
			opts.setParam('rollingAvg.window', w, opts.node.windowSize);
		},
		range: { min: 0, max: ROLLING_MAX, step: 1, bigStep: 5 },
		scrub: {
			step(wheel: number): boolean {
				if (wheel === 0) return false;
				scrollAccum += wheel;
				if (Math.abs(scrollAccum) < STEP_PX) return false;
				const steps = Math.trunc(scrollAccum / STEP_PX);
				scrollAccum -= steps * STEP_PX;
				const cur = getWindow();
				const next = Math.max(0, Math.min(ROLLING_MAX, cur + steps));
				if (next === cur) {
					scrollAccum = 0;
					return false;
				}
				opts.setParam('rollingAvg.window', next, opts.node.windowSize);
				return true;
			},
			readout(): string {
				const w = getWindow();
				return w > 0 ? `rolling avg ${w}, ${getMode()}` : 'rolling avg off';
			},
			bound
		},
		summary(): string | null {
			const w = getWindow();
			if (w <= 0) return null;
			const m = getMode();
			return `${m === 'trailing' ? '←' : m === 'leading' ? '→' : '±'}${w}`;
		}
	};

	const modeParam: ParamDescriptor = {
		id: 'rollingAvg.mode',
		label: 'mode',
		get: getMode,
		set(value: number | string): void {
			opts.setParam('rollingAvg.mode', String(value), opts.node.mode);
		},
		options: ['centered', 'trailing', 'leading']
	};

	return [windowParam, modeParam];
}

export const KDE_ADJUST_MIN = 0.1;
export const KDE_ADJUST_MAX = 10;
/** Shift+scroll: the factor grows by this every 60 pixels, continuously in between. */
const KDE_ADJUST_RATIO = 1.25;
/** A step moving the factor by less than this (in log, about 10 %) snaps; a larger one morphs. */
const SNAP_LOG_RATIO = 0.1;

/** A factor as said and exported: two significant digits. */
export function roundAdjust(value: number): number {
	return Number(value.toPrecision(2));
}

export interface KdeParamsOptions {
	/** The authored factor (kde({ adjust }), or 1). */
	getBaseAdjust: () => number;
	/** The authored `common`; null for a stat it does not apply to (rate, count). */
	getBaseCommon: (() => boolean) | null;
	/** Before a Shift+scroll step writes: the change it makes lands at once (no morph). */
	onScrub?: () => void;
	getParam: <T extends number | string>(paramId: string, base: T) => T;
	setParam: (paramId: string, value: number | string, base: number | string) => void;
}

/**
 * kde()'s params: `kde.adjust`, the bandwidth factor, scrubbed by Shift+scroll
 * continuously (a factor of 1.25 every 60 pixels, each pixel moving it, not
 * notches) and set in the palette; and, for a density, `kde.common` (one
 * total for the series, or each its own), a palette choice. Coarser (down) is
 * smoother: a larger factor.
 */
export function createKdeParams(opts: KdeParamsOptions): ParamDescriptor[] {
	const getAdjust = (): number => {
		const base = opts.getBaseAdjust();
		const raw = opts.getParam('kde.adjust', base);
		return typeof raw === 'number' && raw > 0 ? raw : base;
	};
	const clamp = (v: number) => Math.min(KDE_ADJUST_MAX, Math.max(KDE_ADJUST_MIN, v));
	const bound = (): 'min' | 'max' | null => {
		const a = getAdjust();
		if (a <= KDE_ADJUST_MIN) return 'min';
		if (a >= KDE_ADJUST_MAX) return 'max';
		return null;
	};
	const adjust: ParamDescriptor = {
		id: 'kde.adjust',
		label: 'bandwidth ×',
		get: getAdjust,
		set(value: number | string): void {
			const v = Number(value);
			if (!Number.isFinite(v) || v <= 0) return;
			opts.setParam('kde.adjust', roundAdjust(clamp(v)), opts.getBaseAdjust());
		},
		range: { min: KDE_ADJUST_MIN, max: KDE_ADJUST_MAX, step: 0.1, bigStep: 1 },
		scrub: {
			step(wheel: number): boolean {
				if (wheel === 0) return false;
				const cur = getAdjust();
				const next = clamp(cur * KDE_ADJUST_RATIO ** (wheel / STEP_PX));
				if (next === cur) return false;
				// A trackpad's small steps follow the wheel at once; a mouse wheel's
				// notch (60 to 120 pixels, a factor of 1.25 or more) is a jump, and
				// morphs as a palette edit does.
				if (Math.abs(Math.log(next / cur)) < SNAP_LOG_RATIO) opts.onScrub?.();
				opts.setParam('kde.adjust', next, opts.getBaseAdjust());
				return true;
			},
			towards: (wheel) => (isCoarserWheel(wheel) ? 'max' : 'min'),
			readout(): string {
				const b = bound();
				return `bandwidth ×${roundAdjust(getAdjust())}${b === 'max' ? ' · smoothest' : b === 'min' ? ' · sharpest' : ''}`;
			},
			bound
		},
		summary: () => `×${roundAdjust(getAdjust())}`
	};
	if (!opts.getBaseCommon) return [adjust];
	const getBaseCommon = opts.getBaseCommon;
	const baseCommon = () => (getBaseCommon() ? KDE_COMMON : KDE_PER_SERIES);
	const common: ParamDescriptor = {
		id: 'kde.common',
		label: 'density total',
		get: () => {
			const raw = opts.getParam('kde.common', baseCommon());
			return raw === KDE_COMMON || raw === KDE_PER_SERIES ? raw : baseCommon();
		},
		set(value: number | string): void {
			if (value !== KDE_COMMON && value !== KDE_PER_SERIES) return;
			opts.setParam('kde.common', value, baseCommon());
		},
		options: [KDE_COMMON, KDE_PER_SERIES]
	};
	return [adjust, common];
}

/**
 * A mark's recipe params in palette order, the first scrubbable one being
 * what Shift+scroll reaches (MarkParamSurface.getScrubParam). A kde() comes
 * before the bins: on a smoothed curve the wheel scrubs its bandwidth, the
 * bins staying in the palette. Shift+scroll over no mark reaches a binned
 * mark's surface (ChartConfig.binnedMarkParams), so its bandwidth too.
 */
export function recipeOrder(params: {
	kde: readonly ParamDescriptor[];
	bin: ParamDescriptor | null;
	topN: ParamDescriptor | null;
	rolling: readonly ParamDescriptor[];
}): ParamDescriptor[] {
	return [
		...params.kde,
		...(params.bin ? [params.bin] : []),
		...(params.topN ? [params.topN] : []),
		...params.rolling
	];
}
