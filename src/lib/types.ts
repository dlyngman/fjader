// src/lib/types.ts
//
// Shared type definitions for Fjader.
// This file is the single source of truth for types that cross module boundaries.

import type { FitDomainProp } from '$lib/components/marks/utils/fit-domain';
import type { ExprNode, SelectQuery } from '@uwdata/mosaic-sql';
import type { DataAccessor } from '$lib/data/DataAccessor';
import type { ChartConfig } from '$lib/config/ChartConfig.svelte';
import type { DimValue } from '$lib/query-engine/categorical-identity';
import type { AutoBinNode } from '$lib/sql/bin';
import type { GPUCoordinator } from '$lib/gpu/GPUCoordinator.svelte';
import type { SelectionResponse } from '$lib/components/rendering/activity-reads';

/** What a mark does with NULL in its categorical channels; see BaseMarkProps.nulls. */
export type NullsResponse = 'keep' | 'drop';
import type { RollingAvgNode } from '$lib/sql/rolling-avg';
import type { ScaleRequirementFacts } from '$lib/scales/ScalePriorities';
import type { RowLayout } from '$lib/components/marks/lifecycle/row-layout';

// ---------------------------------------------------------------------------
// Scales
// ---------------------------------------------------------------------------

export type ContinuousScaleType = 'linear' | 'log' | 'symlog' | 'pow' | 'identity';
export type DiscreteScaleType = 'band';
export type TemporalScaleType = 'time';
export type ScaleType = ContinuousScaleType | DiscreteScaleType | TemporalScaleType;

/** Shared surface implemented by all axis scale state classes (Linear, Band, Time). */
export interface BaseScaleState {
	id: string;
	ready: boolean;
	setReady(): void;
	removeMark(identifier: string): void;
}

/** Minimal callable interface for D3 scales. */
export interface D3Scale {
	(value: unknown): number;
	domain(): unknown[];
	range(): number[];
	invert?(value: number): number;
	ticks?(count?: number): number[];
	tickFormat?(count?: number, specifier?: string): (d: number) => string;
	bandwidth?(): number;
}

/** D3 band scale — adds bandwidth() to the base interface. */
export interface D3BandScale extends D3Scale {
	bandwidth(): number;
}

// ---------------------------------------------------------------------------
// Fields
// ---------------------------------------------------------------------------

/** A column name (string) or inline Mosaic SQL expression node. */
export type FieldRef = string | ExprNode;

/**
 * What a mark channel accepts: a FieldRef, or a lazy node the mark lifecycle
 * resolves against the chart's state, such as bin() or a rolling average.
 */
export type ChannelRef = FieldRef | AutoBinNode | RollingAvgNode;

/** A category value a colour can be pinned to. */
export type ColorDomainValue = string | number | boolean | null;

/**
 * Color prop: CSS constant, column name, object wrapper, SQL node, or null.
 *
 * The object wrapper takes a scheme and type, or explicit ordinal colours:
 *
 *   { field: 'won', domain: [0, 1], range: ['#d62728', '#2ca02c'] }
 *
 * `range` replaces the scheme's colours, which go to the values in sorted
 * order. `domain` pins values to them instead: domain[i] draws range[i], and
 * values outside it draw the null colour. Either one makes the scale ordinal.
 */
export type ColorProp =
	| FieldRef
	| {
			field: string;
			scheme?: ColorScheme;
			type?: ColorScaleType;
			constant?: number;
			exponent?: number;
			domain?: readonly ColorDomainValue[];
			range?: readonly string[];
	  }
	| null;

// ---------------------------------------------------------------------------
// Transforms
// ---------------------------------------------------------------------------

/**
 * A SQL transform modifies the Mosaic Query AST before execution.
 * Receives the same MarkConfig as JS transforms (mark type + resolved
 * channel aliases) so it can locate value/band columns in the select list.
 */
export interface SqlTransform {
	stage: 'sql';
	type: string;
	/** Spec-format representation for export. Set by factory functions. */
	spec?: Record<string, unknown>;
	/** Zero-alloc getter for topN's authored count (avoids allocating `spec` per read). */
	baseN?: () => number;
	apply(query: SelectQuery, config?: MarkConfig): SelectQuery;
	/** Channel aliases this transform adds to the result beyond the base select (e.g. stack's y0/y1). */
	channels?: string[];
	/**
	 * The row predicate this transform adds to the query, when that is all it does
	 * (`filter`). It applies to the source rows, before any grouping, so a query
	 * over a pre-aggregated table cannot apply it (the columns it names are gone):
	 * the table is built with it instead, and the read leaves it out.
	 */
	where?: unknown;
	/**
	 * The channels whose values identify each row, leading term first, when this
	 * transform guarantees exactly one row per combination of them — or null when
	 * it makes no such guarantee for a query with these aliases.
	 *
	 * The query assembler orders the OUTERMOST query by these, which is what
	 * makes row `i` the same category on every update; and the first is the
	 * band a mark may morph along.
	 */
	alignment?(aliases: string[], config?: MarkConfig): string[] | null;
	/**
	 * The rows this transform would add to a result to pad it, as a SELECT of
	 * every alias, or null when it pads nothing. A pre-aggregated table is
	 * built with them, so its reads need no padding of their own (`padded`).
	 */
	padRows?(aliases: string[], config?: MarkConfig): string | null;
	/**
	 * The measure channels this transform computes wider than a REAL (a sum
	 * or a division, in DOUBLE), of a query with these aliases. A mark's own
	 * read casts them back to REAL, once, at the END of the query
	 * (assembleQuery), so they arrive as the Float32Array the GPU takes with
	 * no conversion in JS. Never by the transform itself: a cast between two
	 * transforms rounds what the next one sums (shares cast before a stack no
	 * longer top out at 100).
	 */
	realOutputs?(aliases: string[], config?: MarkConfig): string[];
	/**
	 * For a transform whose SQL follows something read when the query is
	 * assembled (a getter's count, a sort): that state as a string, equal
	 * while `apply` would write the same SQL for the same query and config. A
	 * query kept between assemblies (a preagg read's template) is remade when
	 * it changes. Cheap: asked on every brush move. Without it, a transform
	 * whose `spec` is a getter is asked for its spec instead.
	 */
	paramKey?(config?: MarkConfig): string;
	describe?(): string;
}

/** A JS transform processes client-side data after the query returns. */
export interface JsTransform {
	stage: 'js';
	type: string;
	/** Spec-format representation for export. Set by factory functions. */
	spec?: Record<string, unknown>;
	apply(data: DataAccessor, config: MarkConfig, scales?: ScaleMap): DataAccessor;
	channels?: string[];
	describe?(): string;
}

export type Transform = SqlTransform | JsTransform;

// ---------------------------------------------------------------------------
// Mark config (passed to JS transforms)
// ---------------------------------------------------------------------------

/**
 * A channel whose values are category ids, and what identifies them.
 *
 * One object per channel so the facts about a dim travel together: the name a
 * transform joins against, how many ids it holds, and the reserved Other id
 * bucketed into it. Kept apart, they were four maps keyed three different ways.
 */
export interface ChannelIdentity {
	/** The dim table the ids come from. Session-suffixed and engine-owned; never rebuilt from a field name. */
	dim: string;
	/** How many ids the dim held when identity was set up. */
	size: number;
	/** An x or y axis, as opposed to colour or facet. */
	positional: boolean;
	/** The reserved id past-the-cutoff rows are bucketed into, once reserved. */
	otherId?: number;
	/**
	 * The table of ids the mark's own table holds, which `dense()` pads from: the
	 * dim spans every table on the field, and a chart must not pad a slot for a
	 * category only another table has. Absent before that table has folded in,
	 * when dense() pads from the whole dim as it did before.
	 */
	present?: string;
	/**
	 * The NULL category's id, when the mark drops NULL (`nulls="drop"`): `dense()`
	 * pads no row for it, as its rows are filtered out.
	 */
	dropNullId?: number;
}

/**
 * One binned channel's bins, as `bin()` resolved them for a query, which
 * `dense()` pads a histogram from. A rect's upper edge is the same bins with
 * offset 1.
 */
export type BinPadding = NumericBinPadding | TimeBinPadding;

/** A binned axis's window, `[lo, hi]`, in the bins' extent units (see MarkConfig.binWindow). */
export type BinWindow = readonly [number, number];

/** Numeric bins: edge k is `min + alpha * (k + offset)` for k in [0, count). */
export interface NumericBinPadding {
	kind: 'number';
	/** The binned column or expression, as SQL: a bin is NULL exactly where it is. */
	source: string;
	min: number;
	alpha: number;
	count: number;
	offset: number;
}

/**
 * Time buckets of `interval` (SQL, as `time_bucket` takes it) over the field's
 * extent, minMs to maxMs. An edge is the bucket start plus `offset` intervals,
 * drawn as seconds from the time scale's origin `t0` (epoch seconds), the form
 * a time channel takes in the query. `count` estimates the buckets, for the
 * row limit: months and years are not a fixed width.
 */
export interface TimeBinPadding {
	kind: 'time';
	/** The binned column or expression, as SQL: a bucket is NULL exactly where it is. */
	source: string;
	interval: string;
	minMs: number;
	maxMs: number;
	t0: number;
	count: number;
	offset: number;
}

export interface MarkConfig {
	markType: string;
	table: string;
	x?: string;
	y?: string;
	color?: string;
	/**
	 * The channel carrying the measure: what topN ranks by and normalize
	 * divides (transforms/value-axis.ts). Set by the lifecycle from the mark's
	 * type and scales; absent, transforms decide by mark type.
	 */
	valueAxis?: 'x' | 'y';
	/**
	 * Where a padded row with no data is a GAP, not a zero:
	 * - `gaps`: the positional measure channels `dense()` pads with NaN, where
	 *   it pads the others with 0. A mean, minimum or maximum of no rows is no
	 *   value; a count or sum of none is 0. Positional only: they decide whether
	 *   a point is drawn, and a colour or a size on a drawn point keeps its 0.
	 *   On a path (lines, unstacked areas) and on a mark of single rows (dots,
	 *   ticks, rules, a box between two of them); not the length of a bar from 0.
	 * - `absentSeriesGap`: the series `dense()` adds for a value its dim does not
	 *   hold (id -1) is left out, as NaN, when it has no data at all: on a path
	 *   it would be a line along the baseline that no legend names.
	 * Absent where every padded row must shrink to zero extent (bars and rects
	 * from 0), and under a stack, which sums.
	 */
	gaps?: readonly string[];
	absentSeriesGap?: boolean;
	/**
	 * The series channel a path mark's `topN` ranks (a line's `stroke` or `by`,
	 * an area's `fill`), when it has one: on a line or an area, topN keeps the
	 * top n SERIES, whole, not the top n rows or bins. And `dense()` pads a
	 * series it left out as a gap (NaN), not a line at zero. Unset for bars,
	 * whose topN ranks their band.
	 */
	rankedSeries?: string | null;
	/**
	 * The mark's series channel (MarkLifecycleV2Config._orderConfig): a bar's or
	 * an area's `fill`, a line's `stroke`, or `by` where it is given. What a
	 * stack sums its series by: an area grouped by `by` beside a constant fill
	 * has no `fill` to stack by. Absent: the `fill`.
	 */
	series?: string | null;
	/**
	 * The channel a mark's bands are split by, when it is not its series (a
	 * bar's `group` beside another `fill`): a stack is each sub-band's own.
	 */
	group?: string | null;
	/**
	 * The mark spreads its value across the bands of an axis (a violin): the
	 * measure is the `spread` channel, `band` the band axis's, and the other
	 * axis is the one it bins. What `dense()` then pads (every bin of every
	 * band, which it refuses otherwise), what `kde()` smooths, and what gives
	 * each row its lane. Absent on every other mark.
	 */
	bandSpread?: { band: 'x' | 'y'; group?: string | null } | null;
	/** The mark's transforms stack or normalize its series: a kde()'s densities then share a total. */
	seriesCombined?: boolean;
	/**
	 * How the result the JS transforms are handed is laid out (row-layout.ts),
	 * worked out from it before they run: a `grid` when `dense()` padded it,
	 * row `(f·B + b)·S + s`. Set for the JS stage only (applyToData's facts).
	 */
	rowLayout?: RowLayout;
	/**
	 * The value channels the query added linear binning's spill sums for
	 * (kde(), KDE_LEFT and KDE_RIGHT): a line's `y`, an area's `y` and `y2`, a
	 * violin's `spread`.
	 * Absent: none, a bin's weight sits at its point.
	 */
	binSpill?: readonly string[];
	/**
	 * The mark joins its rows into paths (a line, an area): a topN without a
	 * series to rank (`rankedSeries`) has nothing sensible to keep there, and
	 * leaves the rows as they are. Unset for every other mark.
	 */
	path?: boolean;
	/** Every channel carrying category ids, keyed by channel. Absent until identity setup. */
	identity?: Record<string, ChannelIdentity>;
	/**
	 * The order a stack takes its series in, as dim ids: the fill's pinned
	 * domain (`fill={{ field, domain }}`), first at the base. Series it does
	 * not list go after, by id. Null or absent: by id, the values' sorted order.
	 * Read only while the series channel carries ids (`identity`).
	 */
	seriesOrder?: readonly number[] | null;
	/** The query's GROUP BY channels, or null when it does not aggregate. Per query. */
	groupKeys?: string[] | null;
	/** The numeric `bin()` channels and their bins, which `dense()` pads from. Per query. */
	bins?: Record<string, BinPadding> | null;
	/** The query reads a table that already holds its padding rows. Per query. */
	padded?: boolean;
	/**
	 * The binned axis's window, `[lo, hi]` in the bins' own extent units (ms for
	 * time, values for numeric): `dense()` pads and returns only the bins it
	 * touches. A query parameter, not part of the parts or the bin spec: a pan
	 * that moves it re-queries without counting as a rebin. Per query.
	 */
	binWindow?: BinWindow | null;
	/**
	 * Read an active param override for this mark (from ChartConfig.getParam),
	 * falling back to `base` when no override applies or when `base` changed.
	 */
	getParam?: <T extends number | string>(paramId: string, base: T) => T;
	/**
	 * For the padding rows of a table keyed by its bin (`padRows`): the alias to
	 * write the binned axis's key under, beside the channels, and the key's SQL,
	 * which names the bin it is of. Per query.
	 */
	padKey?: { alias: string; sql: string } | null;
	[key: string]: unknown;
}

// ---------------------------------------------------------------------------
// Scale map (passed to JS transforms)
// ---------------------------------------------------------------------------

export interface ScaleMap {
	x?: { bandwidth?(): number; domain?(): unknown[]; range?(): number[] };
	y?: { bandwidth?(): number; domain?(): unknown[]; range?(): number[] };
	[key: string]: unknown;
}

// ---------------------------------------------------------------------------
// Color schemes — must match the keys in src/lib/scales/color-utils.js
// ---------------------------------------------------------------------------

export type ColorSchemeCategory =
	| 'category10'
	| 'accent'
	| 'dark2'
	| 'paired'
	| 'pastel1'
	| 'pastel2'
	| 'set1'
	| 'set2'
	| 'set3'
	| 'tableau10';

export type ColorSchemeSequential =
	| 'blues'
	| 'greens'
	| 'greys'
	| 'oranges'
	| 'purples'
	| 'reds'
	| 'viridis'
	| 'inferno'
	| 'magma'
	| 'plasma'
	| 'cividis'
	| 'turbo'
	| 'warm'
	| 'cool'
	| 'cubehelixdefault'
	| 'bugn'
	| 'bupu'
	| 'gnbu'
	| 'orrd'
	| 'pubugn'
	| 'pubu'
	| 'purd'
	| 'rdpu'
	| 'ylgnbu'
	| 'ylgn'
	| 'ylorbr'
	| 'ylorrd';

export type ColorSchemeDiverging =
	| 'brbg'
	| 'prgn'
	| 'piyg'
	| 'puor'
	| 'rdbu'
	| 'rdgy'
	| 'rdylbu'
	| 'rdylgn'
	| 'spectral'
	| 'burd'
	| 'buylrd';

export type ColorSchemeCyclical = 'rainbow' | 'sinebow';

/**
 * A colour scheme: a built-in one, or a theme's (FjaderTheme.schemes) by name.
 * `string & {}` keeps the built-in names' autocompletion.
 */
export type ColorScheme =
	| ColorSchemeCategory
	| ColorSchemeSequential
	| ColorSchemeDiverging
	| ColorSchemeCyclical
	| (string & {});

export type { FjaderTheme, ThemeColor, ThemePalette } from './scales/theme';

export type ColorScaleType =
	| 'ordinal'
	| 'sequential'
	| 'diverging'
	| 'cyclical'
	| 'log'
	| 'symlog'
	| 'sqrt'
	| 'pow';

/**
 * The normalization transform applied to continuous color values before
 * mapping into the [0,1] ramp coordinate. 'linear' is the default for
 * ordinal/sequential/diverging/cyclical; the others correspond to
 * ColorScaleType values that imply a non-linear mapping.
 */
export type ColorTransformType = 'linear' | 'log' | 'symlog' | 'sqrt' | 'pow';

// ---------------------------------------------------------------------------
// Curve types — must match the keys in src/lib/gpu/CurveShaderLib.js
// ---------------------------------------------------------------------------

export type CurveType =
	| 'linear'
	| 'step'
	| 'step-before'
	| 'step-after'
	| 'catmull-rom'
	| 'monotone'
	| 'monotone-x'
	| 'monotone-y'
	| 'bump'
	| 'bump-x'
	| 'bump-y';

// ---------------------------------------------------------------------------
// Sort configuration for marks
// ---------------------------------------------------------------------------

/**
 * A `sort` prop: order the `x` or `y` band axis by a column the mark reads
 * (`{ y: 'importance' }`) or by one of its channels (`{ y: 'x' }`), `order`
 * `'asc'` (the default) or `'desc'`.
 */
export interface SortConfig {
	x?: string;
	y?: string;
	order?: 'asc' | 'desc';
}

/**
 * A `sort` prop, resolved: which band axis to order, by which channel, which
 * way. `axis` is the key the prop was given under (`sort={{ x: 'y' }}` orders
 * the x axis by y) and is what the rank transform ranks.
 */
export type NormalizedSortConfig = {
	axis: 'x' | 'y';
	channel: string;
	direction: 'asc' | 'desc';
} | null;

// ---------------------------------------------------------------------------
// Mark prop building blocks
// ---------------------------------------------------------------------------

/**
 * One end of a continuous axis's fixed range (ChartContainer `xDomain`): a
 * number, or on a time axis a Date, an ISO string or epoch milliseconds;
 * null leaves that end to the data.
 */
export type AxisDomainEnd = number | Date | string | null;

/** A continuous axis's fixed range, `[min, max]`: `[0, 100]`, or `[0, null]` from zero up to the data. */
export type AxisDomain = readonly [AxisDomainEnd, AxisDomainEnd];

/**
 * Explicit category domain for band scales.
 *
 * DimValue rather than string: a band axis over an INTEGER or BIGINT column has
 * a numeric domain, and the entries are looked up in a dim keyed by the source
 * type, so they must arrive uncoerced. See DimValue.
 */
export interface DomainConfig {
	x?: DimValue[];
	y?: DimValue[];
}

/** Props shared by every mark component. */
export interface BaseMarkProps {
	table: string;
	selection?: string;
	/** Hide the mark non-destructively (releases scales, extents, and GPU renderers while keeping its ChartConfig entry). */
	hidden?: boolean;
	/** @internal Stable ID assigned by ChartConfig for dynamic layers (static children generate their own). */
	_markId?: string;
	/**
	 * How this mark responds to selections in its filter group.
	 *
	 * - `'auto'` (the default): a categorical selection (a legend, a Toggle, a
	 *   band label) on a field this mark draws by, its band axis or its ordinal
	 *   colour, dims it: it keeps its data and the unselected categories fade.
	 *   Any other selection filters it.
	 * - `'filter'`: every selection filters it, even on a field it draws by, so
	 *   its aggregates are recomputed for the subset: top N within the selected
	 *   region, shares within the selected groups.
	 * - `'ignore'`: no selection filters or dims it, its own chart's controls
	 *   included, and a selection change never re-queries it. For context: the
	 *   whole drawn faintly behind a filtered part, on the same scales, whose
	 *   extent then keeps the axis still while the part changes. A click on its
	 *   Other bar toggles, as under `'auto'`.
	 *
	 * Background totals are two layers of the same mark: an `'ignore'` one
	 * drawn faintly behind, the whole, and an `'auto'` one in front, the part a
	 * brush or click elsewhere leaves. Each bar shrinks over its total instead
	 * of losing it, and the y axis keeps the total's extent:
	 *
	 * ```svelte
	 * <BarMarkY table="flights" x="carrier" y={count()} selectionResponse="ignore" fillOpacity={0.2} />
	 * <BarMarkY table="flights" x="carrier" y={count()} />
	 * ```
	 *
	 * With a top N, choose which layer ranks; the other gets
	 * `contributeDomain={false}` and follows the axis:
	 *
	 * - the back layer, to rank once over the whole: the same N categories
	 *   stay while the front bars shrink;
	 * - the front layer, to re-rank within the selection: the N categories
	 *   change with it, and the whole is drawn for whichever are shown.
	 *
	 * Not with `includeOthers`: the follower has no Other row (see
	 * `contributeDomain`).
	 *
	 * A `'filter'` mark never dims. A legend, Toggle or band label filters it
	 * in its own chart too: every such control on the same fields shares one
	 * selection, so any chart with one would otherwise ignore it, and this
	 * chart's legend re-ranks its own top N. A Toggle on its own bars therefore
	 * filters them: the unselected bars leave the chart. Known limit: on a band
	 * axis drawn from the data (a sorted mark), clicking a label filters the
	 * other categories out, their labels go with them, and a second category
	 * cannot be added from this chart; clicking the label again clears it. A brush still skips its
	 * own chart, so the marks under it do not move while it is dragged.
	 */
	selectionResponse?: SelectionResponse;
	/**
	 * Whether this mark adds its categories to a band axis's domain (default
	 * `true`). `false`: the mark follows the axis the other marks on it decide
	 * (their categories, their order); rows of categories the axis does not show
	 * are not drawn. For a layer that gives context to another, such as the whole
	 * behind a part. It cannot rank or reduce its own categories, so `topN`, `sort`
	 * and an explicit `domain` are refused with it (an error is logged and the
	 * mark contributes).
	 *
	 * Known limit: when the axis shows an Other bucket (another mark's topN with
	 * `includeOthers`), a follower has no Other row of its own. Its bars of
	 * categories that leave the axis walk to Other's slot and are gone when the
	 * transition ends, and nothing draws the whole behind Other. Folding such
	 * categories into an Other row would need the follower's query to depend on
	 * the axis's current categories.
	 */
	contributeDomain?: boolean;
	/**
	 * What this mark does with NULL in its categorical channels: its band axis,
	 * ordinal colour, series and facet.
	 *
	 * - `'keep'` (the default): NULL is a category like any other. It is ranked
	 *   by its measure, drawn, and labelled "(null)", in the null colour.
	 * - `'drop'`: rows whose value in any of those channels is NULL are left out
	 *   before any transform, so a top N ranks, and Other sums, without them.
	 */
	nulls?: NullsResponse;
	/**
	 * Whether the chart's entrance waits for this mark's first data. Default
	 * true: the chart enters once every mark has landed, so later marks cannot
	 * widen the axes mid-entrance. False for a mark known to be slower than
	 * the rest: the chart enters without it, and it joins the entrance where it
	 * is, or appears after it. A chart waits at most a second past its first
	 * mark either way.
	 */
	holdsEntrance?: boolean;
	scheme?: ColorScheme;
	limit?: number;
	transforms?: Transform[];
	sort?: SortConfig | null;
	domain?: DomainConfig | null;
	/**
	 * Hover tooltips. `true` (the default) or `false`, or options:
	 *
	 * - `sortTable`: write the mark's tooltip table sorted by x, so a hover
	 *   lookup can skip DuckDB row groups outside the pointer's box. Off by
	 *   default: the sort delays the first hover (the table is written when the
	 *   pointer enters the chart), and measured up to 2M rows it did not make
	 *   lookups faster.
	 */
	tooltip?: boolean | { sortTable?: boolean };
	tooltipProximity?: 'x' | 'y' | 'xy';
	tip?: (FieldRef | '*')[] | false;
	fitDomain?: FitDomainProp;
}

/**
 * Props for marks that support band scale padding (Bar, Rect).
 *
 * No `align`: the GPU band layout places a category at the centre of its slot
 * and has no parameter for anything else, so the only alignment this library
 * can honour is d3's default. It was a prop for a while, reached d3 alone, and
 * silently moved SVG consumers off the bars.
 */
export interface BandScaleProps {
	padding?: number;
	paddingInner?: number;
	paddingOuter?: number;
}

/** Props for marks that support continuous scale type preference. */
export interface ContinuousScaleTypeProps {
	preferredXScaleType?: ScaleType | null;
	preferredYScaleType?: ScaleType | null;
}

/** Props for marks that render rectangles with spatial offsets (Bar, Rect). */
export interface RectOffsetProps {
	inset?: number;
	dx?: number;
	dy?: number;
}

/** Props for connected topology marks (Line, Area). */
export interface ConnectedTopologyProps {
	/** One path per value of this column or expression (with `stroke` or `fill`, or instead of them). */
	by?: FieldRef | null;
	curve?: CurveType;
	/** Field to control vertex connection order. Defaults to the dimension channel (x for lines/areaY, y for areaX). */
	order?: FieldRef;
}

// ---------------------------------------------------------------------------
// LOD (Level of Detail) configuration
// ---------------------------------------------------------------------------

/** Configuration for auto-dots behavior on line/area marks. */
export interface LODDotsConfig {
	/** Base dot radius in pixels. Default: dotRadius prop or 2.5. */
	r?: number;
	/** Avg pixel spacing at which dots reach full size (smoothstep upper edge). Default: 18. */
	threshold?: number;
}

/** LOD state snapshot, passed to onLODChange callback. */
export interface LODChangeState {
	dotRadius: number;
	visibleCount: number;
	density: number;
	smoothingWindow: number;
}

/** Configuration for rolling average smoothing overlay on line marks. */
export interface LODSmoothConfig {
	/** Rolling avg window size (rows in each direction for centered, total for trailing). 0 = off. */
	window?: number;
	/** Window mode: 'centered' (±N, no lag) or 'trailing' (←N, backward-only). Default: 'centered'. */
	mode?: 'centered' | 'trailing' | 'leading';
}

/** Object-form LOD configuration. */
export interface LODConfig {
	/** Auto-dots config, or false to disable dots while keeping decimation. */
	dots?: LODDotsConfig | false;
	/** Rolling average smoothing overlay config, or false to disable. */
	smooth?: LODSmoothConfig | false;
	/** Decimation behavior: 'auto' (density-based), true (always), false (never). Default: 'auto'. */
	decimate?: boolean | 'auto';
	/** Callback fired on LOD state transitions (decimation toggle, dots appear/disappear). */
	onLODChange?: (state: LODChangeState) => void;
}

// ---------------------------------------------------------------------------
/**
 * How a chart's marks enter when its data first draws.
 *
 * - `'auto'` (the default): bars, histograms and areas grow from 0 on their
 *   measure axis, showing magnitude; everything else fades in.
 * - `'fade'`: every mark fades in. Calmer, for dense small multiples.
 * - `'none'`: marks appear at once.
 *
 * Under `prefers-reduced-motion: reduce`, `'auto'` becomes `'fade'`. The axes
 * never move on load: the entrance is the data's, not the viewport's.
 */
export type EntranceMode = 'auto' | 'fade' | 'none';

// Chart context — the object set via setContext('chart', ...)
// ---------------------------------------------------------------------------

import type { Margin, Point, AxesResult } from '$lib/layout/ChartLayout.svelte';
import type { LinearScaleState } from '$lib/scales/LinearScaleState.svelte';
import type { BandScaleState } from '$lib/scales/BandScaleState.svelte';
import type { TimeScaleState } from '$lib/scales/TimeScaleState.svelte';
import type { LogScaleState } from '$lib/scales/LogScaleState.svelte';
import type { SymlogScaleState } from '$lib/scales/SymlogScaleState.svelte';
import type { TooltipManager } from '$lib/interactors/TooltipManager.svelte';

/** Continuous axis scales (support zoom, pan, animated domain). */
export type ContinuousScaleState =
	| LinearScaleState
	| TimeScaleState
	| LogScaleState
	| SymlogScaleState;

/** Union of all scale state types that can appear on x/y axes. */
export type ScaleStateInstance = ContinuousScaleState | BandScaleState;

/**
 * The chart context object created by ChartCell/ChartContainer and
 * consumed by marks, renderers, interactors, axes, and guides via
 * `getContext<ChartContext>('chart')`.
 *
 * D3 scale properties are typed as `any` because D3 scales are mutated
 * in place and have complex generic signatures that don't add value here.
 */
export interface ChartContext {
	// Layout
	readonly width: number | null;
	readonly height: number;
	readonly innerWidth: number;
	readonly innerHeight: number;
	readonly margin: Margin;
	readonly chartId: string;
	readonly clipPathId: string;
	readonly clipPathUrl: string;
	readonly isReady: boolean;
	readonly innerTransform: string;
	readonly dimensions: {
		width: number | null;
		height: number;
		innerWidth: number;
		innerHeight: number;
		margin: Margin;
	};

	updateWidth: (w: number) => void;
	updateHeight: (h: number) => void;
	updateMargin: (m: Partial<Margin>) => void;
	toInnerCoordinates: (p: Point) => Point;
	toScreenCoordinates: (p: Point) => Point;
	isWithinInnerBounds: (p: Point) => boolean;
	getActiveAxes: (p: Point) => AxesResult;
	reset: () => void;
	getDebugInfo: () => Record<string, unknown>;

	// D3 scales (cell-local, mutated in place)
	readonly xScale: D3Scale | null;
	readonly yScale: D3Scale | null;

	readonly xLabel: string | null | undefined;
	readonly yLabel: string | null | undefined;
	readonly xColumnName: string | null;
	readonly yColumnName: string | null;
	/** What the axes' titles say (ChartScales.xTitle). Not a field: use xColumnName for that. */
	readonly xTitle: string | null;
	readonly yTitle: string | null;

	/** A gesture's readout in the margins (ChartReadout); null outside a chart container. */
	readonly readout?: import('$lib/components/charts/ChartReadout.svelte').ChartReadout | null;

	/** What the chart's violins measure their widths on; null until its scales are made. */
	readonly spreadScales?: import('$lib/scales/SpreadScales').SpreadScales | null;

	// Data points
	readonly currentXDataPoint: number | null | undefined;
	readonly currentYDataPoint: number | null | undefined;
	readonly currentXScreenPoint: number | null | undefined;
	readonly currentYScreenPoint: number | null | undefined;
	/**
	 * Whether the pointer is over this cell itself. A cell sharing a scale with
	 * the hovered one has a screen point too (a synced crosshair), but not this.
	 */
	readonly pointerInCell: boolean;

	// Scale states
	readonly xScaleState: ScaleStateInstance | null | undefined;
	/**
	 * How many times the chart's x or y scale has been replaced by another (not
	 * its first resolution). Marks rebuild their lifecycle when it changes.
	 */
	readonly scaleGeneration: number;
	/**
	 * Whether `axis` is drawn by no mark and has no domain prop: its scale is a
	 * placeholder, and the axis, its ticks and its grid are not drawn.
	 */
	axisWithoutMarks?(axis: 'x' | 'y'): boolean;
	/**
	 * Whether any of the chart's cells is on screen (with a small margin).
	 * Marks stop re-querying while it is false; see MarkHandle.active.
	 */
	readonly visible: boolean;
	/**
	 * Whether a visible chart other than this one draws `scale`: a catch-up
	 * springs such a scale rather than snapping it. See
	 * ChartVisibility.shownElsewhere.
	 */
	shownElsewhere(scale: object): boolean;
	/** Whether the pointer is over any of the chart's cells (hover intent). */
	readonly hovered: boolean;
	/** Whether a pan or zoom gesture is under way on any of its cells (ChartHover). */
	readonly gesturing: boolean;
	readonly yScaleState: ScaleStateInstance | null | undefined;
	readonly scaleTypes: { x: string; y: string } | null | undefined;
	readonly scalesReady: boolean | undefined;
	readonly active: boolean | undefined;

	// Band support
	readonly xBandwidth: number | undefined;
	readonly yBandwidth: number | undefined;

	// Scale registration
	registerScaleType: (
		dimension: 'x' | 'y',
		type: string,
		priority: number,
		markId: string,
		config: Record<string, unknown>,
		columnName: FieldRef | null,
		facts?: ScaleRequirementFacts
	) => void;
	unregisterScaleType: (dimension: 'x' | 'y', markId: string) => void;
	/**
	 * Before a mark writes its extent on `axis` to `state`: the chart records
	 * where it is (MarkContributions.place). False when the mark has left the
	 * chart: write nothing.
	 */
	placeExtent: (
		markId: string,
		axis: 'x' | 'y' | 'fx',
		state: { removeMark(id: string): unknown }
	) => boolean;
	/** As `placeExtent`, for a parallel mark's extent on the scale of `column`. */
	placeColumnExtent: (
		markId: string,
		column: string,
		state: { removeMark(id: string): unknown }
	) => boolean;
	/**
	 * The mark leaves the chart (its unmount): the chart takes back what it
	 * contributed under its id (extents, scale-type requirements, parallel
	 * columns, its entrance hold) and refuses its later writes.
	 */
	unregisterMark: (markId: string) => void;
	/**
	 * Temporarily hide a mark without removing its ChartConfig entry: takes back
	 * its extents, scale-type requirements, parallel columns, and entrance hold.
	 */
	suspendMark?: (markId: string) => void;
	/** Re-allow a previously suspended mark to register scales and extents when shown. */
	resumeMark?: (markId: string) => void;

	readonly binStepMultiplier: number | undefined;
	/** Whether the multiplier changed (not at its bound). */
	adjustBinMultiplier?: (delta: number) => boolean;
	setBinStepMultiplier?: (value: number) => void;

	// Tooltip
	readonly tooltipManager: TooltipManager | null;

	// Parallel coordinates
	readonly parallelScales?: {
		scaleStates: ScaleStateInstance[];
		columns: string[];
		axisOrder: number[];
	} | null;
	/** A parallel mark's columns, its whole list in its order; empty when it goes. */
	setParallelColumns: (markId: string, columns: string[], table?: string | null) => void;
	reorderParallelAxis: (from: number, to: number) => void;
	readonly parallelReorderState?: { dataIdx: number | null; currentX: number | null };
	readonly animatedAxisXPositions?: number[];
	/**
	 * The chart's tickFormat for an axis (its AxisBottom's, its AxisLeft's), or
	 * null: its margin label, tooltip and readouts format that axis's values in
	 * it. Not the scale's: a scale shared by charts may be formatted by each
	 * its own way.
	 */
	axisFormat?(axis: 'x' | 'y'): import('./scales/LinearScaleState.svelte').ValueFormat | null;

	// Faceting
	/** A column name or a fixed SQL expression. See ChartContainer's fx prop. */
	fx: FieldRef | null;
	readonly isFaceted: boolean;
	readonly facetChartIds: string[];
	readonly facetBandScale: BandScaleState | null;
	/** Explicit facet cell order, in source values. See ChartContainer's fxDomain. */
	readonly fxDomain?: DimValue[] | null;

	// Configuration store
	readonly config: ChartConfig;

	/**
	 * The coordinator the chart renders through, for what a mark's lifecycle runs
	 * on its frame loop (a binned mark's rebin watch). Null without WebGPU.
	 */
	readonly gpuCoordinator?: GPUCoordinator | null;

	// Pointer hooks (mutable slots set by interactors)
	/** A click on the chart; `point` is the pointer relative to the chart's SVG (a shared
	 *  buffer: read it before calling back into the layout). Not the event's offsetX, which
	 *  is measured from the event's target. */
	onChartClick: ((event: PointerEvent, point: Point) => void) | null;
	/**
	 * A press, offered to the interactor before the chart pans. `target` is the
	 * element under the pointer, which a brush reads for the handle it is on
	 * (brushHandleAt); `innerPoint` is in plot-area coordinates. Returns true when
	 * the interactor takes the press. Called again when the chart re-routes a
	 * press under way (reroutePress).
	 */
	onInteractorPointerDown:
		| ((target: Element, pointerId: number, innerPoint: Point) => boolean)
		| null;
	/** Every pointer move but a pan; `innerPoint` is the pointer in plot-area coordinates (a
	 *  shared buffer: read it before calling back into the layout). Returns true when the
	 *  interactor handled the move (a drag it captured). */
	onInteractorPointerMove: ((event: PointerEvent, innerPoint: Point) => boolean) | null;
	onInteractorPointerUp: ((event: PointerEvent) => boolean) | null;
	/**
	 * End the interactor's drag where it is, as a pointer up would but without
	 * treating a drag that never moved as a click (which clears a brush). The
	 * chart calls it when it re-routes the press.
	 */
	onInteractorDragEnd: (() => void) | null;
	/**
	 * Route the press under way again, as if it began now where the pointer is:
	 * end what it is doing (a pan, or the interactor's drag), then offer it to
	 * the interactor and pan if declined, as a new press would be. Brushes call
	 * it when Space changes, since one press can outlast that: with three-finger
	 * drag on a trackpad it goes on for seconds after the fingers lift. Without a
	 * press under way it does nothing.
	 */
	reroutePress: () => void;
	/**
	 * Selection sources to activate when the pointer enters the chart, so their
	 * preagg tables exist before the first gesture. Interactors add their
	 * handle's `activate` on mount and delete it on destroy.
	 */
	readonly activators: Set<() => void>;
}

export type { Margin, Point, AxesResult };

// ---------------------------------------------------------------------------
// WebGPU canvas context — the object set via setContext('webgpu-canvas', ...)
// ---------------------------------------------------------------------------

export interface WebGPUCanvasContext {
	getCanvasDimensions(): {
		width: number;
		height: number;
		cssWidth: number;
		cssHeight: number;
		currentDPR: number;
	};
	getMsaaSampleCount(): number;
	getDevice(): GPUDevice | undefined;
	getPresentationFormat(): GPUTextureFormat | undefined;
	isInitialized(): boolean;
	/**
	 * Resolves once the canvas can be drawn to (its context configured, the
	 * chart registered; in a facet grid's pass-through, once the device is up),
	 * and rejects when it never will be (no WebGPU, initialisation failed).
	 * Await it instead of polling isInitialized.
	 */
	readonly ready: Promise<void>;
	invalidate(): void;
	/**
	 * The page's text colour at the canvas (its inherited CSS `color`), as
	 * RGBA in 0-1: what text draws in when it has no fill, as SVG text with
	 * `currentColor` did. Read when asked, not tracked.
	 */
	getTextColor(): [number, number, number, number];
	/**
	 * A CSS custom property's colour at the canvas (`--fjader-text-secondary`),
	 * as RGBA in 0-1, or `fallback` when it is not set.
	 */
	getCssColor(property: string, fallback: string): [number, number, number, number];
	getDebugInfo(): Record<string, unknown>;
}
