/**
 * Maps mark type strings from JSON specs to Svelte mark components,
 * and resolves mark spec objects into component props.
 */

import type { Component } from 'svelte';
import DotsMark from '$lib/components/marks/DotsMark.svelte';
import BarMarkX from '$lib/components/marks/BarMarkX.svelte';
import BarMarkY from '$lib/components/marks/BarMarkY.svelte';
import LineMark from '$lib/components/marks/LineMark.svelte';
import AreaMarkY from '$lib/components/marks/AreaMarkY.svelte';
import AreaMarkX from '$lib/components/marks/AreaMarkX.svelte';
import RectMark from '$lib/components/marks/RectMark.svelte';
import RectXMark from '$lib/components/marks/RectXMark.svelte';
import RectYMark from '$lib/components/marks/RectYMark.svelte';
import RuleMarkX from '$lib/components/marks/RuleMarkX.svelte';
import RuleMarkY from '$lib/components/marks/RuleMarkY.svelte';
import TextMark from '$lib/components/marks/TextMark.svelte';
import TickMarkX from '$lib/components/marks/TickMarkX.svelte';
import TickMarkY from '$lib/components/marks/TickMarkY.svelte';
import { resolveFieldSpec, resolveTipSpec } from './ExpressionParser';
import { parseTransforms } from './TransformParser';
import type { MarkSpec, FieldSpec, ColorFieldSpec, TipFieldSpec } from './types';
import type { DynamicLayer } from '$lib/config/ChartConfig.svelte';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const MARK_REGISTRY: Record<string, Component<any>> = {
	dot: DotsMark,
	barX: BarMarkX,
	barY: BarMarkY,
	line: LineMark,
	areaY: AreaMarkY,
	areaX: AreaMarkX,
	rect: RectMark,
	rectX: RectXMark,
	rectY: RectYMark,
	ruleX: RuleMarkX,
	ruleY: RuleMarkY,
	tickX: TickMarkX,
	tickY: TickMarkY,
	text: TextMark
};

/** Channel prop names that hold FieldSpec values and need resolution. */
export const FIELD_CHANNELS = new Set([
	'x',
	'x1',
	'x2',
	'y',
	'y1',
	'y2',
	'fill',
	'r',
	'by',
	'spread',
	'text'
]);

/** Marks where `stroke` is a data-driven FieldSpec (not a CSS constant), by spec type. */
export const STROKE_AS_FIELD_MARKS = new Set(['line', 'ruleX', 'ruleY', 'tickX', 'tickY']);

/** Internal mark type → spec mark type. Used by both resolveMarkEntry and exportSpec. */
export const SPEC_MARK_TYPES: Record<string, string> = {
	dot: 'dot',
	line: 'line',
	rect: 'rect',
	bary: 'barY',
	barx: 'barX',
	areay: 'areaY',
	areax: 'areaX',
	recty: 'rectY',
	rectx: 'rectX',
	rulex: 'ruleX',
	ruley: 'ruleY',
	tickx: 'tickX',
	ticky: 'tickY',
	text: 'text'
};

/** What makes an object a FieldSpec, each of its object forms. */
const FIELD_SPEC_KEYS = ['window', 'aggregate', 'bin', 'sql'] as const;

/**
 * A colour channel with explicit `domain`/`range`, which is not a FieldSpec.
 * Not a window with a `range` (a span of time), which has a `field` too.
 */
export function isColorFieldSpec(value: unknown): value is ColorFieldSpec {
	return (
		typeof value === 'object' &&
		value !== null &&
		typeof (value as ColorFieldSpec).field === 'string' &&
		('domain' in value || 'range' in value) &&
		!FIELD_SPEC_KEYS.some((key) => key in value)
	);
}

/**
 * Convert a MarkSpec into { component, props } for svelte:component rendering.
 * Resolves FieldSpecs, transforms, and selection references.
 */
export function resolveMarkEntry(markSpec: MarkSpec): {
	component: Component;
	props: Record<string, unknown>;
} {
	const component = MARK_REGISTRY[markSpec.mark];
	if (!component) {
		throw new Error(
			`Unknown mark type: "${markSpec.mark}". Valid types: ${Object.keys(MARK_REGISTRY).join(', ')}`
		);
	}

	// Shallow copy, then strip the discriminant
	const props: Record<string, unknown> = { ...markSpec };
	delete props.mark;

	// Resolve FieldSpec channels → FieldRef values
	for (const key of FIELD_CHANNELS) {
		if (key in props && props[key] != null) {
			// Numbers are constants (e.g. r=3), not field references — skip resolution
			if (typeof props[key] === 'number') continue;
			// Explicit colours pass through as the colour prop's object form
			if (isColorFieldSpec(props[key])) continue;
			props[key] = resolveFieldSpec(props[key] as FieldSpec);
		}
	}

	// stroke is data-driven (FieldSpec) on lines, rules and ticks, but a CSS constant on areas
	if (
		STROKE_AS_FIELD_MARKS.has(markSpec.mark) &&
		props.stroke != null &&
		!isColorFieldSpec(props.stroke)
	) {
		props.stroke = resolveFieldSpec(props.stroke as FieldSpec);
	}

	// `group` is a field, or `true` for the colour's.
	if (props.group != null && typeof props.group !== 'boolean') {
		props.group = resolveFieldSpec(props.group as FieldSpec);
	}

	// Resolve transforms
	if (props.transforms && Array.isArray(props.transforms)) {
		props.transforms = parseTransforms(props.transforms);
	}

	// A tip's expressions, labelled or not, as nodes (resolveTipSpec): fields stay strings.
	if (props.tip && Array.isArray(props.tip)) {
		props.tip = (props.tip as TipFieldSpec[]).map(resolveTipSpec);
	}

	// selection stays as a string — mark components resolve it from SelectionRegistry context
	return { component, props };
}

export interface ResolvedDynamicLayer {
	readonly id: string;
	readonly component: Component;
	readonly props: Record<string, unknown>;
}

/**
 * Per-chart memoized resolver for `ChartConfig.dynamicLayers`.
 *
 * Each `DynamicLayer` object is immutable once created, so caching by layer
 * identity in a WeakMap preserves resolved expression nodes and transform
 * arrays for unchanged layers whenever another layer is added or removed.
 */
export function createDynamicLayerResolver(): (layer: DynamicLayer) => ResolvedDynamicLayer {
	const cache = new WeakMap<DynamicLayer, ResolvedDynamicLayer>();
	return (layer: DynamicLayer): ResolvedDynamicLayer => {
		let resolved = cache.get(layer);
		if (!resolved) {
			resolved = { id: layer.id, ...resolveMarkEntry(layer.spec) };
			cache.set(layer, resolved);
		}
		return resolved;
	};
}
