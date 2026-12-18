/**
 * Other ways to show a mark's rows: as dots, as binned rects, and later as
 * hexbins or 2D density. Each is a representation of one point cloud (a
 * table's x and y, and what is measured of them), at a level: raw rows, or
 * aggregated. Pushing a mark's Shift+scroll param past its finer end offers
 * the representations a level finer; past its coarser end, a level coarser.
 * Each is offered to replace the mark, or (where it reads over another) to
 * be laid over it; and a mark's way back (the mark it replaced, restored; a
 * layer, removed) is offered at its coarser end.
 *
 * Pure: weighed from the mark's spec (exportSpec's form of its entry) and its
 * facts (MarkSuggestionFacts), and plain data. Applied through ChartConfig
 * (replaceMark, restoreReplacedMark, layerMark, removeLayer), so a switch
 * crossfades, takes its own undo checkpoint, and is taken back if it fails.
 *
 * Asked at a bound (boundSuggestions, said in the readout) and by the command
 * palette at rest (markSuggestions).
 */

import type { ChartConfig } from '$lib/config/ChartConfig.svelte';
import type { MarkSuggestionFacts } from '$lib/lod/param-types';
import type { BinFieldSpec, MarkSpec, RectMarkSpec, TransformSpec } from '$lib/spec/types';
import { entryToMarkSpec } from '$lib/spec/export';
import { OPACITY_MIN } from '$lib/lod/recipe-params';

/** Dots: small, so overlap still reads as density. */
const DOT_R = 2;
/** Their opacity when the rows in view are not known. */
const DOT_OPACITY = 0.2;
/**
 * The overlap their starting opacity aims at: opacity × the plot's mean
 * coverage by dots (rows × a dot's area / the plot's). Dense regions are
 * denser than the mean, so this keeps them from saturating.
 */
const START_OVERLAP = 0.5;
/** The most opaque they start: sparse dots still show where they overlap. */
const START_MAX = 0.8;
/** A mark under a layer laid over it: context, the layer on top. */
export const LAYER_UNDER_OPACITY = 0.35;

/** What a suggestion does, with its own label (the palette row, the undo entry). */
export type SuggestionAction = { readonly label: string } & (
	| { readonly kind: 'replace'; readonly spec: MarkSpec }
	| { readonly kind: 'restore' }
	/** Lay `spec` over the mark, dimming it to `dim` (ChartConfig.layerMark). */
	| { readonly kind: 'layer'; readonly spec: MarkSpec; readonly dim: number }
	/** Take away a layer laid over another (ChartConfig.removeLayer). */
	| { readonly kind: 'remove' }
);

/** How a suggestion is taken: in the mark's place, or laid over it. */
export type SuggestionMode = 'replace' | 'layer';

export interface MarkSuggestion {
	/** Stable id, for the palette's rows. */
	readonly id: string;
	/** What each mode does; a suggestion has one or both. */
	readonly actions: { readonly replace?: SuggestionAction; readonly layer?: SuggestionAction };
}

/** A suggestion's modes, in the readout's order. */
export function modesOf(suggestion: MarkSuggestion): SuggestionMode[] {
	const modes: SuggestionMode[] = [];
	if (suggestion.actions.replace) modes.push('replace');
	if (suggestion.actions.layer) modes.push('layer');
	return modes;
}

export interface SuggestionContext {
	/** The mark as a spec (spec/export's entryToMarkSpec); null: it has none. */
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
	/** Whether a layer is laid over this mark already (ChartConfig.layerOver): none twice. */
	readonly layeredOver: boolean;
	/**
	 * The kind of mark this one is laid over (ChartConfig.laidOverMarkType):
	 * its way back is to be taken away, the mark under it still there.
	 */
	readonly laidOverMarkType: string | null;
}

// ---- The point cloud ----

/** What a measure of the rows is: `count()` / `avg(v)`. */
interface Measure {
	readonly fn: string;
	readonly field: string | null;
}

/**
 * The rows a mark shows, whatever it shows them as: a table's x and y, and
 * what of them it measures (null: the rows themselves). What every
 * representation is built from.
 */
export interface PointCloud {
	readonly table: string;
	readonly x: string;
	readonly y: string;
	readonly measure: Measure | null;
	/** A field the rows are coloured by, and its scheme. */
	readonly color: string | null;
	readonly scheme: MarkSpec['scheme'] | null;
	/**
	 * What carries over to any mark shown in its place: with the selection and
	 * the tooltip, what says WHICH rows the mark shows (its row filters, and
	 * what it does with NULLs).
	 */
	readonly carried: {
		readonly selection?: string;
		readonly selectionResponse?: MarkSpec['selectionResponse'];
		readonly tooltip?: MarkSpec['tooltip'];
		readonly nulls?: MarkSpec['nulls'];
		readonly transforms?: TransformSpec[];
	};
	/**
	 * Whether another mark can show the same rows: not when the mark has a
	 * limit, or a transform other than a row filter (a having() filters
	 * groups, which dots have none of; a topN or a limit keeps some rows).
	 * A mark shown in its place would then show other rows and not say so, so
	 * none is offered; the mark it replaced is still restored.
	 */
	readonly sameRows: boolean;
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
function aggregateOf(value: unknown): Measure | null {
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

const BAND_SCALES = new Set(['band', 'point', 'ordinal']);

function carriedOf(spec: MarkSpec): Pick<PointCloud, 'carried' | 'sameRows'> {
	const transforms = spec.transforms ?? [];
	const filters = transforms.filter((t) => t.transform === 'filter');
	return {
		carried: {
			...(spec.selection != null && { selection: spec.selection }),
			...(spec.selectionResponse != null && { selectionResponse: spec.selectionResponse }),
			...(spec.tooltip != null && { tooltip: spec.tooltip }),
			...(spec.nulls != null && { nulls: spec.nulls }),
			...(filters.length > 0 && { transforms: filters })
		},
		sameRows: spec.limit == null && filters.length === transforms.length
	};
}

/** The point cloud a mark shows, or null: it shows something else (bars, lines, a band axis). */
export function describe(
	spec: MarkSpec,
	scaleTypes: SuggestionContext['scaleTypes']
): PointCloud | null {
	for (const rep of REPRESENTATIONS) {
		const cloud = rep.describe(spec, scaleTypes);
		if (cloud) return cloud;
	}
	return null;
}

// ---- Representations ----

/** How a representation is built: at what opacity, and whether coloured (not, laid over colours). */
interface BuildOptions {
	readonly opacity: number;
	readonly coloured: boolean;
}

/** One way to show a point cloud. */
interface Representation {
	readonly id: string;
	/** As the readout says it: `dots`. */
	readonly name: string;
	/** Its mark type (MarkEntry.markType), for restoring the one replaced. */
	readonly markType: string;
	/** Raw rows (the finest level), or aggregated. */
	readonly raw: boolean;
	/** Whether it reads laid over another representation (dots do; rects hide what is under). */
	readonly overlays: boolean;
	/** The cloud `spec` shows, if it is this representation's; else null. */
	readonly describe: (
		spec: MarkSpec,
		scaleTypes: SuggestionContext['scaleTypes']
	) => PointCloud | null;
	/** Its spec for `cloud`, or null: it cannot show it. */
	readonly build: (cloud: PointCloud, opts: BuildOptions) => MarkSpec | null;
}

const DOTS: Representation = {
	id: 'dots',
	name: 'dots',
	markType: 'dot',
	raw: true,
	overlays: true,
	describe: (spec, scaleTypes) => {
		if (spec.mark !== 'dot') return null;
		const { x, y, fill } = spec;
		if (typeof x !== 'string' || typeof y !== 'string') return null;
		if (!scaleTypes || BAND_SCALES.has(scaleTypes.x) || BAND_SCALES.has(scaleTypes.y)) return null;
		return {
			table: spec.table,
			x,
			y,
			measure: null,
			color: typeof fill === 'string' && !fill.startsWith('#') ? fill : null,
			scheme: spec.scheme ?? null,
			...carriedOf(spec)
		};
	},
	build: (cloud, { opacity, coloured }) => {
		// A measure of a field colours the dots by it; a count leaves them plain.
		const field = cloud.measure
			? cloud.measure.fn === 'count'
				? null
				: cloud.measure.field
			: cloud.color;
		return {
			mark: 'dot',
			table: cloud.table,
			...cloud.carried,
			x: cloud.x,
			y: cloud.y,
			...(coloured &&
				field && { fill: field, ...(cloud.scheme != null && { scheme: cloud.scheme }) }),
			r: DOT_R,
			opacity
		};
	}
};

const BINNED_RECTS: Representation = {
	id: 'binned-rects',
	name: 'binned rects',
	markType: 'rect',
	raw: false,
	overlays: false,
	describe: (spec) => {
		if (spec.mark !== 'rect') return null;
		const { x, y, fill, scheme } = spec as RectMarkSpec;
		if (!isBin(x) || !isBin(y)) return null;
		const measure = aggregateOf(fill);
		if (!measure || (measure.fn !== 'count' && !measure.field)) return null;
		return {
			table: spec.table,
			x: x.bin,
			y: y.bin,
			measure,
			color: null,
			scheme: scheme ?? null,
			...carriedOf(spec)
		};
	},
	build: (cloud) => {
		// Raw rows bin to their count: a colour field may be categorical, and
		// its mean would mean nothing.
		const measure: Measure = cloud.measure ?? { fn: 'count', field: null };
		return {
			mark: 'rect',
			table: cloud.table,
			...cloud.carried,
			x: { bin: cloud.x },
			y: { bin: cloud.y },
			fill:
				measure.fn === 'count'
					? { aggregate: 'count' }
					: {
							aggregate: measure.fn as 'sum' | 'avg' | 'min' | 'max' | 'median',
							field: measure.field!
						},
			...(cloud.scheme != null && { scheme: cloud.scheme })
		};
	}
};

/** Every representation, finest first. Hexbins and 2D density join the aggregated ones. */
const REPRESENTATIONS: readonly Representation[] = [DOTS, BINNED_RECTS];

// ---- Facts said ----

/** Rows, said short: `850`, `4.8k`, `48k`, `1.2M`. */
export function formatRows(n: number): string {
	const short = (v: number, unit: string) =>
		`${v < 10 ? Math.round(v * 10) / 10 : Math.round(v)}${unit}`;
	if (n < 1000) return String(Math.round(n));
	// Not `1000k`: what rounds up to a thousand thousands is a million.
	if (Math.round(n / 1e3) < 1000) return short(n / 1e3, 'k');
	return short(n / 1e6, 'M');
}

/**
 * The opacity dots start at: aimed at START_OVERLAP over the plot, from the
 * rows in view (a count's) and the plot's area; DOT_OPACITY when either is
 * not known. Rounded as the opacity param rounds.
 */
export function startOpacity(rows: number | null, plotArea: number | null): number {
	if (rows === null || plotArea === null || !(rows > 0) || !(plotArea > 0)) return DOT_OPACITY;
	const coverage = (rows * Math.PI * DOT_R * DOT_R) / plotArea;
	const opacity = Math.min(START_MAX, Math.max(OPACITY_MIN, START_OVERLAP / coverage));
	return Number(opacity.toPrecision(2));
}

/**
 * Whether raw rows can be drawn from the table at all: its rows counted (a
 * table, not a view or a file scan) and within what the device holds as
 * resident columns. Past that, dots would read every row into a query
 * result. Whether they are worth it is left to the reader, told the rows.
 */
function rawCanDraw(facts: MarkSuggestionFacts | null): facts is MarkSuggestionFacts & {
	tableRows: number;
	maxResidentRows: number;
} {
	if (!facts || facts.tableRows === null || facts.maxResidentRows === null) return false;
	return facts.tableRows <= facts.maxResidentRows;
}

/** The rows in view: the bins' counts, for a count only (a sum of means counts nothing). */
function rowsInView(cloud: PointCloud, facts: MarkSuggestionFacts): number | null {
	return cloud.measure?.fn === 'count' ? facts.binnedFillInView : null;
}

// ---- Suggestions ----

/** `rep` for `ctx`'s cloud, as a suggestion: replacing (or restoring) the mark, and laid over it. */
function suggest(
	rep: Representation,
	cloud: PointCloud,
	ctx: SuggestionContext
): MarkSuggestion | null {
	let rows = '';
	let opacity = DOT_OPACITY;
	if (rep.raw) {
		if (!rawCanDraw(ctx.facts)) return null;
		const inView = rowsInView(cloud, ctx.facts);
		rows =
			inView !== null
				? `${formatRows(inView)} rows`
				: `${formatRows(ctx.facts.tableRows)} rows in all`;
		opacity = startOpacity(inView, ctx.facts.plotArea);
	}
	const detail = rows ? ` · ${rows}` : '';
	const restore = ctx.replacedMarkType === rep.markType;
	// Only a mark of the same rows is built (PointCloud.sameRows).
	if (!restore && !cloud.sameRows) return null;
	const spec = rep.build(cloud, { opacity, coloured: true });
	if (!restore && !spec) return null;
	const replace: SuggestionAction = restore
		? { kind: 'restore', label: `Restore ${rep.name}${detail}` }
		: { kind: 'replace', spec: spec!, label: `Switch to ${rep.name}${detail}` };
	// Laid over: plain, standing out from the dimmed colours under it (and a
	// second colour scale would leave an inferred legend blank).
	const layered = rep.overlays && !restore ? rep.build(cloud, { opacity, coloured: false }) : null;
	return {
		id: rep.id,
		actions: {
			replace,
			...(layered && {
				layer: {
					kind: 'layer',
					spec: layered,
					dim: LAYER_UNDER_OPACITY,
					label: `${capitalise(rep.name)} on top${detail}`
				}
			})
		}
	};
}

function capitalise(s: string): string {
	return s.charAt(0).toUpperCase() + s.slice(1);
}

/** The mark's representation and cloud, or null: it shows no point cloud. */
function shown(ctx: SuggestionContext): { rep: Representation; cloud: PointCloud } | null {
	if (!ctx.spec) return null;
	for (const rep of REPRESENTATIONS) {
		const cloud = rep.describe(ctx.spec, ctx.scaleTypes);
		if (cloud) return { rep, cloud };
	}
	return null;
}

/** The representations a level `finer` (raw rows) or coarser (aggregated) than the mark's, as suggestions. */
function levelSuggestions(ctx: SuggestionContext, finer: boolean): MarkSuggestion[] {
	const at = shown(ctx);
	if (!at || at.rep.raw === finer) return [];
	// Raw rows laid over these already: not a second set.
	if (finer && ctx.layeredOver) return [];
	const out: MarkSuggestion[] = [];
	for (const rep of REPRESENTATIONS) {
		if (rep.raw !== finer) continue;
		const s = suggest(rep, at.cloud, ctx);
		if (s) out.push(s);
	}
	return out;
}

/** A layer's way back: taken away, the mark under it still there. */
const REMOVE = (name: string): MarkSuggestion => ({
	id: 'remove',
	actions: { replace: { kind: 'remove', label: `Remove ${name}` } }
});

/**
 * The suggestions for Shift+scroll pushing past a param's bound, `finer` or
 * coarser: the representations a level that way, ranked. A layer pushed past
 * its coarser end offers to be removed instead.
 */
export function boundSuggestions(ctx: SuggestionContext, finer: boolean): MarkSuggestion[] {
	if (!finer && ctx.laidOverMarkType !== null) {
		const at = shown(ctx);
		return [REMOVE(at?.rep.name ?? 'layer')];
	}
	return levelSuggestions(ctx, finer);
}

/** The suggestions for the command palette, at rest: both ways, or a layer's removal. */
export function markSuggestions(ctx: SuggestionContext): MarkSuggestion[] {
	if (ctx.laidOverMarkType !== null) return boundSuggestions(ctx, false);
	return [...levelSuggestions(ctx, true), ...levelSuggestions(ctx, false)];
}

/** What the readout calls a mark: its representation's name, else its mark type. */
export function representationName(
	spec: MarkSpec | null,
	scaleTypes: SuggestionContext['scaleTypes']
): string | null {
	if (!spec) return null;
	for (const rep of REPRESENTATIONS) {
		if (rep.describe(spec, scaleTypes)) return rep.name;
	}
	return null;
}

/**
 * What the readout calls `markId` in its stack: its representation's name
 * (`dots`), else its mark type.
 */
export function layerName(
	config: ChartConfig,
	markId: string,
	scaleTypes: SuggestionContext['scaleTypes']
): string {
	const entry = config.entries.get(markId);
	if (!entry) return markId;
	return representationName(entryToMarkSpec(entry, config), scaleTypes) ?? entry.markType;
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
		replacedMarkType: config.replacedMarkType(markId),
		layeredOver: config.layerOver(markId) !== null,
		laidOverMarkType: config.laidOverMarkType(markId)
	};
}

/** Apply `action` to `markId`, as one undo step that is taken back if the switch fails. */
export function applySuggestion(
	config: ChartConfig,
	markId: string,
	action: SuggestionAction
): void {
	const { label } = action;
	if (action.kind === 'restore') {
		config.restoreReplacedMark(markId, { checkpoint: label });
	} else if (action.kind === 'layer') {
		config.layerMark(markId, action.spec, { checkpoint: label, dim: action.dim });
	} else if (action.kind === 'remove') {
		config.removeLayer(markId, { checkpoint: label });
	} else {
		config.replaceMark(markId, action.spec, { checkpoint: label });
	}
}
