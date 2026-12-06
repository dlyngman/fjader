/**
 * Export the current chart state as a JSON spec.
 *
 * Reads ChartConfig entries and chart-level props, converts runtime values
 * back to spec format using the same types as the spec renderer.
 */

import type { ChartConfig, MarkEntry } from '$lib/config/ChartConfig.svelte';
import { clampBinMultiplier } from '$lib/lod/bin-multiplier';
import { isRollingAvgExpression, type SmoothMode } from '$lib/sql/rolling-avg';
import type { Transform } from '$lib/types';
import { fieldRefToSpec, rollingAvgToSpec } from './ExpressionParser';
import {
	SPEC_MARK_TYPES,
	FIELD_CHANNELS,
	STROKE_AS_FIELD_MARKS,
	isColorFieldSpec
} from './MarkRegistry';
import type { PlotSpec, MarkSpec, TransformSpec } from './types';

/** Props handled specially (not passthrough) or internal-only (skip entirely). */
const SKIP_PROPS = new Set([
	// Internal — not part of the spec
	'id',
	'markType',
	'params',
	// Handled explicitly
	'table',
	'mark',
	'transforms',
	'selection',
	'stroke',
	'tip',
	'tooltip',
	'sort',
	// Field channels — converted via fieldRefToSpec
	...FIELD_CHANNELS
]);

// Default margin values (same as ChartContainer.svelte)
const DEFAULT_MARGIN = { top: 30, right: 50, bottom: 35, left: 75 };

/**
 * Export the full chart as a PlotSpec.
 * Reads all mark entries and chart-level props from ChartConfig.
 */
export function exportSpec(config: ChartConfig): PlotSpec {
	const marks: MarkSpec[] = [];
	for (const entry of config.entries.values()) {
		const markSpec = entryToMarkSpec(entry, config);
		if (markSpec) marks.push(markSpec);
	}

	const spec: PlotSpec = { marks };

	// Chart-level margins
	const cp = config.chartProps;
	if (cp) {
		const margin: Record<string, number> = {};
		if (cp.marginTop !== DEFAULT_MARGIN.top) margin.top = cp.marginTop;
		if (cp.marginRight !== DEFAULT_MARGIN.right) margin.right = cp.marginRight;
		if (cp.marginBottom !== DEFAULT_MARGIN.bottom) margin.bottom = cp.marginBottom;
		if (cp.marginLeft !== DEFAULT_MARGIN.left) margin.left = cp.marginLeft;
		if (Object.keys(margin).length > 0) spec.margin = margin;
		if (typeof cp.binStepMultiplier === 'number') {
			const mult = clampBinMultiplier(cp.binStepMultiplier);
			if (Math.abs(mult - 1.0) > 0.001) spec.binStepMultiplier = mult;
		}
	}

	return spec;
}

function entryToMarkSpec(entry: MarkEntry, config: ChartConfig): MarkSpec | null {
	const specMarkType = SPEC_MARK_TYPES[entry.markType];
	if (!specMarkType) return null;

	const spec: Record<string, unknown> = {
		mark: specMarkType,
		table: entry.table
	};

	// Convert field channels (FieldRef → FieldSpec), folding rollingAvg overrides
	for (const ch of FIELD_CHANNELS) {
		const val = entry[ch as keyof MarkEntry];
		if (val == null) continue;
		// Explicit colours: the colour prop's object form is already spec-shaped
		if (isColorFieldSpec(val)) {
			spec[ch] = { ...val };
			continue;
		}
		if (isRollingAvgExpression(val)) {
			const w = config.getParam(entry.id, 'rollingAvg.window', val.windowSize);
			const m = config.getParam(entry.id, 'rollingAvg.mode', val.mode) as SmoothMode;
			spec[ch] = rollingAvgToSpec(val, w, m);
			continue;
		}
		const converted = fieldRefToSpec(val);
		if (converted != null) spec[ch] = converted;
	}

	// stroke: data-driven on lines, CSS constant on areas
	if (entry.stroke != null) {
		const stroke: unknown = entry.stroke;
		if (STROKE_AS_FIELD_MARKS.has(entry.markType) && isColorFieldSpec(stroke)) {
			spec.stroke = { ...stroke };
		} else if (STROKE_AS_FIELD_MARKS.has(entry.markType)) {
			const converted = fieldRefToSpec(entry.stroke);
			if (converted != null) spec.stroke = converted;
		} else if (typeof entry.stroke === 'string') {
			spec.stroke = entry.stroke;
		}
	}

	// All remaining enumerable props — passthrough if JSON-serializable
	for (const prop of Object.keys(entry)) {
		if (SKIP_PROPS.has(prop)) continue;
		if (prop in spec) continue; // already set above
		const val = (entry as Record<string, unknown>)[prop];
		if (val == null || typeof val === 'function') continue;
		spec[prop] = val;
	}

	// LOD: fold active param overrides back into spec.lod and strip runtime-only callbacks
	const rawLod = entry.lod;
	const lodObj = typeof rawLod === 'object' && rawLod ? rawLod : null;
	const baseSmoothWindow =
		lodObj && typeof lodObj.smooth === 'object' ? (lodObj.smooth.window ?? 0) : 0;
	const baseSmoothMode =
		lodObj && typeof lodObj.smooth === 'object' ? (lodObj.smooth.mode ?? 'centered') : 'centered';
	const baseDotsThreshold =
		lodObj && typeof lodObj.dots === 'object' ? (lodObj.dots.threshold ?? 18) : 18;
	const baseDotsR =
		(lodObj && typeof lodObj.dots === 'object' ? lodObj.dots.r : undefined) ??
		((entry.dotRadius ?? 0) > 0 ? entry.dotRadius! : 2.5);

	const effSmoothWindow = config.getParam(entry.id, 'smooth.window', baseSmoothWindow);
	const effSmoothMode = config.getParam(entry.id, 'smooth.mode', baseSmoothMode);
	const effDotsThreshold = config.getParam(entry.id, 'dots.threshold', baseDotsThreshold);
	const effDotsR = config.getParam(entry.id, 'dots.r', baseDotsR);
	const hasLodOverride =
		effSmoothWindow !== baseSmoothWindow ||
		effSmoothMode !== baseSmoothMode ||
		effDotsThreshold !== baseDotsThreshold ||
		effDotsR !== baseDotsR;

	if (hasLodOverride || (spec.lod && typeof spec.lod === 'object')) {
		const baseSpec =
			spec.lod && typeof spec.lod === 'object' ? { ...(spec.lod as Record<string, unknown>) } : {};
		delete baseSpec.onLODChange;
		if (effSmoothWindow !== baseSmoothWindow || effSmoothMode !== baseSmoothMode) {
			const smooth =
				typeof baseSpec.smooth === 'object' && baseSpec.smooth
					? { ...(baseSpec.smooth as Record<string, unknown>) }
					: {};
			if (effSmoothWindow !== baseSmoothWindow) smooth.window = effSmoothWindow;
			if (effSmoothMode !== baseSmoothMode) smooth.mode = effSmoothMode;
			baseSpec.smooth = smooth;
		}
		if (effDotsThreshold !== baseDotsThreshold || effDotsR !== baseDotsR) {
			const dots =
				typeof baseSpec.dots === 'object' && baseSpec.dots
					? { ...(baseSpec.dots as Record<string, unknown>) }
					: {};
			if (effDotsThreshold !== baseDotsThreshold) dots.threshold = effDotsThreshold;
			if (effDotsR !== baseDotsR) dots.r = effDotsR;
			baseSpec.dots = dots;
		}
		spec.lod = Object.keys(baseSpec).length > 0 ? baseSpec : true;
	}

	// Transforms — use stored spec (with topN overrides folded in), skip implicit stacks
	if (entry.transforms && Array.isArray(entry.transforms)) {
		const transformSpecs = serializeTransforms(entry.transforms, config, entry.id);
		if (transformSpecs.length > 0) spec.transforms = transformSpecs;
	}

	// Selection (string name only — skip runtime Selection objects)
	if (entry.selection && typeof entry.selection === 'string') {
		spec.selection = entry.selection;
	}

	// Tip
	if (entry.tip === false) {
		spec.tip = false;
	} else if (Array.isArray(entry.tip)) {
		spec.tip = entry.tip.map((t) => (typeof t === 'string' ? t : String(t)));
	}

	// Sort
	if (entry.sort) spec.sort = entry.sort;

	// Domain
	if (entry.domain) spec.domain = entry.domain;

	// Tooltip
	if (entry.tooltip === false) spec.tooltip = false;

	return spec as unknown as MarkSpec;
}

function serializeTransforms(
	transforms: Transform[],
	config: ChartConfig,
	markId: string
): TransformSpec[] {
	const result: TransformSpec[] = [];
	for (const t of transforms) {
		// Skip implicit stack transforms (auto-injected by withImplicitStack)
		if (t.type === 'stack' && !t.spec) continue;
		if (t.spec) {
			const out = { ...(t.spec as Record<string, unknown>) };
			if (t.type === 'topN' && typeof out.n === 'number') {
				out.n = config.getParam(markId, 'topN.n', out.n);
			}
			result.push(out as unknown as TransformSpec);
		}
	}
	return result;
}

/**
 * Export spec as a formatted JSON string ready for clipboard.
 * Returns just the PlotSpec — data sources are the caller's responsibility.
 */
export function exportSpecJSON(config: ChartConfig): string {
	return JSON.stringify(exportSpec(config), null, 2);
}
