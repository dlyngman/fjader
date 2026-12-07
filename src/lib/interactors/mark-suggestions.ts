/**
 * Suggestions to show a mark another way: a 2D heatmap as the scatter of its
 * rows, a scatter as a 2D heatmap, and back to the mark a switch replaced.
 *
 * Pure: a suggestion is weighed from the mark's spec (exportSpec's form of
 * its entry) and its facts (MarkSuggestionFacts), and is plain data. Applied
 * through ChartConfig's own replaceMark and restoreReplacedMark, so a switch
 * crossfades, takes its own undo checkpoint, and reverts if it fails.
 *
 * Two places ask: Shift+scroll pushing a param past its bound (boundSuggestion,
 * said in the readout): binned rects past their finest bins to dots, and dots
 * past opaque back to binned rects; and the command palette at rest
 * (markSuggestions).
 */

import type { ChartConfig } from '$lib/config/ChartConfig.svelte';
import type { MarkSuggestionFacts } from '$lib/lod/param-types';
import type { BinFieldSpec, DotMarkSpec, MarkSpec, RectMarkSpec } from '$lib/spec/types';
import { entryToMarkSpec } from '$lib/spec/export';

/** The scatter's dots: small and faint, so overlap still reads as density. */
const SCATTER_R = 2;
const SCATTER_OPACITY = 0.2;

export type SuggestionAction =
	| { readonly kind: 'replace'; readonly spec: MarkSpec }
	| { readonly kind: 'restore' };

export interface MarkSuggestion {
	/** Stable id, for the palette's rows. */
	readonly id: string;
	/** After the readout's own text: `⏎ dots`. */
	readonly hint: string;
	/** The palette row, and the undo entry's description. */
	readonly label: string;
	readonly action: SuggestionAction;
}

export interface SuggestionContext {
	/** The mark as a spec (spec/export's markSpecOf); null: it has none. */
	readonly spec: MarkSpec | null;
	/** Its facts, when its surface has them. */
	readonly facts: MarkSuggestionFacts | null;
	/** The chart's x and y scale types. */
	readonly scaleTypes: { readonly x: string; readonly y: string } | null;
	/**
	 * The mark this one replaced, still hidden (ChartConfig.replacedMarkType):
	 * switching to its kind brings it back rather than adding another.
	 */
	readonly replacedMarkType: string | null;
}

function isBin(value: unknown): value is BinFieldSpec {
	return (
		typeof value === 'object' && value !== null && typeof (value as BinFieldSpec).bin === 'string'
	);
}

/**
 * A fill as an aggregate: `count()` / `avg(v)` as a component's fill exports,
 * or `{ aggregate, field }` from a spec. Null for anything else.
 */
function aggregateOf(value: unknown): { fn: string; field: string | null } | null {
	if (typeof value === 'string') {
		// The field as written: a quoted or hyphenated name too (`avg(dep-delay)`).
		const m = /^\s*(\w+)\(([^)]*)\)\s*$/.exec(value);
		return m ? { fn: m[1].toLowerCase(), field: m[2].trim() || null } : null;
	}
	if (typeof value !== 'object' || value === null) return null;
	const { aggregate, field } = value as { aggregate?: unknown; field?: unknown };
	if (typeof aggregate !== 'string') return null;
	return { fn: aggregate, field: typeof field === 'string' ? field : null };
}

/** Rows, said short: `850`, `4.8k`, `48k`, `1.2M`. */
export function formatRows(n: number): string {
	const short = (v: number, unit: string) =>
		`${v < 10 ? Math.round(v * 10) / 10 : Math.round(v)}${unit}`;
	if (n < 1000) return String(Math.round(n));
	// Not `1000k`: what rounds up to a thousand thousands is a million.
	if (Math.round(n / 1e3) < 1000) return short(n / 1e3, 'k');
	return short(n / 1e6, 'M');
}

const BAND_SCALES = new Set(['band', 'point', 'ordinal']);

/** What a mark carries over to the mark it is switched to: its data, selection and tooltip. */
function carried(spec: MarkSpec) {
	return {
		table: spec.table,
		...(spec.selection != null && { selection: spec.selection }),
		...(spec.selectionResponse != null && { selectionResponse: spec.selectionResponse }),
		...(spec.tooltip != null && { tooltip: spec.tooltip })
	};
}

/**
 * Binned rects in x and y: the dots of their rows, or null. A count fill
 * leaves the dots plain; an aggregate of a field (`avg(v)`) colours them by
 * that field, in the rects' scheme.
 */
function scatterOf(spec: MarkSpec): DotMarkSpec | null {
	if (spec.mark !== 'rect') return null;
	const { x, y, fill, scheme } = spec as RectMarkSpec;
	if (!isBin(x) || !isBin(y)) return null;
	const agg = aggregateOf(fill);
	if (!agg) return null;
	const field = agg.fn === 'count' ? null : agg.field;
	if (agg.fn !== 'count' && !field) return null;
	return {
		mark: 'dot',
		...carried(spec),
		x: x.bin,
		y: y.bin,
		...(field && { fill: field, ...(scheme != null && { scheme }) }),
		r: SCATTER_R,
		opacity: SCATTER_OPACITY
	};
}

/** A scatter of two continuous columns: its 2D heatmap of counts, or null. */
function heatmapOf(
	spec: MarkSpec,
	scaleTypes: SuggestionContext['scaleTypes']
): RectMarkSpec | null {
	if (spec.mark !== 'dot') return null;
	const { x, y } = spec;
	if (typeof x !== 'string' || typeof y !== 'string') return null;
	if (!scaleTypes || BAND_SCALES.has(scaleTypes.x) || BAND_SCALES.has(scaleTypes.y)) return null;
	return {
		mark: 'rect',
		...carried(spec),
		x: { bin: x },
		y: { bin: y },
		fill: { aggregate: 'count' }
	};
}

/**
 * Whether dots can draw the table at all: its rows counted (a table, not a
 * view or a file scan) and within what the device holds as resident columns.
 * Past that, dots would read every row into a query result. Whether they are
 * worth it is left to the reader, told the rows (`rowsSaid`).
 */
function dotsCanDraw(facts: MarkSuggestionFacts | null): facts is MarkSuggestionFacts & {
	tableRows: number;
	maxResidentRows: number;
} {
	if (!facts || facts.tableRows === null || facts.maxResidentRows === null) return false;
	return facts.tableRows <= facts.maxResidentRows;
}

/**
 * The rows dots would draw, said: in view for a count fill (the bins' counts,
 * under any filter), else the table's (`in all`).
 */
function rowsSaid(spec: MarkSpec, facts: MarkSuggestionFacts & { tableRows: number }): string {
	const inView =
		aggregateOf((spec as RectMarkSpec).fill)?.fn === 'count' ? facts.binnedFillInView : null;
	return inView !== null
		? `${formatRows(inView)} rows`
		: `${formatRows(facts.tableRows)} rows in all`;
}

function toScatter(ctx: SuggestionContext): MarkSuggestion | null {
	const scatter = ctx.spec ? scatterOf(ctx.spec) : null;
	if (!scatter || !dotsCanDraw(ctx.facts)) return null;
	const rows = rowsSaid(ctx.spec!, ctx.facts);
	const restore = ctx.replacedMarkType === 'dot';
	return {
		id: 'to-dots',
		hint: `dots, ${rows}`,
		label: `${restore ? 'Restore' : 'Switch to'} dots · ${rows}`,
		action: restore ? { kind: 'restore' } : { kind: 'replace', spec: scatter }
	};
}

function toHeatmap(ctx: SuggestionContext): MarkSuggestion | null {
	const heatmap = ctx.spec ? heatmapOf(ctx.spec, ctx.scaleTypes) : null;
	if (!heatmap) return null;
	if (ctx.replacedMarkType === 'rect') {
		return {
			id: 'to-binned',
			hint: 'binned rects',
			label: 'Restore binned rects',
			action: { kind: 'restore' }
		};
	}
	return {
		id: 'to-binned',
		hint: 'binned rects',
		label: 'Switch to binned rects',
		action: { kind: 'replace', spec: heatmap }
	};
}

/** The suggestion for Shift+scroll pushing `paramId` past its `bound`, or null. */
export function boundSuggestion(
	ctx: SuggestionContext,
	paramId: string | null,
	bound: 'min' | 'max' | null
): MarkSuggestion | null {
	// Bins past their finest: the dots of their rows.
	if (paramId === 'bin.multiplier' && bound === 'max') return toScatter(ctx);
	// Dots past opaque, their coarsest: binned rects, the way back.
	if (paramId === 'opacity' && bound === 'max') return toHeatmap(ctx);
	return null;
}

/** The suggestions for the command palette, at rest. */
export function markSuggestions(ctx: SuggestionContext): MarkSuggestion[] {
	const out: MarkSuggestion[] = [];
	const scatter = toScatter(ctx);
	if (scatter) out.push(scatter);
	const heatmap = toHeatmap(ctx);
	if (heatmap) out.push(heatmap);
	return out;
}

/** `markId`'s suggestion context, as `config` has it, on a chart with `scaleTypes`. */
export function suggestionContext(
	config: ChartConfig,
	markId: string,
	scaleTypes: SuggestionContext['scaleTypes']
): SuggestionContext {
	const entry = config.entries.get(markId);
	return {
		spec: entry ? entryToMarkSpec(entry, config) : null,
		facts: config.getMarkParams(markId)?.suggestionFacts?.() ?? null,
		scaleTypes: scaleTypes ?? null,
		replacedMarkType: config.replacedMarkType(markId)
	};
}

/** Apply `suggestion` to `markId`, as one undo step that is taken back if the switch fails. */
export function applySuggestion(
	config: ChartConfig,
	markId: string,
	suggestion: MarkSuggestion
): void {
	const { action, label } = suggestion;
	if (action.kind === 'restore') {
		config.restoreReplacedMark(markId, { checkpoint: label });
	} else {
		config.replaceMark(markId, action.spec, { checkpoint: label });
	}
}
