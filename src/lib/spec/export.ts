/**
 * Export the current chart state as a JSON spec.
 *
 * Reads ChartConfig entries and chart-level props, converts runtime values
 * back to spec format using the same types as the spec renderer.
 */

import type { ChartConfig, MarkEntry } from '$lib/config/ChartConfig.svelte';
import { clampBinMultiplier } from '$lib/lod/bin-multiplier';
import { lodParamBases } from '$lib/lod/recipe-params';
import { isRollingAvgExpression, type SmoothMode } from '$lib/sql/rolling-avg';
import { areaOptsOut } from '$lib/transforms/implicit-stack';
import type { Transform } from '$lib/types';
import { fieldRefToSpec, rollingAvgToSpec, tipToSpec } from './ExpressionParser';
import {
	SPEC_MARK_TYPES,
	FIELD_CHANNELS,
	STROKE_AS_FIELD_MARKS,
	isColorFieldSpec
} from './MarkRegistry';
import type { PlotSpec, MarkSpec, TransformSpec } from './types';
import {
	combinesSeries,
	isKdeTransform,
	KDE_COMMON,
	KDE_PER_SERIES,
	kdeCommon
} from '$lib/transforms/kde';
import { roundAdjust } from '$lib/lod/recipe-params';

/** Props handled specially (not passthrough) or internal-only (skip entirely). */
const SKIP_PROPS = new Set([
	// Internal — not part of the spec
	'id',
	'markType',
	'params',
	'derived',
	'hidden',
	// Handled explicitly
	'table',
	'mark',
	'transforms',
	'selection',
	'stroke',
	'tip',
	'tooltip',
	'sort',
	'group',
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
	// The marks with no entry (a rule at 0), each where it stands among the rest.
	let from = 0;
	const addStatics = (before: string | null) => {
		const { specs, upTo } = config.staticMarksBefore(before, from);
		marks.push(...specs);
		from = upTo;
	};
	for (const entry of config.entries.values()) {
		addStatics(entry.id);
		if (entry.derived || entry.hidden || config.isDynamicLayerExiting(entry.id)) continue;
		const markSpec = entryToMarkSpec(entry, config);
		if (markSpec) marks.push(markSpec);
	}
	addStatics(null);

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

/** A mark entry as a spec: what export writes for it, overrides folded in; null for a mark with no spec type. */
export function entryToMarkSpec(entry: MarkEntry, config: ChartConfig): MarkSpec | null {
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

	// stroke: data-driven on lines, rules and ticks, CSS constant on areas
	if (entry.stroke != null) {
		const stroke: unknown = entry.stroke;
		if (STROKE_AS_FIELD_MARKS.has(specMarkType) && isColorFieldSpec(stroke)) {
			spec.stroke = { ...stroke };
		} else if (STROKE_AS_FIELD_MARKS.has(specMarkType)) {
			const converted = fieldRefToSpec(entry.stroke);
			if (converted != null) spec.stroke = converted;
		} else if (typeof entry.stroke === 'string') {
			spec.stroke = entry.stroke;
		}
	}

	// group: a field, or true for the colour's; false is the default.
	const { group } = entry;
	if (group === true) spec.group = true;
	else if (group) {
		const converted = fieldRefToSpec(group);
		if (converted != null) spec.group = converted;
	}

	// All remaining enumerable props — passthrough if JSON-serializable
	for (const prop of Object.keys(entry)) {
		if (SKIP_PROPS.has(prop)) continue;
		if (prop in spec) continue; // already set above
		const val = (entry as Record<string, unknown>)[prop];
		if (val == null || typeof val === 'function') continue;
		// A violin's default, written out.
		if (prop === 'side' && val === 'both') continue;
		spec[prop] = val;
	}

	// A scrubbed constant opacity (createOpacityParam): the override is the opacity.
	if (typeof entry.opacity === 'number') {
		spec.opacity = config.getParam(entry.id, 'opacity', entry.opacity);
	}

	// LOD: fold active param overrides back into spec.lod and strip runtime-only callbacks
	const bases = lodParamBases(entry.lod, entry.dotRadius);
	const effSmoothWindow = config.getParam(entry.id, 'smooth.window', bases.smoothWindow);
	const effSmoothMode = config.getParam(entry.id, 'smooth.mode', bases.smoothMode);
	const effDotsThreshold = config.getParam(entry.id, 'dots.threshold', bases.dotsThreshold);
	const effDotsR = config.getParam(entry.id, 'dots.r', bases.dotsR);
	const hasLodOverride =
		effSmoothWindow !== bases.smoothWindow ||
		effSmoothMode !== bases.smoothMode ||
		effDotsThreshold !== bases.dotsThreshold ||
		effDotsR !== bases.dotsR;

	if (hasLodOverride || (spec.lod && typeof spec.lod === 'object')) {
		const baseSpec =
			spec.lod && typeof spec.lod === 'object' ? { ...(spec.lod as Record<string, unknown>) } : {};
		delete baseSpec.onLODChange;
		if (effSmoothWindow !== bases.smoothWindow || effSmoothMode !== bases.smoothMode) {
			const smooth =
				typeof baseSpec.smooth === 'object' && baseSpec.smooth
					? { ...(baseSpec.smooth as Record<string, unknown>) }
					: {};
			if (effSmoothWindow !== bases.smoothWindow) smooth.window = effSmoothWindow;
			if (effSmoothMode !== bases.smoothMode) smooth.mode = effSmoothMode;
			baseSpec.smooth = smooth;
		}
		if (effDotsThreshold !== bases.dotsThreshold || effDotsR !== bases.dotsR) {
			const dots =
				typeof baseSpec.dots === 'object' && baseSpec.dots
					? { ...(baseSpec.dots as Record<string, unknown>) }
					: {};
			if (effDotsThreshold !== bases.dotsThreshold) dots.threshold = effDotsThreshold;
			if (effDotsR !== bases.dotsR) dots.r = effDotsR;
			baseSpec.dots = dots;
		}
		spec.lod = Object.keys(baseSpec).length > 0 ? baseSpec : true;
	}

	// Transforms — use stored spec (with topN overrides folded in), skip implicit stacks
	if (entry.transforms && Array.isArray(entry.transforms)) {
		const transformSpecs = serializeTransforms(
			entry.transforms,
			config,
			entry.id,
			stacksByProp(entry) || combinesSeries(entry.transforms)
		);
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
		// An expression or a labelled entry as a spec, not as its String().
		spec.tip = entry.tip.map(tipToSpec).filter((t) => t != null);
	}

	// Sort
	if (entry.sort) spec.sort = entry.sort;

	// Domain
	if (entry.domain) spec.domain = entry.domain;

	// Tooltip
	if (entry.tooltip === false) spec.tooltip = false;

	return spec as unknown as MarkSpec;
}

/** Whether the mark's `stack` prop stacks its series: `true`, on a mark that can (as area-mark decides). */
function stacksByProp(entry: MarkEntry): boolean {
	if (entry.stack !== true) return false;
	const { fill, by } = entry;
	if (entry.markType === 'areay') return !areaOptsOut({ lo: entry.y1, hi: entry.y2, fill, by });
	if (entry.markType === 'areax') return !areaOptsOut({ lo: entry.x1, hi: entry.x2, fill, by });
	return true;
}

function serializeTransforms(
	transforms: Transform[],
	config: ChartConfig,
	markId: string,
	/** The mark's series are stacked or normalized: what a kde()'s total defaults by. */
	seriesCombined: boolean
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
			// A scrubbed bandwidth factor, and a density's total chosen in the palette.
			if (isKdeTransform(t)) {
				const adjust = config.getParam(markId, 'kde.adjust', t.kde.adjust());
				if (adjust !== 1) out.adjust = roundAdjust(adjust);
				else delete out.adjust;
				if (t.kde.stat === 'density') {
					const base = kdeCommon(t, seriesCombined) ? KDE_COMMON : KDE_PER_SERIES;
					const common = config.getParam(markId, 'kde.common', base);
					if (common !== base || out.common !== undefined) out.common = common === KDE_COMMON;
				}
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
