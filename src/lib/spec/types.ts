/**
 * Fjader Spec Schema — TypeScript interfaces defining the JSON contract
 * between spec producers (Python wrapper, JS API) and the spec renderer.
 */

import type { FitDomainProp } from '$lib/components/marks/utils/fit-domain';
import type {
	AxisDomain,
	ColorDomainValue,
	ColorScheme,
	CurveType,
	EntranceMode,
	ScaleType,
	SortConfig
} from '$lib/types';
import type { QueryEngine } from '$lib/query-engine/QueryEngine';
import type { FjaderTheme } from '$lib/scales/theme';

// =============================================================================
// Top-level spec
// =============================================================================

/** A layout item: either a single plot or a nested layout. */
export type LayoutItem = PlotSpec | { hconcat: LayoutItem[] } | { vconcat: LayoutItem[] };

export interface FjaderSpec {
	data?: Record<string, DataSpec>;
	/** Data colours and font (FjaderTheme): palettes may be { light, dark } pairs. */
	theme?: FjaderTheme;
	plot?: PlotSpec;
	hconcat?: LayoutItem[];
	vconcat?: LayoutItem[];
}

// =============================================================================
// Data definitions
// =============================================================================

export type DataSpec = FileDataSpec | SqlDataSpec | InlineDataSpec;

export interface FileDataSpec {
	url: string;
	type: 'parquet' | 'csv' | 'json';
}

export interface SqlDataSpec {
	sql: string;
	type: 'sql';
}

export interface InlineDataSpec {
	values: Record<string, unknown>[];
	type: 'inline';
}

// =============================================================================
// Plot
// =============================================================================

export interface LegendSpec {
	color: string;
	title?: string | null;
	columns?: number | null;
	swatchSize?: number;
	swatchRadius?: number;
	position?: 'top' | 'right';
	orientation?: 'horizontal' | 'vertical' | null;
	/** Explicit selection name for legend toggle filtering. Auto-derived from first mark if omitted. */
	selection?: string;
}

export interface PlotSpec {
	width?: number;
	height?: number;
	margin?: { top?: number; right?: number; bottom?: number; left?: number };
	/** The x axis title; an empty string draws none. */
	xLabel?: string;
	/** The y axis title; an empty string draws none. */
	yLabel?: string;
	/** Where the y axis title goes: rotated beside the tick labels (default) or above the axis (AxisLeft.titlePlacement). */
	yTitlePlacement?: 'side' | 'top';
	/** How far left of the y axis its side title sits, in px (default 32), or 'auto' to clear the tick labels (AxisLeft.titleOffset). */
	yTitleOffset?: number | 'auto';
	/** Where along the x axis its title sits (AxisBottom.titleAnchor). */
	xTitleAnchor?: 'start' | 'center' | 'end';
	/** Rows of x tick labels: 1 leaves a grouped mark's groups unnamed and a time axis in one row, 2 always draws both (AxisBottom.rows). */
	xRows?: 1 | 2;
	/** On an x time axis in two rows, say the period begun before the plot at its left edge (default true; AxisBottom.stickyPeriod). */
	xStickyPeriod?: boolean;
	/** Columns of y tick labels: 1 leaves the groups unnamed, 2 always names them (AxisLeft.rows). */
	yRows?: 1 | 2;
	/** Draw the border around the plot area (default true). */
	frame?: boolean;
	/** Which charts share the axis: a name (numeric and time axes), or false for this chart's own (ChartContainer.xScale). */
	xScale?: string | false;
	yScale?: string | false;
	fx?: string;
	columns?: number;
	marks: MarkSpec[];
	interactors?: InteractorSpec[];
	useXSelection?: boolean | string;
	useYSelection?: boolean | string;
	xZoomLimit?: number;
	yZoomLimit?: number;
	xPanLimit?: number;
	yPanLimit?: number;
	xDisableZoom?: boolean;
	yDisableZoom?: boolean;
	/** A fixed range for a continuous axis, `[min, max]`, null ends following the data (ChartContainer.xDomain). */
	xDomain?: AxisDomain | null;
	yDomain?: AxisDomain | null;
	legend?: LegendSpec | boolean;
	/** How the marks enter when data first draws; see ChartContainer. Default 'auto'. */
	entrance?: EntranceMode;
	/** Chart-wide bin step multiplier for binned marks (default 1.0). */
	binStepMultiplier?: number;
}

// =============================================================================
// Interactor specs — discriminated union on `interactor`
// =============================================================================

export type InteractorSpec =
	| IntervalXSpec
	| IntervalYSpec
	| Interval2DSpec
	| ToggleSpec
	| DerivedIntervalSpec;

export interface IntervalXSpec {
	interactor: 'intervalX';
	selection?: string;
	field?: string;
}

export interface IntervalYSpec {
	interactor: 'intervalY';
	selection?: string;
	field?: string;
}

export interface Interval2DSpec {
	interactor: 'interval2D';
	selection?: string;
	xField?: string;
	yField?: string;
}

export interface ToggleSpec {
	interactor: 'toggle';
	selection?: string;
	field: string;
}

export interface DerivedIntervalSpec {
	interactor: 'derivedInterval';
	source: string;
	selection?: string;
	offset: string;
	axis?: 'x' | 'y';
	relayClauses?: boolean;
}

// =============================================================================
// Field specs — column names, aggregates, or bin expressions
// =============================================================================

/** A column name, aggregate shorthand ("count()"), or structured object. */
export type FieldSpec =
	| string
	| AggregateFieldSpec
	| BinFieldSpec
	| WindowFieldSpec
	| RawSqlFieldSpec;

/**
 * A colour channel with explicit ordinal colours, as on the Svelte colour prop:
 * `{ "field": "won", "domain": [0, 1], "range": ["#d62728", "#2ca02c"] }`.
 */
export interface ColorFieldSpec {
	field: string;
	domain?: ColorDomainValue[];
	range?: string[];
}

/** What a colour channel (fill, a line's stroke) accepts. */
export type ColorChannelSpec = FieldSpec | ColorFieldSpec;

export interface AggregateFieldSpec {
	aggregate: 'count' | 'sum' | 'avg' | 'min' | 'max' | 'median' | 'quantile';
	field?: string;
	/** Which quantile, 0 to 1 (0.5 the median): for `quantile`, which needs it, and no other. */
	p?: number;
}

/** Labeled tip field: an expression or a column name, with a custom display label. */
export interface LabeledTipFieldSpec {
	value: AggregateFieldSpec | RawSqlFieldSpec | string;
	label: string;
}

/** A tip entry: a field (or `'*'`, every field), an expression, or either with a label. */
export type TipFieldSpec = string | AggregateFieldSpec | RawSqlFieldSpec | LabeledTipFieldSpec;

export interface BinFieldSpec {
	bin: string;
	/** About how many bins (the default: the mark's own). */
	steps?: number;
	/** A fixed bin width; with `interval`, a count of that unit. */
	step?: number;
	/** A time bin's unit: `'day'`, `'hour'`, … */
	interval?: string;
}

export interface RawSqlFieldSpec {
	/** Raw SQL expression, e.g. 'EXTRACT(HOUR FROM "ts")'. */
	sql: string;
}

export interface WindowFieldSpec {
	/** Aggregate function to apply over the window. */
	window: 'count' | 'sum' | 'avg' | 'min' | 'max' | 'median';
	/** Column to aggregate (omit for 'count'). */
	field?: string;
	/** Column to order rows by within the window. */
	orderBy?: string;
	/** Column to partition (group) the window by. */
	partitionBy?: string;
	/**
	 * Row frame as [start, end]. Negative = preceding, 0 = current row, positive = following.
	 * E.g. [-10, 0] = trailing 10 rows, [-5, 5] = centered ±5.
	 */
	frame?: [number, number];
	/**
	 * Range frame over `orderBy`, a date or timestamp column, as [start, end],
	 * signed like `frame`: a duration with a minus is that far back, without one
	 * (or with a plus) that far ahead; 0 is the current row, null unbounded.
	 * A duration is a whole number of second, minute, hour, day, week, month or
	 * year (plural allowed). Months and years are calendar lengths.
	 * E.g. ["-7 days", 0] = the trailing week, ["-3 days", "3 days"] = centred,
	 * ["-14 days", "-7 days"] = the week before last, [null, 0] = cumulative.
	 * Not with `frame`; needs `orderBy`.
	 */
	range?: [RangeBound, RangeBound];
}

/** A bound of a window's `range`: a signed duration ("-7 days"), 0 (the current row) or null (unbounded). */
export type RangeBound = string | 0 | null;

// =============================================================================
// Mark specs — discriminated union on `mark`
// =============================================================================

export type MarkSpec =
	| DotMarkSpec
	| BarXMarkSpec
	| BarYMarkSpec
	| LineMarkSpec
	| AreaYMarkSpec
	| AreaXMarkSpec
	| RectMarkSpec
	| RectXMarkSpec
	| RectYMarkSpec
	| RuleXMarkSpec
	| RuleYMarkSpec
	| TickXMarkSpec
	| TickYMarkSpec
	| TextMarkSpec;

interface BaseMarkSpec {
	table: string;
	selection?: string; // selection group name (auto-created in SelectionRegistry)
	/** How the mark responds to selections in its group; see BaseMarkProps. Default 'auto'. */
	selectionResponse?: 'auto' | 'filter' | 'ignore';
	/** What the mark does with NULL in its categorical channels; see BaseMarkProps. Default 'keep'. */
	nulls?: 'keep' | 'drop';
	/** Whether the chart's entrance waits for this mark's first data; see BaseMarkProps. Default true. */
	holdsEntrance?: boolean;
	scheme?: ColorScheme;
	limit?: number;
	transforms?: TransformSpec[];
	sort?: SortConfig | null;
	domain?: { x?: string[]; y?: string[] } | null;
	/** Hover tooltips, or options; see BaseMarkProps.tooltip. */
	tooltip?: boolean | { sortTable?: boolean };
	tooltipProximity?: 'x' | 'y' | 'xy';
	tip?: TipFieldSpec[] | false;
	fitDomain?: FitDomainProp;
}

interface ContinuousScaleTypeSpec {
	preferredXScaleType?: ScaleType | null;
	preferredYScaleType?: ScaleType | null;
}

export interface DotMarkSpec extends BaseMarkSpec, ContinuousScaleTypeSpec {
	mark: 'dot';
	x: FieldSpec;
	y: FieldSpec;
	fill?: ColorChannelSpec | null;
	opacity?: number;
	r?: number | FieldSpec;
	radiusRange?: [number, number];
	/**
	 * One dot an entity (a country), travelling as the filter changes: its
	 * rows are one an entity under the filter (one period), or aggregated by
	 * it. Otherwise the rows are drawn, and the chart says why.
	 */
	by?: string;
	/** Spread the dots over their band: 0.6 of it, or the part given (DotsMark.jitter). */
	jitter?: boolean | number;
	/** Each in its group's part of the band, by the fill's field (`true`) or another. */
	group?: boolean | FieldSpec;
}

export interface BarXMarkSpec extends BaseMarkSpec {
	mark: 'barX';
	x: FieldSpec;
	x1?: FieldSpec;
	x2?: FieldSpec;
	y: FieldSpec;
	fill?: ColorChannelSpec | null;
	/** Side by side in the band, by the fill's field (`true`) or another; see BarMarkY. */
	group?: boolean | FieldSpec;
	/** Whether rows at one place stack (default); `false` draws each from zero. */
	stack?: boolean;
	opacity?: number;
	padding?: number;
	paddingInner?: number;
	paddingOuter?: number;
	inset?: number;
	dx?: number;
	dy?: number;
	/**
	 * `false`: follow the band axis the other marks on it decide, adding no
	 * categories to it; see BaseMarkProps. Default `true`.
	 */
	contributeDomain?: boolean;
}

export interface BarYMarkSpec extends BaseMarkSpec {
	mark: 'barY';
	x: FieldSpec;
	y: FieldSpec;
	y1?: FieldSpec;
	y2?: FieldSpec;
	fill?: ColorChannelSpec | null;
	/** Side by side in the band, by the fill's field (`true`) or another; see BarMarkY. */
	group?: boolean | FieldSpec;
	/** Whether rows at one place stack (default); `false` draws each from zero. */
	stack?: boolean;
	opacity?: number;
	padding?: number;
	paddingInner?: number;
	paddingOuter?: number;
	inset?: number;
	dx?: number;
	dy?: number;
	/**
	 * `false`: follow the band axis the other marks on it decide, adding no
	 * categories to it; see BaseMarkProps. Default `true`.
	 */
	contributeDomain?: boolean;
}

export interface LineMarkSpec extends BaseMarkSpec, ContinuousScaleTypeSpec {
	mark: 'line';
	x: FieldSpec;
	y: FieldSpec;
	stroke?: ColorChannelSpec | null;
	by?: FieldSpec | null;
	strokeWidth?: number;
	dotRadius?: number;
	opacity?: number;
	curve?: CurveType;
	lod?:
		| boolean
		| {
				dots?: { r?: number; threshold?: number } | false;
				smooth?: { window?: number; mode?: 'centered' | 'trailing' | 'leading' } | false;
				decimate?: boolean | 'auto';
		  };
}

export interface AreaYMarkSpec extends BaseMarkSpec, ContinuousScaleTypeSpec {
	mark: 'areaY';
	x: FieldSpec;
	y: FieldSpec;
	y1?: FieldSpec;
	y2?: FieldSpec;
	fill?: ColorChannelSpec | null;
	/** Whether series stack (default, except after a `kde()`); see AreaMarkY. */
	stack?: boolean;
	/**
	 * With a category on `y` and a bin on `x`: a violin, and how wide it is at
	 * each bin (default a count); see AreaMarkY.
	 */
	spread?: FieldSpec;
	/**
	 * Drawn both ways from the middle of its band: a violin's default; not with
	 * `side`. `'split'`: two groups back to back, by `group`'s field, else the fill's.
	 */
	mirror?: boolean | 'split';
	/** A violin's curves side by side in the band, by the fill's field (`true`) or another. */
	group?: boolean | FieldSpec;
	/** One half of a violin: on this side of the middle of its band. */
	side?: 'top' | 'bottom';
	by?: FieldSpec | null;
	fillOpacity?: number;
	stroke?: string | null; // CSS constant
	strokeWidth?: number;
	dotRadius?: number;
	autoDots?: boolean;
	curve?: CurveType;
}

export interface AreaXMarkSpec extends BaseMarkSpec, ContinuousScaleTypeSpec {
	mark: 'areaX';
	y: FieldSpec;
	x: FieldSpec;
	x1?: FieldSpec;
	x2?: FieldSpec;
	fill?: ColorChannelSpec | null;
	/** Whether series stack (default, except after a `kde()`); see AreaMarkY. */
	stack?: boolean;
	/**
	 * With a category on `x` and a bin on `y`: a violin, and how wide it is at
	 * each bin (default a count); see AreaMarkX.
	 */
	spread?: FieldSpec;
	/**
	 * Drawn both ways from the middle of its band: a violin's default; not with
	 * `side`. `'split'`: two groups back to back, by `group`'s field, else the fill's.
	 */
	mirror?: boolean | 'split';
	/** A violin's curves side by side in the band, by the fill's field (`true`) or another. */
	group?: boolean | FieldSpec;
	/** One half of a violin: on this side of the middle of its band. */
	side?: 'left' | 'right';
	by?: FieldSpec | null;
	fillOpacity?: number;
	stroke?: string | null; // CSS constant
	strokeWidth?: number;
	dotRadius?: number;
	autoDots?: boolean;
	curve?: CurveType;
}

export interface RectMarkSpec extends BaseMarkSpec, ContinuousScaleTypeSpec {
	mark: 'rect';
	x?: FieldSpec | null;
	x1?: FieldSpec | null;
	x2?: FieldSpec | null;
	y?: FieldSpec | null;
	y1?: FieldSpec | null;
	y2?: FieldSpec | null;
	fill?: ColorChannelSpec | null;
	opacity?: number;
	padding?: number;
	paddingInner?: number;
	paddingOuter?: number;
	inset?: number;
	dx?: number;
	dy?: number;
}

export interface RectXMarkSpec extends BaseMarkSpec {
	mark: 'rectX';
	x: FieldSpec;
	x1?: FieldSpec;
	x2?: FieldSpec;
	y?: FieldSpec | null;
	y1?: FieldSpec | null;
	y2?: FieldSpec | null;
	fill?: ColorChannelSpec | null;
	/** Whether rows at one place stack (default); `false` draws each from zero. */
	stack?: boolean;
	/**
	 * With a category on `x` and a bin on `y`: a histogram-violin, and how wide
	 * it is at each bin (default a count); see RectXMark.
	 */
	spread?: FieldSpec;
	/** Both ways from the middle of its band (its default), or two groups back to back. */
	mirror?: boolean | 'split';
	/** One half of it: on this side of the middle of its band. */
	side?: 'left' | 'right';
	/** Side by side in the band, by the fill's field (`true`) or another. */
	group?: boolean | FieldSpec;
	opacity?: number;
	inset?: number;
	dx?: number;
	dy?: number;
	preferredYScaleType?: ScaleType | null;
	fitDomain?: FitDomainProp;
	/** What the bins show: their totals (default), per unit of the bins, or a density. */
	stat?: 'count' | 'density' | 'rate';
	/** A density's total: the facet's (default) or each series' own. */
	common?: boolean;
}

export interface RectYMarkSpec extends BaseMarkSpec {
	mark: 'rectY';
	x?: FieldSpec | null;
	x1?: FieldSpec | null;
	x2?: FieldSpec | null;
	y: FieldSpec;
	y1?: FieldSpec;
	y2?: FieldSpec;
	fill?: ColorChannelSpec | null;
	/** Whether rows at one place stack (default); `false` draws each from zero. */
	stack?: boolean;
	/**
	 * With a category on `y` and a bin on `x`: a histogram-violin, and how wide
	 * it is at each bin (default a count); see RectYMark.
	 */
	spread?: FieldSpec;
	/** Both ways from the middle of its band (its default), or two groups back to back. */
	mirror?: boolean | 'split';
	/** One half of it: on this side of the middle of its band. */
	side?: 'top' | 'bottom';
	/** Side by side in the band, by the fill's field (`true`) or another. */
	group?: boolean | FieldSpec;
	opacity?: number;
	inset?: number;
	dx?: number;
	dy?: number;
	preferredXScaleType?: ScaleType | null;
	fitDomain?: FitDomainProp;
	/** What the bins show: their totals (default), per unit of the bins, or a density. */
	stat?: 'count' | 'density' | 'rate';
	/** A density's total: the facet's (default) or each series' own. */
	common?: boolean;
}

/** What rules and ticks share. `stroke`: a column or explicit colours, or a CSS colour. */
interface LineStyleSpec {
	stroke?: ColorChannelSpec | null;
	strokeWidth?: number;
	opacity?: number;
	/** Each in its group's part of the band, by the stroke's field (`true`) or another. */
	group?: boolean | FieldSpec;
}

/** Vertical rules: one at a number (`x: 0`, no table), or one a row, over `y1` to `y2` if given. */
export interface RuleXMarkSpec extends Omit<BaseMarkSpec, 'table'>, LineStyleSpec {
	mark: 'ruleX';
	table?: string;
	x: FieldSpec | number;
	y?: FieldSpec;
	y1?: FieldSpec | number;
	y2?: FieldSpec | number;
}

/** Horizontal rules: one at a number (`y: 0`, no table), or one a row, over `x1` to `x2` if given. */
export interface RuleYMarkSpec extends Omit<BaseMarkSpec, 'table'>, LineStyleSpec {
	mark: 'ruleY';
	table?: string;
	y: FieldSpec | number;
	x?: FieldSpec;
	x1?: FieldSpec | number;
	x2?: FieldSpec | number;
}

/** Vertical ticks at `x`, each across the band of its `y` category. */
export interface TickXMarkSpec extends BaseMarkSpec, LineStyleSpec {
	mark: 'tickX';
	x: FieldSpec;
	y: FieldSpec;
	/** The part of the band a tick spans, 0 to 1 (default 1). */
	width?: number;
}

/** Horizontal ticks at `y`, each across the band of its `x` category. */
export interface TickYMarkSpec extends BaseMarkSpec, LineStyleSpec {
	mark: 'tickY';
	x: FieldSpec;
	y: FieldSpec;
	/** The part of the band a tick spans, 0 to 1 (default 1). */
	width?: number;
}

export interface TextMarkSpec extends BaseMarkSpec, ContinuousScaleTypeSpec {
	mark: 'text';
	x: FieldSpec;
	y: FieldSpec;
	text: FieldSpec;
	fill?: ColorChannelSpec | null;
	fontSize?: number;
	fontWeight?: string;
	fontFamily?: string | null;
	dx?: number;
	dy?: number;
	textAnchor?: 'start' | 'middle' | 'end';
	lineAnchor?: 'top' | 'middle' | 'bottom';
	rotate?: number;
	/**
	 * One label an entity, travelling with the dots of the same `by` on one
	 * clock. At most 4096 a chart (its text atlas); past that the chart says
	 * how many are labelled.
	 */
	by?: string;
}

// =============================================================================
// Transform specs
// =============================================================================

export type TransformSpec =
	| FilterTransformSpec
	| HavingTransformSpec
	| LimitTransformSpec
	| OrderByTransformSpec
	| TopNTransformSpec
	| StackYTransformSpec
	| StackXTransformSpec
	| NormalizeTransformSpec
	| KdeTransformSpec;

export interface FilterTransformSpec {
	transform: 'filter';
	condition: string;
}

export interface HavingTransformSpec {
	transform: 'having';
	condition: string;
}

export interface LimitTransformSpec {
	transform: 'limit';
	value: number;
}

export interface OrderByTransformSpec {
	transform: 'orderby';
	fields: string[];
}

export interface TopNTransformSpec {
	transform: 'topN';
	n: number;
	by?: string;
	includeOthers?: boolean;
}

export interface StackYTransformSpec {
	transform: 'stackY';
	offset?: null | 'expand' | 'center';
}

export interface StackXTransformSpec {
	transform: 'stackX';
	offset?: null | 'expand' | 'center';
}

export interface NormalizeTransformSpec {
	transform: 'normalize';
	/** The value channel to normalize; default the mark's value axis. */
	by?: string;
}

/** kde(): smooths a binned path mark's value along its bins; bandwidth in the binned axis's data units. */
export interface KdeTransformSpec {
	transform: 'kde';
	bandwidth?: number;
	/** `density` (default: area 1), `rate` (per unit of the axis) or `count` (per bin). */
	stat?: 'density' | 'rate' | 'count';
	/** For a density: one total for a facet's series (default), or each series its own. */
	common?: boolean;
	/** `reflect` (default) or `zero` past the grid's ends. */
	boundary?: 'reflect' | 'zero';
	/** A factor on the bandwidth, given or Silverman's (default 1). */
	adjust?: number;
	/** `linear` (default, where the value is a count or a sum) or `simple`. */
	binning?: 'linear' | 'simple';
}

// =============================================================================
// Render options and handle
// =============================================================================

export interface RenderOptions {
	/** Base URL for resolving relative data URLs */
	baseUrl?: string;
	/** Provide an existing QueryEngine instead of creating one */
	queryEngine?: QueryEngine;
}

export interface FjaderHandle {
	/** Destroy the rendered chart and clean up resources */
	destroy(): void;
}
