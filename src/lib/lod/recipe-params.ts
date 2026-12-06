import type { ParamDescriptor } from './param-types';
import type { RollingAvgNode, SmoothMode } from '$lib/sql/rolling-avg';
import type { LODConfig } from '$lib/types';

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
