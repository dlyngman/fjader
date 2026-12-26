/**
 * MarkLifecycleV2 — Svelte-native mark lifecycle with reactive registration.
 *
 * Uses QueryEngine registration for filter-driven batch re-queries and
 * MarkHandle as the reactive result channel.
 *
 * Phase 1: Setup (async, one $effect; run again after an identity reset)
 *   Batch all domain queries → register domains → mark scales ready
 *   → setupComplete = true
 *
 * Registration: watches #resolvedQueryParts, registers with engine.
 *   Engine handles filter-driven re-queries via onClauseChange() and
 *   onFilterChange().
 *
 * Params: watches sort/limit on ReactiveConfig.
 *   Changes trigger re-query for this mark only, no teardown.
 *
 * Beside those: resident columns and their mask (a mark that draws its
 * table's rows sends no row query), the tooltip table, fitDomain, and the
 * rebin of a binned axis. All effects are created in #setupReactiveEffects,
 * in an order that matters (see there).
 */

import { edgesForGpu } from '$lib/gpu/bin-edges';
import { f32ForGpu } from '$lib/gpu/f32-fallback';
import type { ResolvedFit } from '../utils/fit-domain';
import type { EntranceGate } from '$lib/animation/EntranceGate';
import { untrack } from 'svelte';

import {
	Query,
	isNode,
	isColumnRef,
	isColumnParam,
	sql,
	column as sqlColumn,
	cast,
	min,
	max,
	isNotNull
} from '@uwdata/mosaic-sql';
import type { ExprNode, ExprValue, FilterExpr } from '@uwdata/mosaic-sql';
import type { ScaleRequirement } from '$lib/scales/ScalePriorities';
import { TransformCompiler } from '$lib/transforms/TransformCompiler';
import {
	FIT_HI_COLUMN,
	FIT_LO_COLUMN,
	withDenseCategories,
	withFitExtent,
	withRanking
} from '$lib/transforms';
import { markValueAxis } from '$lib/transforms/value-axis';
import { ArrowDataAccessor } from '$lib/data/DataAccessor';
import type { DataAccessor } from '$lib/data/DataAccessor';
import type {
	FieldRef,
	NormalizedSortConfig,
	Transform,
	ChannelIdentity,
	MarkConfig,
	ChartContext,
	ScaleStateInstance,
	ContinuousScaleState,
	NullsResponse
} from '$lib/types';
import type { BandScaleState } from '$lib/scales/BandScaleState.svelte';
import type { TimeScaleState } from '$lib/scales/TimeScaleState.svelte';
import type { ColorScaleState } from '$lib/scales/ColorScaleState.svelte';
import type { SizeScaleState } from '$lib/scales/SizeScaleState.svelte';
import type { ProblemSeverity } from '$lib/config';
import type { QueryEngine } from '$lib/query-engine/QueryEngine';
import { MarkHandle } from '$lib/query-engine/MarkHandle.svelte';
import type { FilterGroup } from '$lib/query-engine/FilterGroup.svelte';

import { buildSchemaMap, type ColumnSchema } from '$lib/query-engine/QueryEngine';
import { isBinExpression } from '$lib/sql/bin';
import { isRollingAvgExpression, type RollingAvgNode, type SmoothMode } from '$lib/sql/rolling-avg';
import { channelExprKind, isComputedChannel } from '$lib/sql/expression-utils';
import { identityKeyFor } from '$lib/query-engine/identity-key';
import type { TableColumnSpec, TableRows } from '$lib/query-engine/table-columns';
import type { TableColumn } from '$lib/gpu/TableColumns.svelte';
import { ResidentColumns, type HeldColumns } from './resident-columns.svelte';
import { positionChannel, residentSpecs, type ResidentChannel } from './resident-channels';
import { Bins } from './bins.svelte';
import { ResultGrid } from './result-grid';
import {
	ensureIdentityColumns,
	joinsIdsAfterGrouping,
	joinsIdsToRows,
	OtherClaims
} from './identity-setup';
import { FitDomain } from './fit-domain.svelte';
import { TooltipTable } from './tooltip-table.svelte';
import { copyFromQuery, copyFromRows } from './tooltip-copy';
import { SelectionMask } from './selection-mask.svelte';
import { EntityRows, SLOT_CHANNEL, type EntityDraw } from './entity-rows.svelte';
import {
	categoricalChannels,
	channelRoles,
	channelSource,
	FACET_CHANNEL,
	isCategoricalType,
	SERIES_CHANNEL,
	setupWaitsFor,
	type ChannelRoles
} from './channel-roles';
import { setupStallMessage, setupStallThreshold, type SetupWait } from './setup-stall';
import { drawsColumns, registrationFor, type DrawnSourceState } from './drawn-source';
import { tableLookupSql, tableRowSql, tooltipLookup } from './tooltip-source';

/** A SQL integer type, by name: TINYINT, SMALLINT, INTEGER, BIGINT, HUGEINT, and unsigned. */
const INTEGER_SQL_TYPE = /^U?(TINY|SMALL|BIG|HUGE)?INT(EGER)?$/i;
import type { TableMask } from '$lib/gpu/TableMasks.svelte';
import type { TooltipBox, TooltipSource } from '$lib/interactors/TooltipManager.svelte';
import type { MarkRoute } from '$lib/query-engine/CrossfilterSelection.svelte';
import {
	activityReads,
	dimsBySelection,
	groupIndexForResponse,
	NO_READS,
	readsFor,
	readsForResponse,
	rendererForMark,
	type SelectionResponse
} from '$lib/components/rendering/activity-reads';

import { AdaptiveBinRung } from '$lib/lod/AdaptiveBinRung.svelte';
import { DensityHost, countRowsInView, type HeldCount } from '$lib/lod/DensityHost.svelte';
import {
	createKdeParams,
	createRollingAvgParams,
	createTopNParam,
	recipeOrder
} from '$lib/lod/recipe-params';
import { combinesSeries, isKdeTransform, kdeCommon } from '$lib/transforms/kde';
import { withLaneCode } from '$lib/transforms/lane-code';
import { exactMeasures } from './exact-measures';
import { pickedRow, type DrawnRows, type ResultRows } from './picked-row';
import { curveTip, resultRowOf, shareBelow, withShare } from '../utils/distribution-tip';
import { temporalColumns, type FieldTypes } from '$lib/interactors/temporal-columns';
import { kdeSpillOf, kdeSpillSelect, kdeSquaresOf, type KdeSpill } from './kde-spill';
import { kdeAxisTitle, rebinChangesUnit, withDistributionAxis } from './distribution-axis';
import type {
	MarkLODDiagnostics,
	MarkParamSurface,
	MarkSuggestionFacts,
	ParamDescriptor
} from '$lib/lod/param-types';
import { maxResidentRows } from './raw-row-path';
import { binIntervalText, binStepText } from '$lib/components/charts/readout-format';
import { buildChannelFieldMap, resolveSortChannel } from '../utils';
import { buildExpressionLabel, isLabeledTipEntry } from '../utils/channel-field-map';
import {
	constantEnds,
	detectChannelsNeedingDataDomain,
	fieldStatsFields,
	type AxisEnds
} from './domain-computation';
import { fitChannels, fitSelect, fitWindowWhere, windowEdges, windowedFit } from './fit-domain';
import { layoutFor, rowLayoutOf, RUNS, type ReadableLayout, type RowLayout } from './row-layout';
import type { RebinSource } from '$lib/gpu/bin-remap';
import { insideBinWindow, viewInBinUnits } from './bin-window';
import { binSpecKey, rebinTweens, registersValuesAgain } from './rebin';
import {
	buildQueryParts,
	assembleQuery,
	assembleMarkSQL,
	rawRowsInViewSource,
	binColumnsOf,
	pathGapChannels,
	rowGapChannels,
	tipExtrasStatement,
	castReal,
	ENTITY_CHANNEL,
	groupedByEntity,
	keysBesideEntity,
	type IdJoin,
	type NullDrop,
	type QueryParts
} from '$lib/query-engine/query-builder';
import { viewXPredicate } from './view-count';
import {
	setScalesReady,
	markDeferredScalesReady,
	setInitialContinuousDomains,
	registerDataDerivedDomains,
	registersContinuousAgain,
	registersPositional,
	rebinValueScale
} from './domain-registration';
import {
	fetchCategoricalDomains,
	fetchGlobalAggregates,
	setupExtentChannels
} from './domain-queries';
import { transformScaleKey } from './transform-scale-key';
import { OtherRows, type SplitPlan } from './other-rows.svelte';
import type { PlaceExtent, PlaceColumnExtent } from '$lib/components/charts/MarkContributions';

/** A mark's position channels on each axis: what is counted from a time origin (gpuOrigins). */
const POSITION_CHANNELS = { x: ['x', 'x1', 'x2'], y: ['y', 'y1', 'y2'] } as const;

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

export interface MarkLifecycleV2Config {
	markType: string;
	supportedScaleTypes: { x: string[]; y: string[] };
	scaleRequirements: {
		x: ScaleRequirement | null;
		y: ScaleRequirement | null;
	};
	inferredScaleColumns?: { x?: FieldRef; y?: FieldRef };
	table: string;
	transforms: Transform[];
	/**
	 * Return a row for every category on a categorical axis, not only the ones
	 * that survived the filter. Default on.
	 *
	 * Set false to opt out. The cost it buys back is a result sized by the
	 * dimension rather than by what is displayed, which matters at high
	 * cardinality; what it gives up is a category being able to fade out rather
	 * than disappear, and the row alignment that lets values morph at all.
	 */
	dense?: boolean;
	select: Record<string, unknown>;
	/**
	 * The mark's driver says the origins its positions are counted from
	 * (`gpuOrigins`, RendererCommit.originX/originY), and every position it
	 * uploads goes through `edgeData`. A time bin's edges are then made from
	 * their exact values less the scale's GPU origin (gpu/bin-edges), and on
	 * an axis it does not bin, its time channels count from the scale's
	 * query origin, near the view (QueryParts.timeOrigins). 'bins' as true:
	 * the rect marks say it.
	 */
	exactTime?: boolean | 'bins';
	/**
	 * The mark's hovered row is picked among the shapes it drew (gpu/Picks),
	 * and read from the result in memory, or fetched by its number where the
	 * table's rows are drawn: a result's measures are kept exactly beside the
	 * drawn ones (exact-measures.ts), and no tooltip table is written.
	 * `'culled'`: only while it draws many of the table's rows (`culled`), where
	 * a lookup is a scan of them.
	 */
	picked?: boolean | 'culled';
	/**
	 * The column whose values are the mark's units: one dot each, where its
	 * table has one row each under the filter (EntityRows).
	 */
	by?: string | null;
	constants?: Record<string, number>;
	colorChannel?: string;
	sizeChannel?: string;
	_orderConfig?: {
		bandChannel?: string | null;
		seriesChannel: string | null;
		dimensionChannel: string;
	};
	/**
	 * The mark attaches a series scale (MarkSeries): its setup waits for it
	 * where it has a series, and a continuous colour's series ids travel on
	 * their own channel for it (ChannelRoles.seriesScale). Lines and areas.
	 * A bar's or a rect's series only orders its rows, and has none.
	 */
	seriesScale?: boolean;
	/** The channel the mark's bands are split by, when it is one of its own (MarkGroup). */
	groupChannel?: string | null;
	/**
	 * The mark spreads its `spread` channel across the bands of an axis (a
	 * violin; MarkConfig.bandSpread). Its rows then carry their lane
	 * (LANE_COLUMN), which its renderer takes for their series.
	 */
	bandSpread?: { band: 'x' | 'y'; group?: string | null } | null;
	/**
	 * A mark that joins its rows into a path: the row layouts its renderer can
	 * address (row-layout.ts). A result laid out any other way is refused, with
	 * an error, instead of drawn wrongly or not at all. Absent for marks that
	 * draw each row on its own.
	 */
	_rowLayouts?: readonly ReadableLayout[];
	zeroBaseline?: { x?: boolean; y?: boolean };
	/**
	 * A rule's: whether it spans an extent on its cross axis (RuleX with
	 * y1/y2, RuleY with x1/x2, constants included). Decides whether it reads
	 * that axis's selection activity.
	 */
	ruleExtent?: boolean;
	passiveScales?: boolean;
	parallelMode?: boolean;
	parallelColumns?: string[];
}

/**
 * ReactiveConfig — per-query and side-concern parameters that don't require
 * lifecycle teardown on change. Object with getters that read through to the
 * mark's reactive state (entry.*).
 */
export interface ReactiveConfig {
	readonly sort: NormalizedSortConfig | undefined;
	readonly limit: number | undefined;
	readonly domain: { x?: string[]; y?: string[] } | null | undefined;
	readonly tooltip: boolean | { sortTable?: boolean };
	/** The mark's fit, resolved by its component (resolveFitDomain); null for none. */
	readonly fitDomain: ResolvedFit | null;
	readonly tip: (unknown | '*')[] | false | undefined;
	readonly selectionResponse: SelectionResponse | undefined;
	readonly nulls: NullsResponse | undefined;
	readonly contributeDomain: boolean | undefined;
	readonly holdsEntrance: boolean | undefined;
}

// ---------------------------------------------------------------------------
// MarkLifecycleV2
// ---------------------------------------------------------------------------

/** Why a mark on a band axis is not drawn one an entity. */
const ON_BAND_AXIS = 'it is on a band axis';

/**
 * A mark's rows as its table's resident columns (TableColumns): what it draws
 * from in place of a query result. A channel with no column is a constant.
 */
export interface ResidentRows {
	/** The table's rows: one instance each. */
	readonly rows: number;
	readonly columns: {
		readonly x: TableColumn;
		readonly y: TableColumn;
		/** The colour: a value, or a category's identity id. */
		readonly fill?: TableColumn;
		readonly r?: TableColumn;
		/** The id of the category its band is split by, on a channel of its own (MarkGroup). */
		readonly group?: TableColumn;
		/** The facet's identity id. */
		readonly facet?: TableColumn;
	};
}

export class MarkLifecycleV2 {
	// --- Public Reactive State ---
	setupComplete = $state(false);

	// --- Private Properties ---
	#config: MarkLifecycleV2Config;
	#reactiveConfig: ReactiveConfig;
	#queryEngine: QueryEngine;
	#chartContext: ChartContext;
	#markId: string;
	/**
	 * Before each extent write: the chart records where the mark's extent lands
	 * and refuses it once the mark has left (ChartContext.placeExtent). Bound
	 * once, so the write path allocates nothing.
	 */
	readonly #placeExtent: PlaceExtent = (axis, state) =>
		this.#chartContext.placeExtent(this.#markId, axis, state);
	readonly #placeColumnExtent: PlaceColumnExtent = (column, state) =>
		this.#chartContext.placeColumnExtent(this.#markId, column, state);
	#filterGroup: FilterGroup;
	/** Which channels are the mark's colour, size and series (channel-roles.ts). Fixed per lifecycle. */
	readonly #roles: ChannelRoles;
	#scaleMap: Record<string, ScaleStateInstance | null> = {};
	#colorScaleState = $state<ColorScaleState | null>(null);
	#seriesScaleState = $state<ColorScaleState | null>(null);
	#sizeScaleState = $state<SizeScaleState | null>(null);

	// --- Transforms ---
	#transformCompiler: TransformCompiler;
	/**
	 * The constant ends the mark draws from (a bar's y1={50}), by axis: each
	 * extent made for an axis reaches them, as a zero baseline reaches 0.
	 */
	#constantEnds: AxisEnds;
	#transformConfig: MarkConfig;
	/** The mark's bins: their plan, their window and their rebins. */
	readonly #bins: Bins;
	/**
	 * Categorical fields with an id column in this mark's view. Only these may
	 * be selected as identity ids; a positional axis that is not here has no
	 * fallback and does not render (see ensureIdentityColumns).
	 *
	 * Set with #identityView and never apart from it (#setIdentitySource), by
	 * the setup run whose ensureColumns call named that view. Cleared by
	 * #onIdentityReset, because after a reload the columns it names no longer
	 * exist; #inlineIdentityColumns gates on it.
	 */
	#identityFields: Set<string> = new Set();
	/**
	 * The view with an id column for exactly #identityFields: the name its own
	 * ensureColumns call resolved to, so it is built, and no other mark's
	 * fields are joined in it. Null when the mark has no such field, and when
	 * it has them and joins their ids after grouping (#joinsIdsAfterGrouping):
	 * it then reads its table, and the dims in its query.
	 */
	#identityView: string | null = null;
	/** Unsubscribe from the engine's identity resets. */
	#identityResetOff: (() => void) | null = null;
	#sourceMadeOff: (() => void) | null = null;

	/**
	 * The relation any query built from #resolvedQueryParts must read.
	 *
	 * Those parts can carry identity id columns, which exist only on a view:
	 * this mark's, with an id column for each of #identityFields and for no
	 * other field, so a scan joins the dims this mark reads and not those of
	 * every mark on the table. The bare table when the mark has no such field,
	 * so a chart with no categorical axis is untouched, and when it joins its
	 * ids after grouping, which selects no id column. Safe for every query
	 * shape because the view is `SELECT t.*` plus the id columns — anything
	 * valid against the table is valid against the view.
	 *
	 * The name is the one this mark's own ensureColumns call resolved to, held
	 * here and never asked of the engine by table: a sibling mark that made no
	 * call, or another call, would be handed a relation it never awaited (it
	 * does not exist yet) or one without its columns. Two marks on one table
	 * where only one has a band axis is an ordinary chart, not a corner case:
	 * see /examples/brush-demo.
	 *
	 * Not used by #buildQueryForAggregates, which runs in Phase 1 setup from the
	 * raw config select before scales are ready, so it never names an id column.
	 */
	get #sourceTable(): string {
		return this.#identityView ?? this.#config.table;
	}

	#setIdentitySource(fields: string[], view: string | null): void {
		this.#identityFields = new Set(fields);
		this.#identityView = view;
	}
	/**
	 * Every channel of this mark carrying category ids, and its dim — null until
	 * identity setup, and again after a reset. Set only through #setIdentity,
	 * which mirrors it onto #transformConfig for the transforms.
	 *
	 * Reactive because the query parts depend on it and it arrives after the
	 * first build. Without that the FIRST query is built without it: no ORDER BY,
	 * so its rows come back in whatever order the aggregation produced, and the
	 * next query — built with it — in id order. Two results in two orders is
	 * precisely the misalignment the ordering exists to prevent.
	 */
	#identity: Record<string, ChannelIdentity> | null = $state.raw(null);

	// --- Query State (reactive — feed #resolvedQueryParts $derived) ---
	#fieldStats = $state<Record<string, { column: string; min: number; max: number }> | null>(null);
	#schema = $state<Map<string, ColumnSchema> | null>(null);
	#adaptiveBinRung: AdaptiveBinRung | null = null;
	/** Whether the first bins are planned at the chart's view (`replacesPredecessor`). */
	#seedsBinView = true;
	/** Scrubbable topN param when this mark carries a topN transform (tracked for SQL re-query). */
	#topNParam: ParamDescriptor | null = null;
	/** Memoized topN.n value so edits to unrelated params on the same mark never re-query SQL. */
	#topNN = $derived.by(() => (this.#topNParam ? this.#topNParam.get() : undefined));
	/** Lazy viewport density signal, allocated only while a consumer asks (ensureDensity). */
	#densityHost = $state.raw<DensityHost | null>(null);
	/** Whether this lifecycle registered the mark's MarkParamSurface, to undo it on destroy. */
	#lodRegistered = false;
	/** The mark's `onMarkLOD`, told of the surface and of its going. */
	#onMarkLOD: ((surface: MarkParamSurface | null) => void) | null = null;

	// --- Engine Registration ---
	#handle = $state<MarkHandle | null>(null);

	// --- Resident rows ---
	//
	// A mark that draws its table's rows as they are binds the table's columns
	// on the GPU (TableColumns) and sends no row query. Whether it may is one
	// rule (rawRowPath). STATIC eligibility is everything but the selection:
	// the columns are held for as long as that holds, so a brush that filters
	// the mark (a query result while it does, until a mask replaces that)
	// returns to columns still on the GPU when it clears.

	/** The mark says whether it can draw resident rows at all; null: it cannot. */
	#residentAllowed: (() => boolean) | null = null;
	/** Whether a rebin changes the value axis's unit (distribution-axis.ts): fixed for the config. */
	#rebinChangesUnit = false;
	/** Its columns are drawn one an entity only (`residentAs`). */
	#entitiesOnly = false;
	/** The most entities it draws (entitiesAtMost): its slot join reads no row past them. */
	#entitiesAtMost: number | undefined = undefined;

	/**
	 * Whether the mark may draw its columns, the selection aside: eligible
	 * (rawRowPath), and for one drawn one an entity only, not known to draw
	 * its rows. Its columns are held either way, so a filter back to one
	 * period is drawn from them at once.
	 */
	get #mayDrawColumns(): boolean {
		if (this.#columns.path?.ok !== true) return false;
		return !this.#entitiesOnly || this.#entityRows.state !== 'rows';
	}
	/** The table's rowid check, asked in setup. */
	#tableRows = $state.raw<TableRows | null>(null);
	/** The table's columns the mark holds on the GPU, and whether it may (rawRowPath). */
	readonly #columns: ResidentColumns;
	/** Moves when the columns become what is drawn: a result's stand-in. */
	#residentVersion = $state(0);
	/** The versions of handles let go, so `dataVersion` only grows. */
	#versionBase = $state(0);
	/** The refusal last written at debug level. */
	#residentRefusalDebugged: string | null = null;
	/** The columns `#residentVersion` last moved for. */
	#residentShownFor: HeldColumns | null = null;

	/** Whether either axis is of categories. */
	get #onBandAxis(): boolean {
		return isCategoricalType(this.#scaleTypeOf('x')) || isCategoricalType(this.#scaleTypeOf('y'));
	}

	/**
	 * What each resident channel holds, or the reason one cannot be resident;
	 * null before setup. Read off the SEMANTIC select: a categorical channel
	 * is its dim's id, joined in rowid order, where the query would select the
	 * identity view's id column.
	 */
	#residentSpecs: Record<string, TableColumnSpec> | string | null = $derived.by(() => {
		if (!this.#residentAllowed?.()) return 'its mark does not draw resident rows';
		// One an entity it is not drawn on a band axis (EntityRows): held for nothing.
		if (this.#entitiesOnly && this.#onBandAxis) return ON_BAND_AXIS;
		const select = this.#resolvedSelect;
		const schema = this.#schema;
		if (!this.setupComplete || !select || !schema) return null;
		// What the mark draws from its rows: its position, then a colour and a
		// radius when it has them, and the chart's facet. A categorical one is
		// its dim's id, read off the field as the mark was given it.
		// A time axis's channel counts from an origin near the view, as the
		// mark's query does (#inlineTimeOffsets): t0 and the query origin, in
		// epoch seconds. Before t0 has landed the specs wait, not refuse.
		const from = { x: this.#residentFrom('x'), y: this.#residentFrom('y') };
		if (from.x === null || from.y === null) return null;
		const channels: ResidentChannel[] = [
			positionChannel('x', {
				scaleType: this.actualXScaleType,
				field: this.#config.select.x,
				selected: select.x,
				from: from.x
			}),
			positionChannel('y', {
				scaleType: this.actualYScaleType,
				field: this.#config.select.y,
				selected: select.y,
				from: from.y
			})
		];
		const colorChannel = this.#roles.color;
		if (select[colorChannel] != null) {
			channels.push(
				this.#colorScaleState?.isOrdinal
					? { channel: colorChannel, kind: 'id', source: this.#config.select[colorChannel] }
					: { channel: colorChannel, kind: 'number', source: select[colorChannel] }
			);
		}
		const sizeChannel = this.#roles.size;
		if (select[sizeChannel] != null) {
			channels.push({ channel: sizeChannel, kind: 'number', source: select[sizeChannel] });
		}
		const groupChannel = this.#config.groupChannel;
		if (groupChannel && select[groupChannel] != null) {
			channels.push({
				channel: groupChannel,
				kind: 'id',
				source: this.#config.select[groupChannel]
			});
		}
		if (this.#chartContext.fx) {
			channels.push({ channel: '__facet', kind: 'id', source: this.#chartContext.fx });
		}
		const slots = this.#entityRows.slotSource;
		if (slots !== null) channels.push({ channel: SLOT_CHANNEL, kind: 'slot', source: slots });
		return residentSpecs(channels, schema, this.#residentIdentity);
	});

	/**
	 * What a resident column on `axis` counts from, in epoch seconds: on a time
	 * axis its origin t0 and the mark's query origin (#ownTimeOrigin), as the
	 * query counts the axis's channels; null while the axis has no t0 yet;
	 * undefined on any other axis (no origin: a temporal axis without one is
	 * refused by residentSpecs, as the query would not offset it either).
	 */
	#residentFrom(axis: 'x' | 'y'): number | null | undefined {
		if (this.#scaleTypeOf(axis) !== 'time') return undefined;
		const t0 = this.#timeOrigin(axis);
		if (t0 === null) return null;
		return t0 + (this.#ownTimeOrigin(axis) ?? 0);
	}

	/**
	 * A field's identity over this mark's table, for a resident id column:
	 * only a field this mark asked a dim for. Reads `#identity`, which is set
	 * when `#identityFields` is filled, so whoever asks follows identity setup
	 * (and its reset) whatever else they read.
	 */
	#residentIdentity = (key: string): { keySql: string; dim: string } | null => {
		void this.#identity;
		const keySql = this.#queryEngine.identitySqlFor(key);
		if (!this.#identityFields.has(key) || keySql == null) return null;
		return { keySql, dim: this.#queryEngine.dimTableFor(key) };
	};

	/**
	 * The mark's resident rows as its renderer reads them, from the columns
	 * held: by what each is to a dot, whatever its channel is named.
	 */
	#residentRows: ResidentRows | null = $derived.by(() => {
		const held = this.#columns.held;
		if (!held) return null;
		const columns = held.columns;
		return {
			rows: held.rows,
			columns: {
				x: columns.x,
				y: columns.y,
				fill: columns[this.#roles.color],
				r: columns[this.#roles.size],
				group: this.#config.groupChannel ? columns[this.#config.groupChannel] : undefined,
				facet: columns.__facet
			}
		};
	});

	// --- The selection, for resident rows ---
	//
	// A clause that filters the mark reaches its resident rows as a MASK
	// (SelectionMask): the mark stays on its columns.

	/** Whether `column` is a number in the mark's table (a stable function, for the mask's walk). */
	#isNumericColumn = (column: string): boolean => this.#schema?.get(column)?.jsType === 'number';

	/** Whether the mark is drawn as one dot an entity (`by`), and of what. */
	readonly #entityRows: EntityRows;
	/** What its entities are drawn from, beside its columns; null while its rows are. */
	get entities(): EntityDraw | null {
		return this.#entityRows.draw;
	}
	/** Whether that is not known yet: what is drawn stays. */
	get entitiesPending(): boolean {
		return !this.setupComplete || this.#entityRows.state === 'pending';
	}

	/** The mask the selection, and the mark's own filter, reach its resident rows by. */
	readonly #selectionMask: SelectionMask;

	/**
	 * The mark's own rows, as one predicate over its table: its `filter()`
	 * transforms and `nulls="drop"`, ANDed. null: every row is its own. It is
	 * a clause of every mask the mark is under, with the SQL in the key: read
	 * once a table version, kept while selections come and go, and shared by
	 * marks with the same filter.
	 */
	#ownPredicate: string | null = $derived.by(() => {
		const terms: string[] = [];
		for (const transform of this.#config.transforms ?? []) {
			if (transform.type === 'filter') terms.push(`(${String(transform.spec?.condition)})`);
		}
		for (const drop of this.#rawNullFilters(this.#config.select)) terms.push(`(${String(drop)})`);
		return terms.length ? terms.join(' AND ') : null;
	});

	/** Ask for a frame of the mark's charts: the frame is where a mask is computed. */
	#invalidateCharts = (): void => {
		const gpu = this.#chartContext.gpuCoordinator;
		if (!gpu) return;
		const cells = this.#chartContext.facetChartIds;
		if (cells?.length) for (let i = 0; i < cells.length; i++) gpu.invalidateChart(cells[i]);
		else gpu.invalidateChart(this.#chartContext.chartId);
	};

	/**
	 * The mask to draw the resident rows under, or null: nothing filters the
	 * mark, or a clause has just begun to and its bits are not computed yet
	 * (the rows are then drawn as they were).
	 */
	residentMask: TableMask | null = $derived.by(() =>
		this.#selectionMask.masked && this.resident ? this.#selectionMask.drawn : null
	);

	/**
	 * Why this mark draws from a query result and not from its table's
	 * resident columns, or null: it draws from them, or is not set up yet. A
	 * mark that is a result on purpose (an aggregate, a band axis) has a
	 * reason too; nothing prints it.
	 */
	get #residentRefusal(): string | null {
		const path = this.#columns.path;
		if (!path) return null;
		if (path.ok === false) return path.why;
		const error = this.#selectionMask.error;
		return error ? `its mask could not be read: ${error}` : null;
	}

	/**
	 * The table's columns to draw from, or null: the mark draws from `data`.
	 * Columns are drawn while no result is held: at rest, and from a clause
	 * starting to filter the mark until its first result arrives. A mark
	 * filtered from the start waits for that result: its unfiltered rows were
	 * never what it shows.
	 */
	resident: ResidentRows | null = $derived.by(() => {
		// Eligibility first: a mark that is not eligible reads nothing else.
		if (!this.#mayDrawColumns) return null;
		const resident = this.#residentRows;
		if (!resident) return null;
		const handle = this.#handle;
		return drawsColumns(
			this.#drawnSourceState(
				true,
				handle !== null,
				!!handle?.arrowTable,
				this.#residentVersion > 0,
				true
			)
		)
			? resident
			: null;
	});

	/**
	 * The facts `resident` and the registration effect both decide from
	 * (drawn-source.ts). The mask's and the columns' are read here, reactively;
	 * the handle's and whether the columns were ever shown are the caller's,
	 * which decides whether it tracks them.
	 *
	 * `unmaskedBits`: whether bits on the GPU count for a mark that is not
	 * masked (its mask could not be read, and one from before is still held).
	 * `resident` asks so. The registration effect does not, and so reads the
	 * mask only while the mark is under one: unmasked it may be registered,
	 * and a run of that effect registers it again.
	 */
	#drawnSourceState(
		eligible: boolean,
		hasHandle: boolean,
		hasResult: boolean,
		shownOnce: boolean,
		unmaskedBits: boolean
	): DrawnSourceState {
		const masked = eligible && this.#selectionMask.masked;
		return {
			eligible,
			landed: eligible && this.#columns.landed,
			hasHandle,
			hasResult,
			shownOnce,
			ownFilter: this.#ownPredicate !== null,
			filtered: eligible && this.#selectionMask.mode === 'mask',
			masked,
			maskReady: masked && this.#selectionMask.ready,
			maskDrawn: (masked || unmaskedBits) && this.#selectionMask.drawn !== null
		};
	}

	/**
	 * Whether the resident rows are drawn culled: only those each cell of the
	 * plot keeps (DotsDriver). Many rows (`GPUCoordinator.cullFrom`), and not
	 * faceted: a faceted mark's facet is an attribute of its instance, which
	 * a culled draw no longer reads in row order. A mark that does not cull
	 * ignores it.
	 */
	culled: boolean = $derived.by(() => {
		const resident = this.resident;
		const gpu = this.#chartContext.gpuCoordinator;
		return !!resident && !!gpu && !this.#chartContext.fx && resident.rows >= gpu.cullFrom;
	});

	// --- Semantic select ($derived — recomputes on bin/config changes) ---
	//
	// Channel expressions with their *meaning* resolved — an AutoBinNode becomes a
	// concrete bin expression, a RollingAvgNode becomes a window function — but not
	// yet encoded for the GPU.
	//
	// Split out of #resolvedQueryParts: this selects category *values*, so it sees
	// resolved bins but not #inlineIdentityColumns below, which swaps a categorical
	// channel for its dim's id column.
	#resolvedSelect: Record<string, unknown> | null = $derived.by(() => {
		if (!this.setupComplete) return null;

		const resolvedSelect = { ...this.#config.select };

		// Resolve AutoBinNodes — reads #fieldStats ($state), the bins' last re-bin view ($state),
		// binStepMultiplier (reactive on chartContext)
		if (this.#bins.size > 0 && this.#fieldStats) {
			for (const [ch, value] of Object.entries(resolvedSelect)) {
				if (isBinExpression(value)) resolvedSelect[ch] = this.#bins.resolve(ch, value);
			}
			// kde()'s linear binning: its spill sums for the bins as resolved.
			if (this.#kdeSpill) {
				Object.assign(resolvedSelect, kdeSpillSelect(this.#kdeSpill, this.#bins.padding()));
			}
			if (this.#kdeSquares) Object.assign(resolvedSelect, this.#kdeSquares);
		}
		// What a tooltip shows of a picked row, in full.
		if (this.#config.picked === true && this.#reactiveConfig.tooltip !== false) {
			Object.assign(
				resolvedSelect,
				exactMeasures(this.#config.select, this.#config.transforms ?? [])
			);
		}

		// Identity setup changes what this resolves to downstream; see the field.
		void this.#identity;
		for (const [ch, value] of Object.entries(resolvedSelect)) {
			if (isRollingAvgExpression(value)) {
				if (this.#config.passiveScales) {
					resolvedSelect[ch] = value.resolve();
				} else {
					const w =
						this.#chartContext.config?.getParam?.(
							this.#markId,
							'rollingAvg.window',
							value.windowSize
						) ?? value.windowSize;
					const m = (this.#chartContext.config?.getParam?.(
						this.#markId,
						'rollingAvg.mode',
						value.mode
					) ?? value.mode) as SmoothMode;
					resolvedSelect[ch] = value.resolve(w, m);
				}
			}
		}

		return resolvedSelect;
	});

	/**
	 * What a padded row holds (MarkConfig.gaps, absentSeriesGap): a gap for a
	 * positional measure with no value over no rows (a median, not a count), and
	 * on a path nothing for the absent series when it is empty. A bar's length
	 * from 0 stays 0, and shrinks (rowGapChannels); so does every measure under
	 * a SQL stack, which sums the rows of a bin.
	 */
	#padding(config: MarkLifecycleV2Config): Pick<MarkConfig, 'gaps' | 'absentSeriesGap'> {
		const stacked = (config.transforms ?? []).some(
			(transform) => transform.type === 'stack' && transform.stage === 'sql'
		);
		if (stacked) return {};
		if (!config._rowLayouts) {
			const gaps = rowGapChannels(config.select);
			return gaps.length > 0 ? { gaps } : {};
		}
		return { gaps: pathGapChannels(config.select), absentSeriesGap: true };
	}

	/**
	 * The series a path mark's topN ranks (MarkConfig.rankedSeries): its series
	 * channel, on a line or an area with a topN. Null otherwise, and for a bar,
	 * whose topN ranks its band.
	 */
	#rankedSeries(config: MarkLifecycleV2Config): string | null {
		if (!config._rowLayouts) return null;
		if (!(config.transforms ?? []).some((transform) => transform.type === 'topN')) return null;
		return config._orderConfig?.seriesChannel ?? null;
	}

	// --- Structural query parts ($derived — recomputes on bin/scale/config changes) ---
	#resolvedQueryParts: QueryParts | null = $derived.by(() => {
		const semanticSelect = this.#resolvedSelect;
		if (!semanticSelect) return null;

		// Copy before the inline helpers below, which mutate in place — #resolvedSelect
		// must not carry GPU encodings.
		const resolvedSelect = { ...semanticSelect };

		// Capture passthrough channels BEFORE inline wrappings mutate the select.
		// String values and plain ColumnRefNodes are 1:1 with their source column;
		// preagg uses this to fold redundant window col refs into channel aliases.
		const passthroughChannels = new Map<string, string>();
		for (const [ch, val] of Object.entries(resolvedSelect)) {
			if (typeof val === 'string') {
				passthroughChannels.set(ch, val);
			} else if (isNode(val) && isColumnRef(val) && !isColumnParam(val)) {
				passthroughChannels.set(ch, (val as { column: string }).column);
			}
		}

		// Inline CASE expressions — reads scale states reactively
		const { keys: categoricalKeys, joins: idJoins } = this.#inlineIdentityColumns(resolvedSelect);
		const { exact: timeChannels, origins: timeOrigins } = this.#inlineTimeOffsets(resolvedSelect);
		// The entity last: a key with no channel of its own, its slot joined to
		// the groups as a category's id is.
		const { slots } = this.#entityRows;
		const { by } = this.#config;
		if (by && slots !== null) {
			const below = this.#entitiesAtMost;
			idJoins.push({ channel: ENTITY_CHANNEL, dim: slots, ...(below !== undefined && { below }) });
		}

		const parts = buildQueryParts(
			by && this.#entityRows.grouped ? groupedByEntity(resolvedSelect, by) : resolvedSelect,
			this.#config._orderConfig ?? null,
			this.#transformCompiler.hasSQLTransforms(),
			passthroughChannels
		);
		// The columns the mark bins, for a window that orders by one: read off
		// the select as it was given, where a bin is still a bin() node.
		const binColumns = binColumnsOf(this.#config.select);
		if (binColumns.size > 0) parts.binColumns = binColumns;
		if (timeChannels.size > 0) parts.timeChannels = timeChannels;
		if (timeOrigins.x !== undefined || timeOrigins.y !== undefined) parts.timeOrigins = timeOrigins;
		if (categoricalKeys.size > 0) parts.categoricalKeys = categoricalKeys;
		if (idJoins.length > 0) parts.idJoins = idJoins;
		const nullDrops = this.#nullDrops(semanticSelect, categoricalKeys);
		if (nullDrops.length > 0) parts.nullDrops = nullDrops;
		parts.bins = this.#bins.padding();
		// Once per parts, not per result: each result compares it (Bins.takeBinStep).
		parts.binKey = binSpecKey(parts.bins);

		return parts;
	});

	/**
	 * The mark's categorical channels, each with the source expression it draws:
	 * a band axis, an ordinal colour, a separate series, and the facet
	 * (`__facet`, from the chart's fx). What `nulls="drop"` filters.
	 */
	#categoricalChannels(select: Record<string, unknown>): [channel: string, source: unknown][] {
		const out: [string, unknown][] = [];
		for (const channel of this.#categoricalChannelNames()) {
			out.push([channel, channelSource(channel, this.#roles, select, this.#chartContext.fx)]);
		}
		// Only row-level values: an aggregate or a window has no NULL category
		// to drop.
		return out.filter(
			([, source]) => source != null && typeof source !== 'number' && !isComputedChannel(source)
		);
	}

	/**
	 * The channels that carry categories now (categoricalChannels): by the
	 * chart's resolved scale types, its colour scale and its facet. Reactive
	 * reads, from whoever calls it.
	 */
	#categoricalChannelNames(): string[] {
		return categoricalChannels(this.#roles, {
			xScaleType: this.actualXScaleType,
			yScaleType: this.actualYScaleType,
			ordinalColor: !!this.#colorScaleState?.isOrdinal,
			continuousColor: !!this.#colorScaleState && !this.#colorScaleState.isOrdinal,
			faceted: !!this.#chartContext.fx
		});
	}

	/**
	 * `nulls="drop"`, by channel (see QueryParts.nullDrops). A channel whose
	 * rows hold its dim's ids drops the NULL category's id; one still carrying
	 * its raw value (identity not landed yet) drops SQL NULL. By `ids`, what
	 * #inlineIdentityColumns says of this same select, so the two cannot
	 * disagree. (A channel whose id is joined after grouping is filtered as a
	 * raw value on the base scan, which nullDropPredicates knows.)
	 */
	#nullDrops(semantic: Record<string, unknown>, ids: ReadonlyMap<string, string>): NullDrop[] {
		if (this.#reactiveConfig.nulls !== 'drop') return [];
		const drops: NullDrop[] = [];
		for (const [channel] of this.#categoricalChannels(semantic)) {
			const key = ids.get(channel);
			// The facet and the series ids are in the select only once they
			// have an identity.
			if ((channel === FACET_CHANNEL || channel === SERIES_CHANNEL) && key === undefined) continue;
			const nullId = key !== undefined ? this.#queryEngine.identityFor(key).nullId : null;
			drops.push({ channel, nullId });
		}
		return drops;
	}

	/**
	 * `nulls="drop"` for a query over the RAW select (no id columns, no
	 * `__facet`): `<source> IS NOT NULL` per categorical channel, the facet's
	 * on the chart's fx. Passed as that query's filter.
	 */
	#rawNullFilters(select: Record<string, unknown>): unknown[] {
		if (this.#reactiveConfig.nulls !== 'drop') return [];
		return this.#categoricalChannels(select).map(([, source]) =>
			isNotNull((typeof source === 'string' ? sqlColumn(source) : source) as ExprValue)
		);
	}

	// --- Domain State ---
	#channelsNeedingDataDomain: Set<string> = new Set();
	#dataDerivedDomainsSet = $state(false);
	/** The last result and data a JS transform's parameter change was compared with (see the effect). */
	#jsSeen: { dv: number; data: DataAccessor } | null = null;
	/** JS transform parameter changes, counted: each is new values on the same result. */
	#reparams = $state(0);
	/** kde()'s linear binning: the value channels its spill sums are of, and their weight; or null. */
	#kdeSpill: KdeSpill | null = null;
	/** The squared weights a kde() over a sum(w) works its bandwidth out from; or null. */
	#kdeSquares: Record<string, ExprNode> | null = null;
	/** A Shift+scroll step wrote a param (createKdeParams' onScrub): its change lands at once. */
	#scrubPending = false;
	/** The rows version a Shift+scroll step's change made, which lands without a morph; or -1. */
	#scrubLands = -1;
	/** The data version a param last changed the values in: a catch-up result lands only untouched. */
	#reparamDv = -1;
	/**
	 * The version of the rows the mark draws: a new result, or new values on
	 * the same one from a JS transform's parameter. Zero before a result. The
	 * changes ride below the result's version: 2^20 of them a result is more
	 * than a scrub makes.
	 */
	#rowsVersion: number = $derived(
		this.dataVersion === 0 ? 0 : this.dataVersion * 2 ** 20 + this.#reparams
	);
	#globalAggregatesSet = $state(false);
	#skipDomainUpdateForAxis: string | null = null;
	#lastBandDomainDataVersion: number | null = null;
	/**
	 * Whether this mark's band axis is decided by its query results rather than
	 * by the dim: topN decides membership, and `sort` decides order through the
	 * rank column. Sticky once set, so a mark whose sort is later removed still
	 * re-registers from its data and withdraws the ranking it had claimed.
	 */
	#bandDomainFromData = false;

	/**
	 * The sort that ranks this mark's band axis, or null.
	 *
	 * An explicit `domain` on the same axis wins outright, as it did when sort
	 * was a sidecar: the ranking is not computed and the axis is not taken from
	 * the data, so the listed categories are shown in the listed order.
	 */
	get #rankingSort(): NormalizedSortConfig {
		const given = this.#reactiveConfig.sort ?? null;
		if (!given || this.#reactiveConfig.domain?.[given.axis]?.length) {
			if (this.#unresolvedSortWarned !== null) {
				this.#unresolvedSortWarned = null;
				queueMicrotask(() => this.#resolve('sort'));
			}
			return null;
		}
		// A column name becomes the channel that reads it: the rank transform
		// reads the query's channel aliases.
		const fieldMap = this.channelFieldMap;
		const categorical = new Set(this.#categoricalChannels(this.#config.select).map(([ch]) => ch));
		const { sort, problem } = resolveSortChannel(given, fieldMap, categorical);
		if (problem && this.#unresolvedSortWarned !== given.channel) {
			this.#unresolvedSortWarned = given.channel;
			const why =
				problem === 'categorical'
					? 'is read only by a categorical channel, which has no values to sort by'
					: 'is neither a channel nor a column of this mark';
			const message =
				`is not sorted on ${given.axis}: sort "${given.channel}" ${why} ` +
				`(channels: ${Object.keys(fieldMap).join(', ')}).`;
			// Later, not now: this getter is read inside deriveds, which may not
			// write state.
			queueMicrotask(() => this.#report('sort', 'warning', message));
		} else if (!problem && this.#unresolvedSortWarned !== null) {
			this.#unresolvedSortWarned = null;
			queueMicrotask(() => this.#resolve('sort'));
		}
		return sort;
	}

	/** The unresolved sort name last reported, so a getter read often reports once. */
	#unresolvedSortWarned: string | null = null;

	// --- Tooltip ---
	/** The copy of the mark's rows a hover looks up: when it is written, ready and dropped. */
	readonly #tooltipTable: TooltipTable;

	// --- fitDomain ---
	/** The mark's fit: when one is asked for, and whether it lands. */
	readonly #fit: FitDomain;
	/** A driving view in the bins' units, reused (#fitFromResult). */
	#fitViewScratch: [number, number] = [0, 0];

	// --- Cleanup ---
	#destroyed = false;

	constructor(
		config: MarkLifecycleV2Config,
		reactiveConfig: ReactiveConfig,
		queryEngine: QueryEngine,
		chartContext: ChartContext,
		markId: string,
		filterGroup: FilterGroup,
		options?: {
			onMarkLOD?: ((surface: MarkParamSurface | null) => void) | null;
			/** The mark's own params, beside its recipes' (cached array reference). */
			params?: (() => readonly ParamDescriptor[]) | null;
			/** Optional non-reactive diagnostics contributed by the mark (e.g. dotRadius). */
			diagnostics?: (() => Partial<MarkLODDiagnostics>) | null;
			/**
			 * Whether the mark can draw its table's rows from resident columns
			 * (`resident`), as far as the mark itself knows: its renderer binds
			 * them, and no channel needs the rows in JS. A getter, read reactively.
			 */
			residentRows?: (() => boolean) | null;
			/**
			 * What the resident columns are drawn as: `rows`, each a mark's row
			 * (default); or `entities`, one an entity (`by`) only. A mark whose
			 * renderer cannot draw a table's rows (no mask, no culling: labels)
			 * draws its columns only while its rows are one an entity, and its
			 * query result otherwise. Fixed for the lifecycle's life.
			 */
			residentAs?: 'rows' | 'entities';
			/** The most entities the mark draws, where fewer than every one (EntityRowsHost.atMost). */
			entitiesAtMost?: number;
			/**
			 * The mark draws its query's result by entity though it does not
			 * aggregate (EntityRowsHost.queried): labels whose text is not the
			 * entity. Its rows carry their slot.
			 */
			entitiesFromResult?: boolean;
		}
	) {
		this.#residentAllowed = options?.residentRows ?? null;
		this.#entitiesOnly = options?.residentAs === 'entities';
		// A distribution's value axis: no zoom, zero in its domain (distribution-axis.ts).
		config = withDistributionAxis(config);
		this.#config = config;
		this.#roles = channelRoles(config);
		this.#rebinChangesUnit = rebinChangesUnit(config.select, config.transforms ?? []);
		this.#others = new OtherClaims(markId, queryEngine);
		this.#reactiveConfig = reactiveConfig;
		this.#queryEngine = queryEngine;
		this.#chartContext = chartContext;
		this.#markId = markId;
		this.#filterGroup = filterGroup;
		this.#columns = new ResidentColumns({
			markId,
			table: config.table,
			specs: () => this.#residentSpecs,
			tableRows: () => this.#tableRows,
			queryShape: () => {
				const parts = this.#resolvedQueryParts;
				return parts
					? {
							aggregated: parts.hasAggregates,
							grouped: parts.groupKeys != null,
							windowed: parts.hasWindowAggregates
						}
					: null;
			},
			queryFacts: () => ({
				// The author's transforms and a ranking sort. Not the compiler's own
				// count: every mark is given a dense() that pads a GROUPED result
				// and leaves a query with no group keys as it is.
				// A filter() is not one of them: it makes no row and moves none, and
				// reaches the rows as a mask (#ownPredicate).
				sqlTransforms:
					(this.#config.transforms ?? []).some((t) => t.stage === 'sql' && t.type !== 'filter') ||
					!!this.#rankingSort,
				jsTransforms: this.#transformCompiler.hasJSTransforms(),
				limited: this.#reactiveConfig.limit != null
			}),
			queryEngine,
			gpu: () => chartContext.gpuCoordinator
		});
		this.#selectionMask = new SelectionMask({
			table: config.table,
			eligible: () => this.#columns.path?.ok === true,
			rows: () => {
				const path = this.#columns.path;
				return path?.ok === true ? path.rows : null;
			},
			columnsKey: () => this.#columns.key,
			ownPredicate: () => this.#ownPredicate,
			filterGroup,
			route: () => this.#route,
			isNumericColumn: this.#isNumericColumn,
			isIntegerColumn: this.#isIntegerColumn,
			queryEngine,
			gpu: () => chartContext.gpuCoordinator,
			invalidate: this.#invalidateCharts
		});

		this.#entityRows = new EntityRows({
			markId,
			table: config.table,
			by: config.by ?? null,
			faceted: () => !!chartContext.fx,
			path: () => {
				// An entity travels between its rows' places, and one between two
				// categories is none: its rows are drawn, each a dot.
				if (this.#onBandAxis) return { ok: false, why: ON_BAND_AXIS };
				const path = this.#columns.path;
				const error = this.#selectionMask.error;
				return path?.ok && error ? { ok: false, why: error } : path;
			},
			resident: () => {
				// One drawn one an entity only: the columns held, landed. Whether
				// they are drawn follows from this (#mayDrawColumns), not before it.
				if (this.#entitiesOnly) {
					const held = this.#columns.landed ? this.#columns.held : null;
					return held ? { rows: held.rows, slots: held.columns[SLOT_CHANNEL] } : null;
				}
				const { resident } = this;
				return resident
					? { rows: resident.rows, slots: this.#columns.held?.columns[SLOT_CHANNEL] }
					: null;
			},
			masked: () => this.#selectionMask.masked,
			mask: () => this.#selectionMask.current,
			filterGroup,
			route: () => this.#route,
			keys:
				config.by && Object.values(config.select).some((v) => channelExprKind(v) === 'aggregate')
					? keysBesideEntity(config.select, config.by)
					: null,
			// Drawn from its result without grouping, its slot is joined per row:
			// no aggregate is needed, only no window and no having().
			joins: () =>
				options?.entitiesFromResult
					? joinsIdsToRows(this.#config.select, this.#transformCompiler.hasHaving())
					: this.#joinsIdsAfterGrouping(),
			blocked: () => {
				if (this.#onBandAxis) return ON_BAND_AXIS;
				const makesRows = (config.transforms ?? []).some((t) => t.type !== 'filter');
				return makesRows ? 'a transform makes or moves its rows' : null;
			},
			result: () => this.data?.length ?? null,
			isColumn: (column) => this.#schema?.has(column) ?? false,
			isIntegerColumn: this.#isIntegerColumn,
			queryEngine,
			report: (message) =>
				message === null ? this.#resolve('by') : this.#report('by', 'warning', message),
			atMost: options?.entitiesAtMost,
			queried: options?.entitiesFromResult ?? false
		});
		this.#entitiesAtMost = options?.entitiesAtMost;

		// The chart's entrance waits for this mark's first data, unless the
		// author has said not to (a mark known to be slow). Held by mark id, so
		// a lifecycle rebuilt for the same mark holds the same hold. Released on
		// first data, on failure, or when the mark unmounts.
		this.#entranceGate = chartContext.config?.entrance ?? null;
		if (config.table && untrack(() => reactiveConfig.holdsEntrance) !== false) {
			this.#entranceGate?.hold(markId);
		}

		// Transform compiler
		// Shared by SQL transforms (query assembly) and JS transforms (data stage).
		// Built once: markType/select/constants are all structural config.
		// kde()'s linear binning, from what the mark was given (kde-spill.ts).
		this.#kdeSpill = kdeSpillOf(config.select, config.transforms ?? []);
		this.#kdeSquares = kdeSquaresOf(config.select, config.transforms ?? []);
		this.#transformConfig = {
			markType: config.markType,
			table: config.table,
			x: this.#getFieldName('x'),
			y: this.#getFieldName('y'),
			fill: this.#getFieldName('fill'),
			...this.#padding(config),
			rankedSeries: this.#rankedSeries(config),
			series: config._orderConfig?.seriesChannel ?? null,
			group: config.groupChannel ?? null,
			...(config.bandSpread && { bandSpread: config.bandSpread }),
			seriesCombined: combinesSeries(config.transforms ?? []),
			...(this.#kdeSpill && { binSpill: this.#kdeSpill.channels }),
			path: !!config._rowLayouts,
			getParam: <T extends number | string>(paramId: string, base: T): T =>
				chartContext.config?.getParam?.(markId, paramId, base) ?? base
		};
		// A getter: transforms read it when they build their SQL, by when the
		// chart has resolved its scales.
		Object.defineProperty(this.#transformConfig, 'valueAxis', {
			get: () => this.#valueAxis,
			enumerable: true
		});
		// The fill's pinned order as dim ids, for a stack (MarkConfig.seriesOrder):
		// read when the query is assembled, by when identity has landed.
		Object.defineProperty(this.#transformConfig, 'seriesOrder', {
			get: () => this.#colorScaleState?.pinnedIds ?? null,
			enumerable: true
		});
		// `dense()` is added here rather than in each of the twelve mark components
		// that assemble transform lists, and it is added unconditionally: it
		// refuses itself at apply time unless the mark has exactly one dimmed
		// categorical axis that is also a GROUP BY key. That keeps the condition
		// in one place, next to the reason for it, instead of spread across the
		// callers that would each have to re-derive it.
		//
		// `dense: false` on the mark opts out.
		//
		// `rank()` likewise: the `sort` prop is a ranking the query publishes as
		// a column, read through a getter so a changed sort re-queries rather
		// than rebuilding. With no sort it passes the query through.
		//
		// `fitExtent()` last: a band-driven fit's extent as two columns of the
		// mark's own result (#fitExtentChannels), so the fit sends no query and
		// reads one value. With no such fit it passes the query through.
		this.#transformCompiler = new TransformCompiler(
			withLaneCode(
				withFitExtent(
					withRanking(
						withDenseCategories(config.transforms || [], config.dense !== false),
						() => this.#rankingSort
					),
					() => this.#fitExtentChannels()
				),
				!!config.bandSpread
			),
			this.#transformConfig
		);
		this.#constantEnds = constantEnds(
			config.constants,
			this.#transformCompiler.hasStackTransform()
		);

		this.#bins = new Bins({
			select: config.select,
			path: !!config._rowLayouts,
			passiveScales: !!config.passiveScales,
			fieldStats: () => this.#fieldStats,
			scaleTypeOf: (axis) => this.#scaleTypeOf(axis),
			timeOrigin: (axis) => this.#timeOrigin(axis),
			stepMultiplier: () => chartContext.binStepMultiplier,
			identity: () => this.#identity,
			handle: () => this.#handle,
			parts: () => this.#resolvedQueryParts,
			data: () => this.data,
			dataVersion: () => this.dataVersion,
			rowLayout: () => this.rowLayout,
			grid: () => this.#resultGrid,
			hasJSTransforms: () => this.#transformCompiler.hasJSTransforms(),
			needsWholeExtent: () => this.#transformCompiler.needsWholeExtent(),
			fit: () => this.#reactiveConfig.fitDomain,
			domainsSet: () => this.#dataDerivedDomainsSet,
			// Seed initial bins from an already-ready scale view (e.g. replacing a
			// zoomed-in scatter with a binned heatmap) so the first query resolves at
			// the current zoom level without flashing coarse bins mid-crossfade.
			initialView: (axis) => {
				const scale = axis === 'x' ? chartContext.xScaleState : chartContext.yScaleState;
				if (!scale?.ready || !('domain' in scale)) return null;
				const target = (scale as { domain?: { target?: unknown } }).domain?.target;
				if (
					!Array.isArray(target) ||
					typeof target[0] !== 'number' ||
					typeof target[1] !== 'number' ||
					!isFinite(target[0]) ||
					!isFinite(target[1]) ||
					target[0] >= target[1]
				) {
					return null;
				}
				return [target[0], target[1]];
			}
		});
		this.rebinSource = this.#bins.rebinSource;

		this.#fit = new FitDomain({
			markId,
			table: config.table,
			queryEngine,
			fit: () => this.#reactiveConfig.fitDomain,
			scaleOf: (axis) => this.#scaleOf(axis),
			visible: () => chartContext.visible ?? true,
			shownElsewhere: (scale) => chartContext.shownElsewhere(scale),
			dataVersion: () => this.dataVersion,
			domainsSet: () => this.#dataDerivedDomainsSet,
			catchUp: () => this.#handle?.resultCause === 'catchUp',
			readsCopy: () => this.#transformCompiler.hasJSTransforms(),
			copyReady: () => this.#tooltipTable.ready,
			fromResult: (fittedAxis, drivingDomain) => this.#fitFromResult(fittedAxis, drivingDomain),
			buildQuery: (fittedAxis, drivingDomain) =>
				this.#buildFitDomainQuery(fittedAxis, drivingDomain),
			place: this.#placeExtent,
			zeroBaseline: config.zeroBaseline,
			constantEnds: this.#constantEnds,
			failed: (message) => this.#report('fit', 'warning', message),
			fitted: () => this.#resolve('fit')
		});

		this.#tooltipTable = new TooltipTable({
			markId,
			queryEngine,
			wanted: () => this.#reactiveConfig.tooltip !== false || !!this.#reactiveConfig.fitDomain,
			// fitDomain on a mark with JS transforms reads the table to fit
			// (#buildFitDomainQuery), so that mark writes eagerly.
			eager: () => !!this.#reactiveConfig.fitDomain && this.#transformCompiler.hasJSTransforms(),
			readsTable: () =>
				this.#readsTable ||
				// Nor does a picked mark look one up; a fit may still read it.
				(this.picksRows &&
					!(this.#reactiveConfig.fitDomain && this.#transformCompiler.hasJSTransforms())),
			// Its rows' version: a JS transform's parameter rewrites them too.
			dataVersion: () => this.#rowsVersion,
			hasRows: () => !!(this.data?.length || this.resident?.rows),
			hovered: () => chartContext.hovered ?? true,
			gesturing: () => chartContext.gesturing ?? false,
			catchUp: () => this.#handle?.resultCause === 'catchUp',
			queriesInFlight: () => this.#handle?.queriesInFlight ?? 0,
			copy: (table) => this.#tooltipCopy(table),
			tipExtras: () => this.#getTipExtras(),
			// In the console only: see #log.
			log: (kind, message) => this.#log(kind, 'warning', message),
			logged: (kind) => void this.#said.delete(kind),
			extrasStatement: (table, tipExtras) => this.#tipExtrasStatement(table, tipExtras),
			written: () => {
				// The row under a still pointer was read from the old table: read it
				// again, so the tooltip and a click show the new data without a move.
				chartContext.tooltipManager?.refresh();
				this.#fit.onCopyWritten();
			}
		});

		this.otherRows = new OtherRows({
			queryEngine,
			filterGroup,
			markId,
			table: () => this.#handle?.arrowTable ?? null,
			dataVersion: () => this.dataVersion,
			identity: () => this.#identity,
			identityKey: (axis) => this.#identityKey(axis)?.key ?? null,
			filtered: () => this.#reactiveConfig.selectionResponse === 'filter',
			dims: () => dimsBySelection(this.#reactiveConfig.selectionResponse),
			plan: () => this.#splitPlan,
			colorKey: () => {
				const color = this.#colorScaleState;
				return color?.isOrdinal ? color.identityKey : null;
			},
			bandScaleKey: (axis) => {
				const band = this.#scaleOf(axis) as BandScaleState | null;
				return band?.identityKey ?? null;
			}
		});

		// AdaptiveBinRung for binned marks (watches viewport domain, triggers rebin).
		// For any mark with a bin() channel: the chart gives the coordinator, so no
		// mark has to ask for it. A path mark's bins are bounded so that it stays
		// padded (Bins).
		const gpuCoordinator = chartContext.gpuCoordinator ?? null;
		if (this.#bins.size > 0 && gpuCoordinator) {
			this.#adaptiveBinRung = new AdaptiveBinRung(gpuCoordinator, chartContext, {
				binAxes: this.#bins.axes,
				held: () => this.#bins.held,
				levelOf: (axis, lo, hi) => this.#bins.viewLevel(axis, lo, hi),
				binsDiffer: (axis, lo, hi) => this.#bins.binsDifferAt(axis, lo, hi),
				getData: () => this.data,
				binLabel: (axis, lo, hi) => this.#plannedBinsText(binIntervalText, axis, lo, hi),
				stepLabel: (axis, lo, hi) => this.#plannedBinsText(binStepText, axis, lo, hi),
				onViewport: (axis, target, drawn) => this.#bins.onViewport(axis, target, drawn),
				rebinCovers: (axis, target, drawn) => this.#bins.rebinCovers(axis, target, drawn),
				triggerReBin: (axis, domain) => this.#bins.rebinTo(axis, domain)
			});
		}

		// The mark's ONE param surface: what the palette, tooltips, and
		// Shift+scroll reach its params through. Recipe params (bins, topN,
		// standalone RollingAvgNode) are discovered automatically; passive
		// overlay marks register no surface so hovering/scrolling routes to
		// the base mark.
		const ownParams = options?.params ?? null;
		const ownDiagnostics = options?.diagnostics ?? null;
		const binParam = this.#adaptiveBinRung ? this.#adaptiveBinRung.param() : null;
		const topNTransform = !config.passiveScales
			? (this.#transformCompiler.sqlTransforms.find((t) => t.type === 'topN') ?? null)
			: null;
		const topNParam = topNTransform
			? createTopNParam({
					getBase: () => topNTransform.baseN?.() ?? (topNTransform.spec?.n as number) ?? 10,
					getMax: () => {
						const ch = this.#transformConfig.rankedSeries ?? (this.#valueAxis === 'x' ? 'y' : 'x');
						return this.#identity?.[ch]?.size ?? null;
					},
					includeOthers: Boolean(topNTransform.spec?.includeOthers),
					getParam: (id, base) => chartContext.config?.getParam?.(markId, id, base) ?? base,
					setParam: (id, value, base) => chartContext.config?.setParam?.(markId, id, value, base)
				})
			: null;
		this.#topNParam = topNParam;
		const rollingNode = !config.passiveScales
			? ((Object.values(config.select).find((v) => isRollingAvgExpression(v)) as
					| RollingAvgNode
					| undefined) ?? null)
			: null;
		const rollingParams = rollingNode
			? createRollingAvgParams({
					node: rollingNode,
					getParam: (id, base) => chartContext.config?.getParam?.(markId, id, base) ?? base,
					setParam: (id, value, base) => chartContext.config?.setParam?.(markId, id, value, base)
				})
			: [];

		const kdeTransform = !config.passiveScales
			? (this.#transformCompiler.jsTransforms.find(isKdeTransform) ?? null)
			: null;
		const kdeParams = kdeTransform
			? createKdeParams({
					getBaseAdjust: () => kdeTransform.kde.adjust(),
					getBaseCommon:
						kdeTransform.kde.stat === 'density'
							? () => kdeCommon(kdeTransform, this.#transformConfig.seriesCombined ?? false)
							: null,
					// What a Shift+scroll step changes lands at once (rowsLandFor).
					onScrub: () => {
						this.#scrubPending = true;
					},
					getParam: (id, base) => chartContext.config?.getParam?.(markId, id, base) ?? base,
					setParam: (id, value, base) => chartContext.config?.setParam?.(markId, id, value, base)
				})
			: [];

		if (
			!config.passiveScales &&
			(binParam ||
				topNParam ||
				rollingParams.length > 0 ||
				kdeParams.length > 0 ||
				ownParams ||
				options?.onMarkLOD)
		) {
			const binRung = this.#adaptiveBinRung;
			const recipeParams = recipeOrder({
				kde: kdeParams,
				bin: binParam,
				topN: topNParam,
				rolling: rollingParams
			});

			// Cache the merged descriptor list and first scrubbable param keyed on
			// `ownParams()` reference identity so wheel events allocate nothing.
			let lastOwn: readonly ParamDescriptor[] | null = null;
			let lastBinDestroyed = false;
			let cachedParams: readonly ParamDescriptor[] = recipeParams;
			let cachedScrub: ParamDescriptor | null = recipeParams.find((p) => p.scrub != null) ?? null;

			const getParams = (): readonly ParamDescriptor[] => {
				const own = ownParams ? ownParams() : null;
				const binDestroyed = Boolean(binRung?.destroyed);
				if (own === lastOwn && binDestroyed === lastBinDestroyed) return cachedParams;
				lastOwn = own;
				lastBinDestroyed = binDestroyed;
				const activeRecipes =
					binDestroyed && binParam ? recipeParams.filter((p) => p !== binParam) : recipeParams;
				cachedParams =
					own && own.length > 0
						? activeRecipes.length > 0
							? [...activeRecipes, ...own]
							: own
						: activeRecipes;
				cachedScrub = cachedParams.find((p) => p.scrub != null) ?? null;
				return cachedParams;
			};
			const getScrubParam = (): ParamDescriptor | null => {
				getParams();
				return cachedScrub;
			};
			const surface: MarkParamSurface = {
				getParams,
				getScrubParam,
				scrub: (wheel) => getScrubParam()?.scrub?.step(wheel) ?? false,
				readout: () => getScrubParam()?.scrub?.readout() ?? null,
				bound: () => getScrubParam()?.scrub?.bound() ?? null,
				towards: (wheel) => getScrubParam()?.scrub?.towards?.(wheel) ?? null,
				getDensityCtx: () => this.#densityHost?.ctx ?? null,
				getDensityHost: () => this.#densityHost,
				getDiagnostics: () => ({
					...(binRung && !binRung.destroyed ? { bins: binRung.diagnostics() } : {}),
					...(ownDiagnostics?.() ?? {})
				}),
				suggestionFacts: () => this.#suggestionFacts()
			};
			chartContext.config.registerMarkParams(markId, surface);
			options?.onMarkLOD?.(surface);
			this.#lodRegistered = true;
			this.#onMarkLOD = options?.onMarkLOD ?? null;
		}

		// Detect channels needing data-derived domains
		this.#channelsNeedingDataDomain = detectChannelsNeedingDataDomain(
			config.select,
			config.scaleRequirements,
			this.#transformCompiler
		);

		// Register scale requirements with ChartContext (synchronous)
		this.#registerScaleRequirements();

		// The scale map: x and y read through to the chart, never a copy. The
		// chart may not have resolved them yet: a faceted container builds its
		// scales in an effect after its marks' lifecycles exist, replaying the
		// requirements queued until then, and that first resolution is not a
		// scale change (ScaleGeneration), so nothing rebuilds this lifecycle. A
		// copy held null for good: the mark readied and extended no scale, and a
		// y scale no other chart readied stayed unready, its bars never drawn.
		// Every reader runs later (setup queries, field stats, data), when the
		// chart's scales exist.
		this.#scaleMap = {
			get x() {
				return chartContext.xScaleState ?? null;
			},
			get y() {
				return chartContext.yScaleState ?? null;
			}
		};
		if (config.parallelMode) {
			const ps = chartContext.parallelScales;
			if (ps) {
				for (let i = 0; i < ps.columns.length; i++) {
					// Defined, not assigned: a column named x or y replaces the
					// getter above, as an assignment did before it was one (which
					// would now throw).
					Object.defineProperty(this.#scaleMap, ps.columns[i], {
						value: ps.scaleStates[i],
						enumerable: true,
						configurable: true,
						writable: true
					});
				}
			}
		}

		// A data reload drops the identity dims and views out from under this
		// mark's query parts. Subscribed here rather than in an effect: it has to
		// outlive setupComplete flipping, which is exactly what it manipulates.
		this.#identityResetOff = this.#queryEngine.onIdentityReset(() => this.#onIdentityReset());
		// Its table made after it mounted: a setup that failed for want of it
		// runs again (and one under way is not sent twice: #setupInFlight).
		this.#sourceMadeOff = this.#queryEngine.onSourceMade((name) => {
			if (this.#destroyed || name !== this.#config.table || this.setupComplete) return;
			this.#columns.clearFailure();
			this.#setupEpoch++;
		});

		// Start reactive effects
		this.#setupReactiveEffects();
	}

	/**
	 * The engine dropped every identity dim and view (a data reload).
	 *
	 * Everything this mark holds from before the reset is invalid: the id
	 * columns its query selects are gone with the view, and any id already in a
	 * vertex buffer belongs to a numbering that no longer exists. Rather than
	 * patch that up, hand the whole thing back to Phase 1 — clearing
	 * setupComplete re-arms the setup effect, which re-runs ensureIdentityColumns
	 * and rebuilds the dims against the reloaded data.
	 *
	 * Clearing setupComplete also stops the bleeding immediately: #resolvedSelect
	 * returns null without it, so #resolvedQueryParts goes null and the
	 * registration effect stops re-registering. The mark's EXISTING registration
	 * survives the gap, so a filter change landing in the few milliseconds before
	 * setup completes can still assemble one query from the stale descriptor;
	 * that query fails and is swallowed by the same handler that covers table
	 * recreation. Tearing the handle down instead would flash every chart empty
	 * on every reload, which registerMark goes out of its way to avoid.
	 */
	#onIdentityReset(): void {
		if (this.#destroyed) return;
		this.#identityFields = new Set();
		this.#identityView = null;
		// The Other ids name rows of the dropped dims. Every holder lets go, so
		// the scale acquires afresh when setup re-runs; so do the registered rows.
		this.otherRows.unregister();
		this.#others.releaseAll();
		// Every dim it names just went away — topN must not bucket into one.
		this.#setIdentity(null);
		// The columns are of the old rows and the old ids: asked again in setup.
		this.#tableRows = null;
		this.#columns.clearFailure();
		this.#entityRows.reset();
		this.setupComplete = false;
		this.#setupEpoch++;
	}

	// ===========================================================================
	// CONSTRUCTOR HELPERS
	// ===========================================================================

	#registerScaleRequirements(): void {
		const { scaleRequirements, inferredScaleColumns, table } = this.#config;
		const hasCatReducing = this.#transformCompiler.hasCategoryReducingTransforms();
		// A stacked or normalized measure is derived, like an aggregate: its axis
		// is the chart's own (scaleKeyFor). The declared types, not the chart's
		// resolved ones: this registration is what resolves them.
		const valueAxis = markValueAxis(
			this.#config.markType,
			scaleRequirements?.x?.type,
			scaleRequirements?.y?.type
		);
		// The table too: an axis is shared implicitly by table and column.
		const facts = (axis: 'x' | 'y') => ({
			table: typeof table === 'string' ? table : null,
			derived: this.#transformCompiler.derivesAxis(axis, valueAxis),
			title:
				this.#transformCompiler.axisTitle(axis, valueAxis) ??
				kdeAxisTitle(this.#config.select, this.#config.transforms ?? [], axis)
		});

		for (const axis of ['x', 'y'] as const) {
			const requirement = scaleRequirements?.[axis];
			if (!requirement) {
				// The chart keeps one requirement per mark per dimension, replaced by
				// the next registration: a dimension this config no longer declares
				// would otherwise keep its predecessor's.
				this.#chartContext.unregisterScaleType(axis, this.#markId);
				continue;
			}
			let config = requirement.config || {};
			if (requirement.type === 'band' && hasCatReducing) {
				const key = this.#transformCompiler.getCategoryTransformKey();
				if (key) {
					config = {
						...config,
						transformKey: transformScaleKey(table, key, this.#chartContext.config)
					};
				}
			}
			this.#chartContext.registerScaleType(
				axis,
				requirement.type,
				requirement.priority,
				this.#markId,
				config,
				inferredScaleColumns?.[axis],
				facts(axis)
			);
		}

		if (this.#config.parallelMode && this.#config.parallelColumns) {
			// The whole list: columns this mark no longer has lose their axes.
			this.#chartContext.setParallelColumns(
				this.#markId,
				this.#config.parallelColumns,
				typeof table === 'string' ? table : null
			);
		}
	}

	// ===========================================================================
	// REACTIVE EFFECTS
	//
	// Created in this order, and flushed in it: setup; resident columns and
	// their mask; registration, then params (which sends the first query);
	// data domains and reports; the tooltip table; fitDomain.
	// ===========================================================================

	#setupReactiveEffects(): void {
		// Phase 1: Setup (one-shot async)
		// Fetches all domains in parallel, registers them, marks scales ready.
		$effect(() => {
			// A data reload reruns a setup that failed (see the field).
			void this.#setupEpoch;
			if (this.setupComplete) return;

			// Wait for scale states to be available
			const { scaleTypes, xScaleState, yScaleState } = this.#chartContext;
			const scalesAvailable = this.#config.parallelMode
				? !!(scaleTypes && xScaleState)
				: !!(scaleTypes && xScaleState && yScaleState);
			if (!scalesAvailable) return;

			// Read #colorScaleState and #seriesScaleState REACTIVELY — outside the
			// untrack below — so that attaching either re-enters this effect.
			// #runSetup returns without completing while this is false, which is
			// the only reason the re-entry has anything to do. See there.
			//
			// Series too, since it takes a dim like colour: ensureIdentityColumns
			// hands the series scale its identity, and a scale that is not there
			// yet would be handed nothing.
			const waitsFor = setupWaitsFor(
				this.#roles,
				this.#config.select,
				!!this.#colorScaleState,
				!!this.#seriesScaleState
			);
			const scalesReady = waitsFor === null;

			untrack(() => {
				// From here on a setup that does not complete says what it waits for.
				this.#setupWait = waitsFor ?? 'queries';
				this.#watchSetup();
				// A run already in flight against these same scales would produce
				// the same result: don't send its queries again. A different scale
				// starts a new run, and the generation guard retires the old one.
				const inputs = [
					xScaleState,
					yScaleState,
					this.#colorScaleState,
					this.#seriesScaleState,
					scaleTypes.x,
					scaleTypes.y
				];
				if (scalesReady && this.#setupInFlight && sameInputs(this.#setupInFlight, inputs)) return;
				this.#runSetup(scalesReady, inputs);
			});
		});

		// The columns': held while the mark is statically eligible, and a
		// table's refusal said.
		this.#columns.effects();

		// Every other reason a mark that could draw resident rows does not, at
		// debug level (hidden unless asked for), once a reason: for a page
		// measuring what is resident, and for a scatter that should have been.
		$effect(() => {
			if (!this.#residentAllowed?.()) return;
			const why = this.#residentRefusal;
			if (why === null || why === this.#residentRefusalDebugged) return;
			this.#residentRefusalDebugged = why;
			console.debug(`fjader: ${this.#markId} draws from a query result: ${why}`);
		});

		// The mask's: held for the clauses that filter the mark, let go of
		// when its successor has its bits, and handed its bounds.
		this.#selectionMask.effects();

		// The entities': asks what it must know, and says why they are not drawn.
		this.#entityRows.effects();

		// Registration: watches #resolvedQueryParts, registers with engine.
		// Re-registers on structural change (new parts reference).
		// Does NOT fire an initial query — the params effect runs
		// immediately after and triggers the first query via _onParamsChange.
		$effect(() => {
			const parts = this.#resolvedQueryParts;
			if (!parts || !this.setupComplete) return;
			const schema = this.#schema;
			if (!schema) return;
			// Read after setup, once the scales have adopted identity. A change of
			// reads or of selectionResponse re-registers the mark: a selection
			// that dimmed it may now filter it. The key is a string, so reads
			// rebuilt with the same contents do not.
			void this.#readsKey;
			const response = this.#reactiveConfig.selectionResponse;
			// Resident rows: while the mark may draw them and no clause filters
			// it, it is not registered, so it sends no row query and no filter
			// change re-queries it.
			// A clause the mask evaluates leaves it there too. (`response` is
			// read above for its change alone: the route carries it.)
			void response;
			// Tracked: the columns' and the mask's facts. The handle's and whether
			// the columns were shown are filled in below, untracked: this effect
			// writes both.
			const state = this.#drawnSourceState(this.#mayDrawColumns, false, false, false, false);

			untrack(() => {
				const handle = this.#handle;
				state.hasHandle = handle !== null;
				state.hasResult = !!handle?.arrowTable;
				state.shownOnce = this.#residentVersion > 0;
				const registration = registrationFor(state);
				// Whatever is drawn stays (see registrationFor).
				if (registration === 'keep') return;
				if (registration === 'resident') {
					const columns = this.#columns.held;
					if (handle || this.#residentShownFor !== columns) {
						if (handle) {
							this.#versionBase += handle.dataVersion;
							handle.destroy();
							this.#handle = null;
						}
						this.#residentShownFor = columns;
						this.#residentVersion++;
						// As a first result says for a mark none of whose domains
						// come from its data (an eligible mark has no aggregate,
						// bin or transform channel): the fit on a driving-axis
						// change waits for this.
						this.#dataDerivedDomainsSet = true;
					}
					return;
				}
				// registerMark handles cleanup of previous registration for this
				// markId and reuses the existing handle (preserves arrowTable
				// during re-query so the chart doesn't flash empty on rebin).
				this.#registeredParts = parts;
				this.#handle = this.#queryEngine.registerMark(
					this.#markId,
					{
						table: this.#sourceTable,
						baseTable: this.#config.table,
						parts,
						schema,
						transformCompiler: this.#transformCompiler,
						route: this.#route,
						// holdsEntrance={false}: the author knows this mark is slow.
						slow: this.#reactiveConfig.holdsEntrance === false
					},
					this.#filterGroup
				);
			});
		});

		// Off screen, the engine stops re-querying this mark (after its first
		// result) and queries it once when it is back; see MarkHandle.active.
		//
		// The one owner of a return to view. A fitted axis may have moved
		// meanwhile (a shared axis zoomed from another chart), and the fit
		// effects do not run off screen. If the mark came back stale, its
		// catch-up result refits like any data change (FitDomain, or after
		// its tooltip table is written, with JS transforms). Refitting here as well
		// would fit to the old data first, then to the new: two fits.
		// Otherwise its data is current and nothing else will refit, so
		// refit now.
		$effect(() => {
			const handle = this.#handle;
			const visible = this.#chartContext.visible ?? true;
			if (!handle) return;
			untrack(() => {
				const cameBack = visible && !handle.active;
				const caughtUp = handle.setActive(visible);
				if (!visible) this.#fit.leftView();
				if (cameBack && !caughtUp) this.#fit.refitOnReturn();
			});
		});

		// Push per-mark params and trigger query. Runs immediately after
		// registration (Svelte flushes effects in creation order), providing
		// the initial query. On subsequent changes to sort/limit,
		// or to a transform parameter given as a getter, re-queries this mark
		// only via _onParamsChange.
		//
		// `sort` is not read by the engine: the rank transform reads it when the
		// query is assembled. It is here so that changing it re-queries, which
		// is where the new ranking comes from.
		$effect(() => {
			if (!this.#handle) return;
			const sort = this.#reactiveConfig.sort;
			const limit = this.#reactiveConfig.limit;
			// Read for tracking only: transforms read their parameters when the query
			// is assembled, so a changed count needs a re-query and not a rebuild.
			void this.#transformCompiler.specs;
			// Track memoized topN.n only when this mark has a topN transform:
			// unrelated param edits (smooth.*, dots.*) keep #topNN unchanged so
			// this effect does not fire, and rollingAvg.* flows through #resolvedSelect.
			void this.#topNN;
			// So is the fill's pinned order, which a stack reads (seriesOrder).
			void this.#pinnedFillKey;
			untrack(() => {
				// A mark sorted at any point takes its band axis from the data from
				// then on; see the field.
				if (this.#rankingSort) this.#bandDomainFromData = true;
				this.#handle!.updateParams({ sort, limit });
			});
		});

		// Domain registration: when data arrives, register data-derived domains.
		$effect(() => {
			if (!this.setupComplete) return;
			const dv = this.dataVersion;
			if (dv === 0) return;

			untrack(() => {
				this.#handleDataDomains(dv);
				// What the mark draws has arrived: a query that failed before
				// (this lifecycle's, or its predecessor's under the same mark id)
				// has not this time; nor a path's layout, unless this one is
				// refused too. Nothing is written when neither was reported.
				this.#resolve('query');
				if (this.#config._rowLayouts && this.rowLayout.kind !== 'refused') {
					this.#resolve('layout');
				}
				if (this.#domainFailure !== null) {
					this.#report('domain', 'warning', this.#domainFailure);
					this.#domainFailure = null;
				}
				this.otherRows.register();
				// After the domains: the last release opens the gate, and the
				// scales snap to every mark's extent only until then.
				this.#releaseEntrance();
			});
		});

		// A JS transform's parameter changed (kde's bandwidth, given as a getter):
		// the same result, other values. The value axis registers again, as for
		// a rebin, and the tooltip copy is written again (#rowsVersion). Only
		// for a mark binned on one axis, the kind a smoothing pass walks: a
		// transform that reads a scale (a band's width, say) recomputes on every pan frame,
		// and must not register for it.
		$effect(() => {
			if (!this.setupComplete) return;
			const data = this.data;
			untrack(() => {
				const dv = this.dataVersion;
				const binned = !!this.#bins.binnedAxis();
				if (!data || dv === 0 || !binned || !this.#transformCompiler.hasJSTransforms()) {
					this.#jsSeen = null;
					return;
				}
				const seen = this.#jsSeen;
				this.#jsSeen = { dv, data };
				// A new result is the domain effect's, and takes a scrub's flag with
				// it: a later palette edit or toggle must not snap for it.
				if (!seen || seen.dv !== dv) {
					this.#scrubPending = false;
					return;
				}
				// The same data is nothing.
				if (seen.data === data) return;
				this.#handleDataDomains(dv, true);
				// Set before the version moves, which the drivers read them with.
				this.#reparamDv = dv;
				this.#scrubLands = this.#scrubPending
					? this.dataVersion * 2 ** 20 + this.#reparams + 1
					: -1;
				this.#scrubPending = false;
				this.#reparams++;
			});
		});

		// A failed query has nothing to enter with; it must not hold the chart.
		// And it is said: the mark draws nothing, and DuckDB's message names why
		// (a column its table does not have, say). Once per message, not per
		// retry: a brush re-queries on every frame. The next result resolves
		// it (the data effect above), so the same failure after a recovery is
		// said again.
		$effect(() => {
			const error = this.#handle?.error;
			if (!error) return;
			untrack(() => {
				this.#report('query', 'fatal', `draws nothing: its query failed. ${error.message}`);
			});
		});

		// A path mark's layout is checked on every result, whether or not its
		// renderer reads it, and a refusal reported: once per reason, not per
		// result, which a brush would repeat every frame.
		$effect(() => {
			if (!this.#config._rowLayouts) return;
			const layout = this.rowLayout;
			if (layout.kind !== 'refused') return;
			const why = layout.why;
			untrack(() => {
				this.#report(
					'layout',
					'fatal',
					`draws nothing: ${why}. Its rows cannot be joined into lines or areas as they are.`
				);
			});
		});

		// The tooltip table's: its lifetime, and its rewrite when data updates
		// and someone may hover it.
		this.#tooltipTable.effects();

		// The fit's: a refit after a data change, and on a driving-axis change.
		this.#fit.effects();
	}

	// ===========================================================================
	// PHASE 1: SETUP
	// ===========================================================================

	/** Bumped by each setup run that queries; see #runSetup. */
	#setupGeneration = 0;
	/** The scales the latest querying setup run started with, while it is in flight. */
	#setupInFlight: readonly unknown[] | null = null;

	async #runSetup(colorReady: boolean, inputs: readonly unknown[]): Promise<void> {
		if (this.#destroyed) return;

		// Wait for the colour scale — and the series scale, which takes a dim the
		// same way — before completing setup.
		//
		// `colorReady` was computed and passed here from the moment this effect
		// was written, and never read — so the deferral it describes did not
		// happen, and whether a mark got colour identity came down to timing.
		//
		// The ordering is not a race that usually goes the right way; it CANNOT
		// go the right way on the first pass. MarkColor attaches the scale from
		// an $effect that requires `setup` to already exist
		// (MarkColor.svelte.ts), so `#colorScaleState` is necessarily null
		// when this runs for the first time. What saved most marks is the
		// `scalesAvailable` gate above: they wait for BOTH x and y scale states,
		// and MarkColor's effect lands in the gap. A parallel mark waits for x
		// alone, reaches this one scale-resolution earlier, and completes setup
		// with no colour scale — after which `if (this.setupComplete) return;`
		// blocks the re-entry the comment there promises.
		//
		// The consequence was silent and specific: ensureIdentityColumns saw no
		// colour key, so the field was never dimmed and #identityFields never
		// got it, and #inlineIdentityColumns — which gates on that Set — could
		// never swap the id column in, however many times it re-derived. On a
		// page where another mark dimmed the same field, the SHARED colour scale
		// ended up with identity while this mark's query still selected raw
		// strings, which is the error ColorScaleState.processDataForGPU raises.
		//
		// Returning WITHOUT setting setupComplete is the whole mechanism: the
		// effect reads #colorScaleState reactively, so attaching it re-enters
		// here. A mark with no colour channel is ready by definition — that is
		// the `!select[colorKey]` half of the expression — so this cannot stall
		// a chart that was never going to get a colour scale.
		if (!colorReady) return;

		// The setup effect re-enters whenever a scale it reads settles, and an
		// earlier run may still be awaiting its queries. Only the latest run
		// may finish: a superseded one stops after its await, so it cannot
		// register domains on a scale that has since been replaced, nor set
		// setupComplete from stale scale state. Its queries are already sent.
		const generation = ++this.#setupGeneration;
		const superseded = () => this.#destroyed || generation !== this.#setupGeneration;
		this.#setupInFlight = inputs;
		try {
			await this.#runSetupQueries(superseded);
		} finally {
			if (generation === this.#setupGeneration) this.#setupInFlight = null;
		}
	}

	/** This mark's identity setup (ensureIdentityColumns), for a setup run. */
	#ensureIdentity(superseded: () => boolean): Promise<void> {
		return ensureIdentityColumns({
			markId: this.#markId,
			table: this.#config.table,
			select: this.#config.select,
			roles: this.#roles,
			queryEngine: this.#queryEngine,
			scaleTypeOf: (axis) => this.#scaleTypeOf(axis),
			scaleOf: (axis) => this.#scaleOf(axis),
			colorScale: () => this.#colorScaleState,
			seriesScale: () => this.#seriesScaleState,
			fx: () => this.#chartContext.fx,
			facetScale: () => this.#chartContext.facetBandScale,
			fxDomain: () => this.#chartContext.fxDomain,
			nulls: () => this.#reactiveConfig.nulls,
			hasOtherBucket: () => this.#transformCompiler.hasSyntheticOtherBucket(),
			destroyed: () => this.#destroyed,
			superseded,
			setIdentitySource: (fields, view) => this.#setIdentitySource(fields, view),
			joinsIdsAfterGrouping: () => this.#joinsIdsAfterGrouping(),
			identity: () => this.#identity,
			setIdentity: (identity) => this.#setIdentity(identity),
			others: this.#others,
			report: (kind, severity, message) => this.#report(kind, severity, message),
			resolve: (kind) => this.#resolve(kind)
		});
	}

	/** The querying part of #runSetup; `superseded` says a later run has started. */
	async #runSetupQueries(superseded: () => boolean): Promise<void> {
		// This run's to find again.
		this.#domainFailure = null;
		try {
			// Passive scales (an overlay drawn on another mark's scales): no domain
			// is fetched or placed, but the schema is still needed for CAST
			// decisions, and the IDENTITY of its categorical channels for its
			// query. That is not a domain: without it the mark selected the raw
			// column for a field its colour scale holds as ids (a smoothing
			// overlay of a line coloured by a field got the category names, and
			// the scale said so on every result).
			if (this.#config.passiveScales) {
				const [columns] = await Promise.all([
					this.#queryEngine.describe(this.#config.table),
					this.#ensureIdentity(superseded)
				]);
				if (superseded()) return;
				this.#schema = buildSchemaMap(columns);
				setScalesReady(
					this.#scaleMap,
					this.#channelsNeedingDataDomain,
					this.actualXScaleType,
					this.actualYScaleType,
					false,
					false
				);
				this.#resolve('setup');
				this.#ownProblems(true);
				this.setupComplete = true;
				this.#endSetupWatch();
				return;
			}

			const seriesKey = this.#roles.series;
			if (this.#transformCompiler.hasCategoryReducingTransforms() || this.#rankingSort) {
				this.#bandDomainFromData = true;
			}

			// Batch all domain queries + schema fetch in parallel
			const [schemaColumns, , aggResult, fieldStats] = await Promise.all([
				// Fetch table schema (cached on QueryEngine, needed for CAST type decisions)
				this.#queryEngine.describe(this.#config.table),
				fetchCategoricalDomains(
					this.#queryEngine,
					this.#config.table,
					this.#config.select,
					this.actualXScaleType,
					this.actualYScaleType,
					this.#bandScaleForDomain('x'),
					this.#bandScaleForDomain('y'),
					this.#chartContext.facetBandScale,
					this.#chartContext.fx,
					this.#roles.color,
					this.#colorScaleState,
					this.#roles.size,
					this.#sizeScaleState,
					this.#seriesScaleState,
					seriesKey,
					this.#bandDomainFromData,
					this.#markId,
					this.#placeExtent,
					this.#reactiveConfig.domain,
					this.#reactiveConfig.nulls === 'drop',
					superseded
				),
				fetchGlobalAggregates(
					this.#queryEngine,
					this.#config.table,
					this.#config.select,
					setupExtentChannels(this.#channelsNeedingDataDomain, this.#filteredAtSetup()),
					this.#bins.size,
					() => this.#buildQueryForAggregates(),
					this.#chartContext.xScaleState as ContinuousScaleState | null,
					this.#chartContext.yScaleState as ContinuousScaleState | null,
					this.#colorScaleState,
					this.#markId,
					this.#placeExtent,
					superseded,
					// Kept, not said: see #domainFailure.
					(_kind, _severity, message) => (this.#domainFailure = message),
					(kind) => {
						this.#domainFailure = null;
						this.#resolve(kind);
					},
					this.#constantEnds
				),
				this.#fetchFieldStats(),
				this.#ensureIdentity(superseded)
			]);
			// The rowid check, for a mark that may draw resident rows: one
			// statement a table version, shared by every mark on the table.
			const tableRows = untrack(() => this.#residentAllowed?.())
				? await this.#queryEngine.tableRows(this.#config.table)
				: null;

			if (superseded()) return;
			this.#schema = buildSchemaMap(schemaColumns);
			// How many entities, before the mark says which columns it holds.
			if (tableRows?.ok || this.#entityRows.grouped) await this.#entityRows.count();
			if (superseded()) return;
			this.#tableRows = tableRows;
			// Binned on x and y: the rows a scatter of the table would hold, for
			// a suggestion to show it so. Not awaited: the heatmap draws first.
			if (this.#bins.channelsOf('x').length > 0 && this.#bins.channelsOf('y').length > 0) {
				void this.#queryEngine.tableRows(this.#config.table).then((rows) => {
					if (!superseded()) this.#binnedTableRows = rows.ok ? rows.rows : null;
				});
			}

			if (aggResult.globalAggregatesSet) this.#globalAggregatesSet = true;

			// Store field stats for autobin resolution (#resolvedSelect)
			this.#fieldStats = fieldStats;

			// Set continuous domains from field stats (replaces old Effect 5 fieldInfo path)
			if (fieldStats) {
				setInitialContinuousDomains(
					fieldStats,
					this.#scaleMap,
					this.#config.select,
					this.actualXScaleType,
					this.actualYScaleType,
					this.#markId,
					this.#placeExtent,
					this.#placeColumnExtent,
					this.#constantEnds
				);
			}

			// Mark scales ready
			setScalesReady(
				this.#scaleMap,
				this.#channelsNeedingDataDomain,
				this.actualXScaleType,
				this.actualYScaleType,
				this.#globalAggregatesSet,
				this.#dataDerivedDomainsSet
			);

			// The first bins of a mark that has just mounted are planned at the
			// chart's view (a zoomed scatter replaced by a heatmap bins at the zoom).
			// Not those of a lifecycle that replaces the mark's own (`replacesPredecessor`).
			// The rung is told the view taken, so one that is not this field's after
			// all is re-binned on the first frame.
			if (this.#seedsBinView) {
				this.#bins.seedInitialView((axis, lo, hi) =>
					this.#adaptiveBinRung?.resolvedAt(axis, lo, hi)
				);
			}

			// Setting #fieldStats and #schema via $state triggers #resolvedQueryParts
			// recomputation, which then triggers the registration effect.
			this.#resolve('setup');
			this.#ownProblems(true);
			this.setupComplete = true;
			this.#endSetupWatch();
		} catch (error) {
			if ((error as Error)?.name === 'AbortError') return;
			// A later run has started, or the mark has gone: this failure is of
			// neither.
			if (superseded()) return;
			// Said, and its hold on the chart's entrance released. Setup runs
			// again when the data is loaded again (#setupEpoch): a missing table
			// is the usual reason, and loading it the usual fix.
			this.#report(
				'setup',
				'fatal',
				`draws nothing: its setup failed. ${(error as Error)?.message ?? String(error)}`
			);
			this.#ownProblems(false);
			// Said as a failure: not as a stall too.
			this.#endSetupWatch();
		}
	}

	// ===========================================================================
	// A SETUP THAT DOES NOT COMPLETE (setup-stall.ts)
	// ===========================================================================

	/** What the setup waits for now: a scale its channels attach, or its queries. */
	#setupWait: SetupWait | null = null;
	/** When the chart's scales first existed for this setup (0: not watching). */
	#setupWatchStart = 0;
	#setupWatch: ReturnType<typeof setTimeout> | null = null;

	/**
	 * Watch the setup from when the chart's scales exist: what came before
	 * (the chart resolving its scale types) is not the mark's. Armed once; a
	 * check that finds the setup still within its threshold arms the next.
	 */
	#watchSetup(): void {
		if (this.#destroyed || this.setupComplete || this.#setupWatch !== null) return;
		if (this.#said.has('setup-stall')) return;
		if (this.#setupWatchStart === 0) this.#setupWatchStart = performance.now();
		const wait = this.#setupWait ?? 'queries';
		const elapsed = performance.now() - this.#setupWatchStart;
		this.#setupWatch = setTimeout(
			() => this.#checkSetupStall(),
			Math.max(0, setupStallThreshold(wait) - elapsed)
		);
	}

	#checkSetupStall(): void {
		this.#setupWatch = null;
		if (this.#destroyed || this.setupComplete || !this.#setupWait) return;
		const message = setupStallMessage(this.#setupWait, performance.now() - this.#setupWatchStart);
		// Said on the chart and once in the console; not fatal: if what it waits
		// for comes after all, the setup completes and resolves it.
		if (message) this.#report('setup-stall', 'warning', message, true);
		// Moved from a scale to its queries since: their threshold is later.
		else this.#watchSetup();
	}

	/** The setup completed or failed, or the mark went: nothing more to say of a stall. */
	#endSetupWatch(): void {
		if (this.#setupWatch !== null) clearTimeout(this.#setupWatch);
		this.#setupWatch = null;
		this.#setupWatchStart = 0;
		this.#setupWait = null;
		if (this.#said.has('setup-stall')) this.#resolve('setup-stall');
	}

	/**
	 * Moved by an identity reset (a data reload), and read by the setup
	 * effect: a setup that failed leaves `setupComplete` false, which the reset
	 * then writes again without changing it, so nothing else would rerun it.
	 */
	#setupEpoch = $state(0);

	// ===========================================================================
	// PROBLEMS
	// ===========================================================================

	/**
	 * The extent query of the mark's aggregates failed in setup: said when the
	 * mark's first data arrives, as a warning that its domain may be too
	 * narrow. Not before: what fails that query nearly always fails the mark's
	 * own (a missing table, a column it does not have), and a mark that draws
	 * nothing has said so already, as a fatal problem.
	 */
	#domainFailure: string | null = null;

	/** What was last said of each kind, so a thing is logged once and again after it resolved. */
	#said = new Map<string, string>();

	/**
	 * Say that something is wrong with this mark: on its chart
	 * (ChartConfig.report), and once per message in the console. A fatal
	 * problem releases the mark's hold on the chart's entrance: it has nothing
	 * to enter with.
	 *
	 * Not from inside a derived: this writes state.
	 */
	#report(
		kind: string,
		severity: ProblemSeverity,
		message: string,
		/** The mark draws nothing while it stands, though it is no failure (ChartProblem.drawsNothing). */
		drawsNothing = false
	): void {
		if (this.#destroyed) return;
		if (severity === 'fatal') this.#releaseEntrance();
		this.#log(kind, severity, message);
		this.#chartContext.config?.report?.({
			markId: this.#markId,
			kind,
			severity,
			message,
			...(drawsNothing && { drawsNothing })
		});
	}

	/** What was wrong is not any more: the same thing again is a new report. */
	#resolve(kind: string): void {
		if (this.#destroyed) return;
		this.#said.delete(kind);
		// Whoever reported it: a lifecycle rebuilt under the same mark id takes
		// over what its predecessor said.
		this.#chartContext.config?.resolve?.(this.#markId, kind);
	}

	/**
	 * Setup has run, to its end (`setUp`) or to a failure: what is wrong with
	 * the mark now is what THIS lifecycle has said. What a predecessor under
	 * the same id said, and this one has not, is not wrong any more. Until
	 * here its problems stood, so a rebuild does not take a message away and
	 * put it back.
	 */
	#ownProblems(setUp: boolean): void {
		this.#chartContext.config?.resolveExcept?.(this.#markId, {
			// A set-up mark's query and layout are judged by its first result,
			// which has not come yet: they stand until it does. What its
			// component and its renderers said is theirs to take back.
			has: (kind) =>
				this.#said.has(kind) ||
				kind === 'props' ||
				kind.startsWith('props:') ||
				kind.startsWith('renderer:') ||
				(setUp && (kind === 'query' || kind === 'layout'))
		});
	}

	/**
	 * One console line for a problem, in one form, once per message of a
	 * kind. Alone for what is said in the console only: a tooltip table is
	 * written lazily, on a hover, and a failure there must not move a chart
	 * that draws.
	 */
	#log(kind: string, severity: ProblemSeverity, message: string): void {
		if (this.#said.get(kind) === message) return;
		this.#said.set(kind, message);
		const line =
			`fjader: ${this.#config.markType} ${this.#markId} on "${String(this.#config.table)}" ` +
			message;
		if (severity === 'fatal') console.error(line);
		else console.warn(line);
	}

	/** The chart's entrance gate, or null outside a chart (tests). */
	#entranceGate: EntranceGate | null = null;

	/** Stop holding the chart's entrance. Idempotent: the gate ignores a second. */
	#releaseEntrance(): void {
		this.#entranceGate?.release(this.#markId);
	}

	// ===========================================================================
	// QUERY HELPERS
	// ===========================================================================

	/**
	 * Encode the categorical channels into the SELECT, replacing ViewManager's
	 * view columns with direct SQL.
	 *
	 * One encoding: every categorical channel — band x and y, the
	 * facet grid, ordinal colour, a separate series — takes the view's identity
	 * id column. Returns which channels did, each with its field's key.
	 */
	#inlineIdentityColumns(select: Record<string, unknown>): {
		keys: Map<string, string>;
		joins: IdJoin[];
	} {
		/** channel → identity key, for each channel holding ids (QueryParts.categoricalKeys). */
		const keys = new Map<string, string>();
		/** The channels whose ids are joined after grouping (QueryParts.idJoins). */
		const joins: IdJoin[] = [];
		// Identity fields and no view: setup built the dims alone, because this
		// mark joins its ids to its groups (#joinsIdsAfterGrouping).
		const afterGrouping = this.#identityView === null;
		// Always the view's identity id column, never a CASE.
		//
		// The CASE this replaced was built from the scale's DOMAIN, so the query
		// text depended on display order and a reorder invalidated preagg cubes
		// and cache entries. It also had to be suppressed whenever a
		// category-reducing transform was present, because a domain holding only
		// the survivors maps everything else to -1 before the transform runs —
		// that was `skipBandIndex`, and it is gone with the CASE. Ids come from
		// the dim, are independent of which categories survive, and topN filters
		// them as integers.
		//
		// By channel:
		// - A band axis. One with no identity is one identityKeyFor
		//   refused: bin(), or an aggregate. ensureIdentityColumns reports it;
		//   there is no fallback to fall into, which is the point.
		// - Ordinal colour. The fragment shader resolves the id to this scale's
		//   palette rank through the shared slot table, so display order never
		//   reaches the query text. No CASE fallback here either, and nothing
		//   lost by that: a field this cannot dim is an aggregate, a window or a
		//   bin, and none of those produced a working ordinal colour scale (no
		//   domain, no palette upload, and paletteSize 0 against a
		//   `% paletteSize` in the shader).
		// - A series of its own (`by`). The renderer only compares neighbouring
		//   rows for equality, and ids compare exactly as values did.
		// - The facet. The renderers compile a faceted pipeline whenever
		//   chartContext.fx is set and discard instances whose __facet differs
		//   from the cell's value, so the column has to be in the select or the
		//   facet vertex buffer is never written. It carries the dim ID, not the
		//   cell index: GPUCoordinator resolves the frame uniform through
		//   idAtSlot, so both sides are ids, and a facet reorder changes which
		//   id sits in which cell and rewrites nothing.
		for (const channel of this.#categoricalChannelNames()) {
			// The field as the mark was given it: the same derivation
			// ensureIdentityColumns registered under, so a dimmed expression
			// selects its id column like a dimmed column.
			const source = channelSource(
				channel,
				this.#roles,
				this.#config.select,
				this.#chartContext.fx
			);
			const key = identityKeyFor(source)?.key;
			if (!key || !this.#identityFields.has(key)) continue;

			// CAST to REAL explicitly. processDataForGPU's zero-copy path keys on
			// Float32Array, and castNumeric cannot help: it casts a column ref only
			// when the schema says the column is numeric, and the schema comes from
			// DESCRIBE of the BASE table, which has no __dplot_*_idx columns. An INT
			// column would arrive as an Int32Array and miss the fast path.
			if (afterGrouping) {
				// The field's own value, as the dim was built from it: what the
				// query groups by, and what the dim is joined on.
				select[channel] = source;
				joins.push({ channel, dim: this.#queryEngine.dimTableFor(key) });
			} else {
				select[channel] = castReal(sqlColumn(this.#queryEngine.identityColumn(key)));
			}
			keys.set(channel, key);
		}
		return { keys, joins };
	}

	/**
	 * Whether this mark joins its ids after grouping (see joinsIdsAfterGrouping)
	 * and so reads its table, with no identity view. By the mark's select as
	 * it was given, so setup (which builds a view or does not) and the query
	 * parts cannot disagree.
	 */
	#joinsIdsAfterGrouping(): boolean {
		return joinsIdsAfterGrouping(this.#config.select, this.#transformCompiler.hasHaving());
	}

	/**
	 * A channel's rows for upload: where the result carries the channel's
	 * exact value as a time bin's edge (sql/bin's BIN_EDGE_PREFIX), the f32
	 * made from that less the axis's edge origin (gpu/bin-edges: the one place
	 * it is made); otherwise as `array` makes them.
	 */
	edgeData<T>(channel: string, array: () => T): Float32Array | T {
		const exact = this.exactEdges(channel);
		return exact ? edgesForGpu(exact, this.edgeOriginOf(channel[0] === 'y' ? 'y' : 'x')) : array();
	}

	/**
	 * What a time bin's exact edges are counted from on the GPU, in the
	 * scale's own units: a time scale's query origin (TimeScaleState.queryOrigin,
	 * reactive: the edges are made again when it moves), the origin the bins
	 * were queried for; 0 for any other scale. What `edgeData` takes off an
	 * exact edge, and what the layer's commit says its positions count from.
	 */
	edgeOriginOf(axis: 'x' | 'y'): number {
		return (this.#scaleOf(axis) as { queryOrigin?: number } | null)?.queryOrigin ?? 0;
	}

	/**
	 * What the GPU counts the mark's positions on each axis from: the query
	 * origin its result counted the axis's time channels from, or the axis's
	 * query origin for a time bin's exact edges less it (edgeOriginOf), else 0. One answer
	 * for every mark: a driver puts it in its commit as it is
	 * (RendererCommit.originX, originY), and the layer is drawn through
	 * params counted from it.
	 */
	gpuOrigins: { readonly x: number; readonly y: number } = $derived.by(() =>
		this.resident
			? { x: this.#residentOrigin('x'), y: this.#residentOrigin('y') }
			: { x: this.#axisOrigin('x'), y: this.#axisOrigin('y') }
	);

	/**
	 * Drawing resident rows: what the held column on `axis` counts from, in
	 * the scale's seconds (its `from` less the axis's t0 now), so the layer is
	 * drawn through the column it holds, not the one the next origin will
	 * read. 0 for an axis with no time column.
	 */
	#residentOrigin(axis: 'x' | 'y'): number {
		const from = this.#columns.held?.from[axis];
		if (from === undefined) return 0;
		const t0 = this.#timeOrigin(axis);
		return t0 === null ? 0 : from - t0;
	}

	#axisOrigin(axis: 'x' | 'y'): number {
		for (const channel of POSITION_CHANNELS[axis]) {
			const origin = this.#channelOrigin(channel);
			if (origin !== 0) return origin;
		}
		return 0;
	}

	/**
	 * The aligned band's rows by their exact edges, where the result carries
	 * them (a time bin's): what tells these bins from the last ones whatever
	 * f32 they are drawn at. null: the band channel's own array.
	 */
	bandIds: Float64Array | null = $derived.by(() => {
		const band = this.alignedBand;
		return band ? (this.exactEdges(band) ?? this.exactEdges(`${band}1`)) : null;
	});

	/**
	 * The origin a channel's positions on the GPU count from: its axis's edge
	 * origin where the result carries the channel's exact edge (so `edgeData`
	 * took it off), else the query origin the result counted it from, else 0.
	 */
	#channelOrigin(channel: string): number {
		const axis = channel[0] === 'y' ? 'y' : 'x';
		if (this.exactEdges(channel)) return this.edgeOriginOf(axis);
		// Counted from the mark's own origin: the one its result was queried at.
		return this.#heldTimeOrigin(axis) ?? 0;
	}

	/**
	 * What to add to the held result's values on an axis to read them as the
	 * scale's own (seconds from t0 on a time scale): the origin its query
	 * counted them from, else 0. Reactive, with the result.
	 */
	timeOriginOf(axis: 'x' | 'y'): number {
		return this.#heldTimeOrigin(axis) ?? 0;
	}

	/**
	 * The origin the held result counted an axis's time channels from
	 * (QueryParts.timeOrigins), in seconds from t0, or null where it counted
	 * them from t0. Read with the result: what is on the GPU is that result's.
	 */
	#heldTimeOrigin(axis: 'x' | 'y'): number | null {
		// The parts are the handle's plain field, stamped with the result.
		void this.dataVersion;
		return this.#handle?.resultParts?.timeOrigins?.[axis] ?? null;
	}

	/**
	 * A time bin edge channel's exact values, a row each (seconds from the
	 * scale's origin), or null: the same array for as long as the result is.
	 * The bins' identity: what a renderer is given as the rows' ids.
	 */
	exactEdges(channel: string): Float64Array | null {
		const data = this.data as { binEdges?: (channel: string) => Float64Array | null } | null;
		return data?.binEdges?.(channel) ?? null;
	}

	/**
	 * Rewrite a time axis's channels as seconds from the scale's origin t0, which
	 * the GPU draws in float32. Handles base channel + extent variants (x1/x2,
	 * y1/y2: a range, or bin expansion).
	 */
	#inlineTimeOffsets(select: Record<string, unknown>): {
		exact: Map<string, ExprNode>;
		origins: { x?: number; y?: number };
	} {
		// Each rewritten channel's value as it was: the exact date or timestamp
		// (QueryParts.timeChannels), for a window over a span of time.
		const exact = new Map<string, ExprNode>();
		const origins: { x?: number; y?: number } = {};
		for (const [axis, channels] of [
			['x', ['x', 'x1', 'x2']],
			['y', ['y', 'y1', 'y2']]
		] as const) {
			const t0Epoch = this.#timeOrigin(axis);
			if (t0Epoch === null) continue;
			// Counted from an origin of the mark's own near the view, where it
			// has one (QueryParts.timeOrigins); else from t0.
			const own = this.#ownTimeOrigin(axis);
			const from = own === null ? t0Epoch : t0Epoch + own;

			// The scale gives the origin; each channel keeps its own column. A
			// range's x1 and x2, or two marks on different date columns, share an
			// axis but not their values.
			for (const ch of channels) {
				if (!(ch in select)) continue;
				const val = select[ch];
				const expr = typeof val === 'string' ? sqlColumn(val) : isNode(val) ? val : null;
				if (!expr) continue;
				exact.set(ch, expr as ExprNode);
				select[ch] = sql`CAST((epoch(${expr}) - ${from}) AS REAL)`;
				if (own !== null) origins[axis] = own;
			}
		}
		return { exact, origins };
	}

	/**
	 * Where the mark counts an axis's time channels from, in seconds from t0
	 * (TimeScaleState.queryOrigin, read reactively: the query parts follow
	 * it), or null to count them from t0. Its own origin for a mark whose
	 * driver says the origins of its positions (MarkLifecycleV2Config.exactTime)
	 * on an axis it does not bin: a time bin's edges are made from their exact
	 * values instead (edgeData), and the mark's other channels on that axis
	 * must count from the same origin.
	 */
	#ownTimeOrigin(axis: 'x' | 'y'): number | null {
		if (!this.#config.exactTime || this.#bindsTimeBins(axis)) return null;
		return (this.#scaleOf(axis) as TimeScaleState | null)?.queryOrigin ?? null;
	}

	/** Whether the mark as written bins `axis` (a bin() on any of its channels). */
	#bindsTimeBins(axis: 'x' | 'y'): boolean {
		for (const channel in this.#config.select) {
			if (channel[0] === axis && isBinExpression(this.#config.select[channel])) return true;
		}
		return false;
	}

	/**
	 * The time axis's origin in epoch seconds, which its channels are drawn
	 * relative to, or null when the axis is not a time scale or has no origin
	 * yet. Its channels are rewritten, and its time buckets padded, only with one.
	 */
	#timeOrigin(axis: 'x' | 'y'): number | null {
		const scaleType = this.#scaleTypeOf(axis);
		if (scaleType !== 'time') return null;
		const scaleState = this.#scaleOf(axis) as TimeScaleState | null;
		return scaleState?.originSeconds ?? null;
	}

	/**
	 * Fetch MIN/MAX stats for continuous scale fields.
	 * Replaces Mosaic's queryFieldInfo (old Effect 5 fieldInfo path).
	 * Returns a fieldInfo-shaped map for setInitialContinuousDomains.
	 */
	async #fetchFieldStats(): Promise<Record<
		string,
		{ column: string; min: number; max: number }
	> | null> {
		// The scale map has exactly the channels that need domains: x/y for
		// normal marks, plus each parallel column for parallel mode (always
		// linear).
		const scales: [string, string][] = [];
		for (const alias of Object.keys(this.#scaleMap)) {
			if (!this.#scaleMap[alias]) continue;
			scales.push([
				alias,
				alias === 'x' ? this.actualXScaleType : alias === 'y' ? this.actualYScaleType : 'linear'
			]);
		}
		const fields = fieldStatsFields(this.#config.select, scales);

		if (fields.length === 0) return null;

		// Deduplicate by string representation
		const seen = new Set<string>();
		const unique = fields.filter((f) => {
			const s = String(f.expr);
			if (seen.has(s)) return false;
			seen.add(s);
			return true;
		});

		// Build a single query with MIN/MAX for each field.
		// Numeric fields get CAST to REAL. Date/timestamp fields, and any field
		// on a time axis, are left uncast; their values are taken as epoch ms.
		// describe() is cached on QueryEngine, so this await is free if
		// it's already running in parallel from the same Promise.all.
		const schema = buildSchemaMap(await this.#queryEngine.describe(this.#config.table));
		const selectDef: Record<string, unknown> = {};
		for (let i = 0; i < unique.length; i++) {
			const colExpr = isNode(unique[i].expr) ? unique[i].expr : sqlColumn(String(unique[i].expr));
			const colName = String(unique[i].expr).replace(/^["']|["']$/g, '');
			const jsType = schema?.get(colName)?.jsType;
			if (jsType === 'date' || unique[i].time) {
				// Date columns: raw MIN/MAX, convert to epoch ms in JS
				selectDef[`min_${i}`] = min(colExpr as ExprValue);
				selectDef[`max_${i}`] = max(colExpr as ExprValue);
			} else {
				selectDef[`min_${i}`] = cast(min(colExpr as ExprValue), 'REAL');
				selectDef[`max_${i}`] = cast(max(colExpr as ExprValue), 'REAL');
			}
		}

		const q = Query.from(this.#config.table).select(selectDef as Record<string, ExprValue>);
		// Shared and cached: marks on one table ask the same ranges (see QueryOpts.cache).
		const result = await this.#queryEngine.query(q, { cache: true, source: this.#config.table });
		const row = result.get(0) as Record<string, unknown> | null;
		if (!row) return null;

		// Build fieldInfo-shaped result keyed by the field's string representation
		// (matches how setInitialContinuousDomains looks up by String(fieldValue))
		const stats: Record<string, { column: string; min: number; max: number }> = {};
		for (let i = 0; i < unique.length; i++) {
			const minVal = row[`min_${i}`];
			const maxVal = row[`max_${i}`];
			if (minVal != null && maxVal != null) {
				const fieldStr = String(unique[i].expr).replace(/^["']|["']$/g, '');
				stats[fieldStr] = {
					column: fieldStr,
					min: Number(minVal),
					max: Number(maxVal)
				};
			}
		}
		return stats;
	}

	/**
	 * Register data-derived domains after query results arrive.
	 * Called from the domain registration effect when dataVersion changes.
	 */
	#handleDataDomains(dv: number, reparam = false): void {
		const arrowTable = this.#handle?.arrowTable;
		if (!arrowTable || arrowTable.numRows === 0) return;
		if (this.#config.passiveScales) return;

		const data = this.data;
		// Taken from every result, so the step compared with is the last drawn.
		// A JS transform's parameter changing (`reparam`) is no new result: the
		// same bins, other values on the value axis, registered as a rebin's.
		// A rebin counts as one for a total (a count, a sum) and for a heatmap's
		// colour, whose units it changes; an average's units stay, so its axis,
		// and a user's zoom of it, stays too.
		const binStep = !!data && this.#bins.takeBinStep();
		const rebin = registersValuesAgain({
			reparam,
			binStep,
			binnedBoth: this.#bins.binnedBoth(),
			changesUnit: this.#rebinChangesUnit,
			spreads: !!this.#config.bandSpread
		});

		// Once domains are derived from the first query result, skip
		// re-registration on subsequent results (e.g., crossfilter updates).
		// Exceptions: a band axis the data decides is re-derived on every result,
		// and a rebin result changes the unit of the value axis.
		if (this.#dataDerivedDomainsSet && !rebin) {
			if (this.#bandDomainFromData && dv !== this.#lastBandDomainDataVersion) {
				this.#lastBandDomainDataVersion = dv;
			} else {
				return;
			}
		}

		if (data) {
			const additionalChannels = this.#transformCompiler.getAdditionalChannels();
			let xState = this.#chartContext.xScaleState as ContinuousScaleState | null;
			let yState = this.#chartContext.yScaleState as ContinuousScaleState | null;
			let skipAxis = this.#skipDomainUpdateForAxis;
			let instantFor = this.#instantFor;

			// A later result (a topN or sort re-reads its band, series or ordinal
			// colour from every one) registers no continuous scale again, but for a
			// rebin: see `registersContinuousAgain`. Following the data on the value
			// axis is fitDomain's.
			let colorState = this.#colorScaleState;
			// Before either is dropped below: a fitted path's value axis over a
			// window is still reached for its fit (see valueState).
			const scaleX = xState;
			const scaleY = yState;
			if (
				!registersContinuousAgain({
					first: !this.#dataDerivedDomainsSet,
					path: !!this.#config._rowLayouts,
					windowed: !!this.#handle?.resultWindow,
					rebin
				})
			) {
				xState = null;
				yState = null;
				if (!colorState?.isOrdinal) colorState = null;
			}
			if (
				!registersPositional({
					first: !this.#dataDerivedDomainsSet,
					binnedBoth: this.#bins.binnedBoth()
				})
			) {
				xState = null;
				yState = null;
			}

			// A rebin result: the value axis (count per bucket) changed unit, so
			// it registers once, at once where nothing else would jump. Never the
			// binned axis: the user's zoom set it, whichever result reset the skip.
			const binnedAxis = rebin ? this.#bins.binnedAxis() : null;
			const valueAxis = binnedAxis === 'x' ? 'y' : binnedAxis === 'y' ? 'x' : null;
			const fitDomain = this.#reactiveConfig.fitDomain;
			const fitsValue =
				!!valueAxis && !!fitDomain && !this.#fit.suppressed && fitDomain.axis === valueAxis;
			// A path over a window registers no extent again (its rows would narrow
			// the scale to the window), but its fit is of the window: a fitted
			// value axis is reached all the same, and registered by the fit alone.
			const valueState =
				valueAxis === 'x'
					? rebinValueScale(xState, scaleX, fitsValue)
					: valueAxis === 'y'
						? rebinValueScale(yState, scaleY, fitsValue)
						: null;
			let fitted = false;
			let fit: [number, number] | null | undefined = undefined;
			let drivingTarget: [number, number] | null = null;
			let tweens = false;
			if (binnedAxis && valueAxis && valueState) {
				skipAxis = binnedAxis;
				fitted = fitsValue;
				if (fitted) {
					const binnedState = this.#scaleOf(binnedAxis);
					const target = (binnedState as ContinuousScaleState | null)?.domain?.target;
					drivingTarget = target ? [target[0], target[1]] : null;
					fit = this.#fitFromResult(valueAxis, drivingTarget);
					// A fitted value axis is registered by its fit alone. The whole
					// result's extent is not the window's (zoomed into a quiet stretch
					// it is the burst's), and two registrations under one id would
					// race to the scale.
					if (valueAxis === 'x') xState = null;
					else yState = null;
				}
				// Tweened only with the fit in hand: a fit that must be queried
				// lands later, and springs like any other. A catch-up does not
				// tween: its bars land at once, and the axis lands with them.
				tweens =
					(!fitted || fit !== undefined) &&
					rebinTweens(valueState.userDriven, this.#handle?.resultCause === 'catchUp');
				const catchUp = this.#instantFor;
				if (tweens) instantFor = (scale) => scale === valueState || catchUp(scale);
			}

			let domainResult!: ReturnType<typeof registerDataDerivedDomains>;
			const register = () => {
				domainResult = registerDataDerivedDomains(
					data,
					this.#channelsNeedingDataDomain,
					additionalChannels,
					skipAxis,
					this.#config.zeroBaseline,
					this.actualXScaleType,
					this.actualYScaleType,
					xState,
					yState,
					this.#bandDomainFromData,
					this.#bandScaleForDomain('x'),
					this.#bandScaleForDomain('y'),
					this.#markId,
					this.#placeExtent,
					instantFor,
					colorState,
					this.#transformCompiler.hasCategoryReducingTransforms(),
					this.#handle?.resultParts?.timeOrigins,
					this.#constantEnds
				);
			};
			// A change of unit: inside `discrete()` the value axis tweens its
			// render domain (every consumer glides linearly in pixels), and the
			// rebinning bars resolve in pixel space from the remap, so they hold
			// their height while it does.
			if (tweens && valueState) valueState.discrete(register);
			else register();
			this.#dataDerivedDomainsSet = domainResult.dataDerivedDomainsSet;
			this.#skipDomainUpdateForAxis = domainResult.skipDomainUpdateForAxis;

			if (fitted && valueAxis && valueState) {
				// The fit for this version is taken: drop a SQL fit still in flight
				// (it is at the old bin step), skip this version's debounced refit,
				// and let the driving-axis fit dedupe against this window.
				this.#fit.supersede(drivingTarget);
				if (fit !== undefined) {
					this.#fit.fittedAt(dv);
					if (fit) {
						// A change of unit, as the registration above.
						const apply = () =>
							this.#fit.apply(
								valueAxis,
								fit,
								drivingTarget,
								tweens || this.#instantFor(valueState)
							);
						if (tweens) valueState.discrete(apply);
						else apply();
					}
				} else if (!this.#transformCompiler.hasJSTransforms()) {
					// The result cannot answer (its rows are not the dense layout, as
					// past the dense row limit): ask the database now, not after the
					// refit's debounce, since nothing registered the new unit.
					this.#fit.fittedAt(dv);
					const snap = this.#handle?.resultCause === 'catchUp';
					void this.#fit.request(valueAxis, drivingTarget, true, snap);
				}
				// With JS transforms the fit reads the tooltip table, written after
				// this result: its write refits (FitDomain.onCopyWritten).
			}

			markDeferredScalesReady(
				this.#scaleMap,
				this.#channelsNeedingDataDomain,
				this.actualXScaleType,
				this.actualYScaleType
			);
		}
	}

	/**
	 * The identity key for a categorical axis, or null when it cannot be dimmed.
	 *
	 * The key is the source column name, or an expression's SQL text — the same
	 * string `requestScale` puts in `columnName` and therefore the scale's
	 * `sourceField`. Deriving both from one place is what stops scale
	 * identity and dim identity from diverging.
	 *
	 * Refused: bin() (values move with the viewport), and aggregate or
	 * window expressions, which are not a row-level value to group by.
	 */
	#identityKey(axis: 'x' | 'y'): { key: string; sql: string } | null {
		if (!isCategoricalType(this.#scaleTypeOf(axis))) return null;
		return identityKeyFor(this.#config.select[axis]);
	}

	#warnedFollow = false;

	/**
	 * Whether this mark follows its band axes instead of adding its categories to
	 * them (`contributeDomain={false}`). It cannot also choose its own categories
	 * or their order: a topN or a ranking would be what a follower exists not to
	 * do, and an explicit domain is a contribution. Such a mark is refused, once,
	 * and contributes as usual.
	 */
	get #followsDomain(): boolean {
		if (this.#reactiveConfig.contributeDomain !== false) {
			// The prop went back: what was refused is not asked for any more.
			if (this.#warnedFollow) {
				this.#warnedFollow = false;
				this.#resolve('follow');
			}
			return false;
		}
		const reason = this.#transformCompiler.hasCategoryReducingTransforms()
			? 'a category-reducing transform (topN)'
			: this.#rankingSort
				? 'a sort'
				: this.#reactiveConfig.domain
					? 'an explicit domain'
					: null;
		if (!reason) {
			if (this.#warnedFollow) {
				this.#warnedFollow = false;
				this.#resolve('follow');
			}
			return true;
		}
		if (!this.#warnedFollow) {
			this.#warnedFollow = true;
			this.#report(
				'follow',
				'warning',
				`contributes to its band axis as usual: contributeDomain={false} is not supported ` +
					`with ${reason}. A mark that follows its band axis cannot choose its own ` +
					`categories or their order.`
			);
		}
		return false;
	}

	/**
	 * The band scale of an axis, for registering this mark's categories on it:
	 * null for a mark that follows, so it registers nothing and withdraws what it
	 * had (the prop can change). The scale still draws the mark's rows, only those
	 * of categories it shows.
	 */
	#bandScaleForDomain(axis: 'x' | 'y'): BandScaleState | null {
		const scale = this.#scaleOf(axis) as BandScaleState | null;
		// Only a band axis has categories to follow; a value axis is
		// the mark's own.
		if (!isCategoricalType(this.#scaleTypeOf(axis)) || !this.#followsDomain) return scale;
		scale?.removeMark(this.#markId);
		return null;
	}

	/** What this mark's Other rows hold, and what is done with it. */
	readonly otherRows: OtherRows;

	/** What the mark is, for whether its Other bar splits; null before setup completes. */
	get #splitPlan(): SplitPlan | null {
		if (!this.setupComplete) return null;
		const markType = this.#transformConfig.markType;
		const length = markType === 'barx' ? this.#transformConfig.x : this.#transformConfig.y;
		return {
			markType,
			length,
			by: this.#transformCompiler.otherBy(),
			expr: length ? this.#config.select[length] : undefined,
			hasOther: this.#transformCompiler.hasSyntheticOtherBucket(),
			hasJsTransforms: this.#transformCompiler.jsTransforms.length > 0
		};
	}

	/** The band scales whose Other bucket this mark holds a claim on. */
	readonly #others: OtherClaims;

	/**
	 * The one writer of identity: the reactive copy the query parts read, and
	 * the transforms' copy on #transformConfig — the same object the compiler
	 * holds by reference, so transforms that run later see it.
	 */
	#setIdentity(identity: Record<string, ChannelIdentity> | null): void {
		this.#identity = identity;
		if (identity) this.#transformConfig.identity = identity;
		else delete this.#transformConfig.identity;
	}

	/**
	 * The axis whose rows are one per category, in category order — or null.
	 *
	 * The precondition for morphing: interpolating `from[i]` to `to[i]` means
	 * something only while row `i` is the same category in both. A query
	 * returning one row per surviving group does not give that — filter a
	 * category to nothing and every row after it shifts up — and interpolating
	 * across that produces values belonging to no category at all.
	 *
	 * It is also which axis is the BAND, which is everything a renderer needs:
	 * the band's channels carry ids that resolve through the slot table and are
	 * never mixed, the other axis's channels morph, and the band scale owns the
	 * clock both run on.
	 *
	 * A histogram's binned axis aligns too: one row per bin, in bin order. Its
	 * channels are bin edges rather than ids, still never mixed, and with no
	 * slot clock on a linear scale the mark's channels run on a clock of their
	 * own.
	 *
	 * The first channel of the transforms' alignment — `dense()`'s plan, over the
	 * same select and facts its `apply()` sees — so the conditions are written
	 * once. Derived rather than recorded at apply time: apply runs for every
	 * query assembled from this mark, not only the one whose rows reach the GPU.
	 */
	alignedBand: 'x' | 'y' | null = $derived.by(() => {
		const parts = this.#resolvedQueryParts;
		if (!parts) return null;
		// Identity setup fills in what dense() reads; see the field.
		void this.#identity;
		// Asked exactly as assembleQuery asks when it orders the query, so this and
		// the rows cannot disagree about which channel they are aligned on.
		const aligned = this.#transformCompiler.alignment(Object.keys(parts.selectDef), {
			groupKeys: parts.groupKeys,
			bins: parts.bins ?? null,
			// The window the queries are sent with: past the whole extent's row
			// limit, only a window pads.
			binWindow: this.#handle?.params.binWindow ?? null
		})?.[0];
		// A band is `x` or `y`; a binned axis aligns on its lower edge, `x1`.
		const axis = aligned?.[0];
		return axis === 'x' || axis === 'y' ? axis : null;
	});

	/** Whether a selection clause filters this mark now (what its next query would apply). */
	#filteredAtSetup(): boolean {
		const predicate = untrack(() => this.#filterGroup.selection.predicate(this.#route));
		return Array.isArray(predicate) ? predicate.length > 0 : predicate != null;
	}

	/**
	 * Build a query for fetchGlobalAggregates.
	 * Standalone assembly — doesn't depend on #resolvedQueryParts
	 * (which isn't available yet during Phase 1 setup).
	 */
	#buildQueryForAggregates(): Query | null {
		// Build raw query parts directly from config.select (no identity columns,
		// no bin resolution — scale states aren't ready yet during Phase 1).
		const { by, select } = this.#config;
		const parts = buildQueryParts(
			by && this.#entityRows.grouped ? groupedByEntity(select, by) : select,
			this.#config._orderConfig ?? null,
			this.#transformCompiler.hasSQLTransforms()
		);
		// Domains from the rows the mark draws: without what nulls="drop" leaves
		// out. This select is raw, so the filter is on the raw values.
		const q = assembleQuery({
			table: this.#config.table,
			parts,
			filter: this.#rawNullFilters(this.#config.select),
			transformCompiler: this.#transformCompiler
		});
		if (!q) return null;
		return Query.from(sql`(${q.toString()})`).select('*');
	}

	// ===========================================================================
	// PUBLIC API (consumed by mark components)
	// ===========================================================================

	/** The parts `buildQuery(opts)` assembles from: the held result's, else (or `current`) the mark's now. */
	#builtParts(opts: { current?: boolean } = {}): QueryParts | null {
		if (!opts.current && this.#handle?.resultParts) return this.#handle.resultParts;
		return this.#resolvedQueryParts;
	}

	/**
	 * The mark's query for the rows on screen, as SQL: the parts, bin window
	 * and selection filter of the result it holds (before its first, the
	 * current ones). What the tooltip table is written from, the viewport
	 * count wraps and the SQL fit reads: each describes the data drawn, so not
	 * a window set since, whose bins may be others.
	 *
	 * The engine's own assembly (`assembleMarkSQL`), so it cannot differ from
	 * what the mark's read selects, groups, pads or orders: a rolling mean has
	 * its window CTE here too. Without the REAL casts of that read: a tooltip
	 * shows these values, and a fit takes their extent. A registered mark's
	 * comes from the engine (`markSQL`), which answers for a read a preagg
	 * table served as for any other; a mark on its table's resident rows is
	 * not registered, and its query is assembled here, the same way.
	 *
	 * Null before setup completes (scale domains and time offsets aren't
	 * available yet).
	 *
	 * `current`: the current parts, window and filter instead, for the SQL fit,
	 * which answers for the view as it is: it takes over from the held result
	 * exactly when the view has moved past that result's window
	 * (#fitFromResult), and the current window is placed around the view.
	 */
	buildQuery(opts: { current?: boolean } = {}): string | null {
		if (!this.setupComplete) return null;
		// A query that cannot be assembled has no SQL to wrap: null, as before
		// setup. The mark's own read has said why, on its chart.
		try {
			if (this.#handle) {
				const sql = this.#queryEngine.markSQL(this.#markId, opts);
				if (sql !== undefined) return sql;
			}
			const parts = this.#resolvedQueryParts;
			if (!parts) return null;
			return assembleMarkSQL({
				table: this.#sourceTable,
				parts,
				schema: this.#schema,
				transformCompiler: this.#transformCompiler,
				filter: (this.#filterGroup.selection.predicate(this.#route) ?? []) as unknown[],
				binWindow: null,
				limit: this.#reactiveConfig.limit,
				cast: false
			});
		} catch {
			return null;
		}
	}

	/**
	 * The parts and the selection filter of the result the mark holds, as its
	 * query was sent with them (stamped by the engine); the current ones
	 * before a first result, and for a mark that is not registered. What is
	 * written beside the rows on screen (the tooltip table's casts, its tip
	 * expressions) is built from these, so it describes the same rows: not a
	 * brush moved, or parts replaced, while a newer query is in flight.
	 */
	#heldQuery(): { parts: QueryParts; filter: unknown[] } | null {
		const handle = this.#handle;
		const held = handle?.resultParts ?? null;
		if (held) return { parts: held, filter: (handle?.resultFilter ?? []) as unknown[] };
		const parts = this.#resolvedQueryParts;
		if (!parts) return null;
		return {
			parts,
			filter: (this.#filterGroup.selection.predicate(this.#route) ?? []) as unknown[]
		};
	}

	/**
	 * The mark's points inside a view, counted from the result it holds: for a
	 * grid, whose rows are every point the mark draws. `'ask'` for any other
	 * layout (raw rows are decimated before they are drawn; the database counts
	 * those, buildViewportCountQuery). `'wait'` for a binned mark before its
	 * first result: its result is a grid unless padding refuses it, which only a
	 * result can say, and asking the database meanwhile is the query this saves.
	 * The same rows the count query would count, without running the mark's
	 * query again to count them.
	 */
	countInView(xLo: number, xHi: number, yLo: number, yHi: number): HeldCount {
		if (this.#bins.size > 0 && this.dataVersion === 0) return 'wait';
		const layout = this.rowLayout;
		if (layout.kind !== 'grid') return 'ask';
		// Bins that follow the view, and can still refine: the points the view's
		// LEVEL is resolved for, not the ones in the view this moment. Within a
		// level the points spread by up to a rebin ratio before the next level
		// closes them up, so a count of the moment made the dots come and go with
		// every level. Held at their finest, the bins stop following, and the
		// points are counted as they are: dots then mean the finest bins.
		const nominal = this.#bins.nominalSteps();
		if (nominal !== null && this.#bins.held !== 'finest') return nominal * layout.series;
		const data = this.data;
		const x = data?.getColumn('x') as ArrayLike<number> | null | undefined;
		if (!data || !x) return 'ask';
		const y = (data.getColumn('y') as ArrayLike<number> | null) ?? null;
		// The rows count their time channels from their query's origin.
		const ox = this.#heldTimeOrigin('x') ?? 0;
		const oy = this.#heldTimeOrigin('y') ?? 0;
		return countRowsInView(x, y, xLo - ox, xHi - ox, yLo - oy, yHi - oy);
	}

	/**
	 * This lifecycle replaces one the mark already had: a channel, a transform
	 * or a scale changed while the mark stayed mounted (LifecycleMount says, at
	 * once after constructing it; the setup that reads this is asynchronous).
	 * Its first bins are then planned at the field's whole extent, not at the
	 * chart's view: the view may still be the one of what the mark showed
	 * before. A scale that is the chart's own, or a named group's, outlives a
	 * column switch, and a histogram switched from a column of tens to one of
	 * thousands was binned for a view a few units wide.
	 */
	replacesPredecessor(): void {
		this.#seedsBinView = false;
	}

	/** The mark's lazy density host, or null when no consumer needs density. */
	get densityHost(): DensityHost | null {
		return this.#densityHost;
	}

	/**
	 * Ensure the lazy density host exists. Only marks with a live density
	 * consumer (auto-dots, onLODChange) call this; marks that do not need
	 * density pay zero frame callbacks and zero queries.
	 */
	ensureDensity(): DensityHost | null {
		if (this.#destroyed) return null;
		const gpu = this.#chartContext.gpuCoordinator;
		if (!gpu) return null;
		if (this.#densityHost) return this.#densityHost;
		const host = new DensityHost(gpu, this.#chartContext, this.#queryEngine, {
			callerId: this.#markId,
			countQueryBuilder: (xLo, xHi, yLo, yHi) => this.buildViewportCountQuery(xLo, xHi, yLo, yHi),
			countInView: (xLo, xHi, yLo, yHi) => this.countInView(xLo, xHi, yLo, yHi),
			version: () => this.dataVersion
		});
		this.#densityHost = host;
		return host;
	}

	/** Tear down the density host when no consumer needs it anymore. */
	releaseDensity(): void {
		if (!this.#densityHost) return;
		this.#densityHost.destroy();
		this.#densityHost = null;
	}

	/**
	 * Build a viewport count query for DensityHost LOD measurement: the
	 * mark's rows within the given viewport bounds. A mark of raw rows counts
	 * a lean read of them (rawRowsInViewSource: x and y, no order, its base
	 * table when nothing it filters is an id). Each reads only the source
	 * rows in the view's x-range where its x is a row's own value
	 * (view-count.ts): a grouped or windowed mark then runs its own query
	 * over those rows, unordered. Any other wraps its whole query.
	 * Filters on `x`, so only for a mark with one (LineMark).
	 */
	buildViewportCountQuery(xLo: number, xHi: number, yLo: number, yHi: number): string | null {
		const pushed = this.#viewCountSource(xLo, xHi);
		const sqlStr = pushed ?? this.buildQuery();
		if (!sqlStr) return null;
		// The view less what the rows' time channels count from: the current
		// parts' (the pushed read), else the ones buildQuery took.
		const origins = (pushed ? this.#resolvedQueryParts : this.#builtParts())?.timeOrigins;
		const ox = origins?.x ?? 0;
		const oy = origins?.y ?? 0;

		const parts: string[] = [`SELECT COUNT(*) AS cnt FROM (${sqlStr}) AS _vp`];
		const conditions: string[] = [`_vp.x BETWEEN ${xLo - ox} AND ${xHi - ox}`];
		if (isFinite(yLo) && isFinite(yHi)) {
			conditions.push(`_vp.y BETWEEN ${yLo - oy} AND ${yHi - oy}`);
		}
		parts.push(`WHERE ${conditions.join(' AND ')}`);
		return parts.join(' ');
	}

	/**
	 * The rows a count in a view reads, short of wrapping the mark's whole
	 * query: a raw-row mark's lean read (rawRowsInViewSource), or a grouped
	 * or windowed mark's own query over the source rows in the view's
	 * x-range, unordered (view-count.ts). Null where neither applies.
	 */
	#viewCountSource(xLo: number, xHi: number): string | null {
		if (!this.setupComplete) return null;
		const parts = this.#resolvedQueryParts;
		if (!parts) return null;
		// The author's transforms, a filter() included (it drops rows), and
		// a ranking sort: not the ones every mark is given (rawRowsInViewSource).
		const rowsTransformed =
			(this.#config.transforms ?? []).some((t) => t.stage === 'sql') || !!this.#rankingSort;
		const opts = {
			table: this.#sourceTable,
			parts,
			schema: this.#schema,
			transformCompiler: this.#transformCompiler,
			filter: (this.#filterGroup.selection.predicate(this.#route) ?? []) as unknown[],
			binWindow: null,
			limit: this.#reactiveConfig.limit,
			cast: false
		};
		try {
			const view = viewXPredicate(parts, xLo, xHi, {
				originSeconds: this.#timeOrigin('x'),
				limit: this.#reactiveConfig.limit,
				rowsTransformed
			});
			const raw = rawRowsInViewSource(
				opts,
				this.#config.table,
				rowsTransformed,
				view ? [view] : []
			);
			if (raw || !view) return raw;
			return assembleMarkSQL({
				...opts,
				parts: { ...parts, orderChannels: null },
				filter: [...opts.filter, view]
			});
		} catch {
			// Not assembled: the count wraps the mark's own query, as before.
			return null;
		}
	}

	/**
	 * Which channel carries this mark's measure, for the transforms that rank or
	 * divide by it (transforms/value-axis.ts). From the chart's resolved scale
	 * types, the ones its rows are drawn on, as #categoricalChannels reads them;
	 * the mark's declared requirements until the chart has resolved them.
	 */
	get #valueAxis(): 'x' | 'y' {
		const resolved = this.#chartContext.scaleTypes;
		const declared = this.#config.scaleRequirements;
		return markValueAxis(
			this.#config.markType,
			resolved?.x ?? declared?.x?.type,
			resolved?.y ?? declared?.y?.type
		);
	}

	/**
	 * The bins on `axis` as planned now for the view `lo..hi`, at the multiplier
	 * just set, in words: not the last result's, which a wheel tick has not
	 * re-queried yet. In the chart axis's format.
	 */
	#plannedBinsText(
		words: typeof binIntervalText,
		axis: 'x' | 'y',
		lo: number,
		hi: number
	): string | null {
		const planned = this.#bins.padding({ axis, domain: [lo, hi] });
		const bins = planned?.[`${axis}1`] ?? planned?.[axis] ?? planned?.[`${axis}2`];
		if (!bins) return null;
		const state = this.#scaleOf(axis);
		const format = this.#chartContext.axisFormat?.(axis) ?? null;
		return words(bins, (v, resolution) =>
			state && 'formatValue' in state
				? (state as ContinuousScaleState).formatValue(v, format, resolution)
				: String(v)
		);
	}

	/** The chart's scale on an axis: read through, never a copy (it may not be resolved yet). */
	#scaleOf(axis: 'x' | 'y'): ScaleStateInstance | null | undefined {
		return axis === 'x' ? this.#chartContext.xScaleState : this.#chartContext.yScaleState;
	}

	/** The chart's resolved scale type on an axis. */
	#scaleTypeOf(axis: 'x' | 'y'): string {
		return axis === 'x' ? this.actualXScaleType : this.actualYScaleType;
	}

	get actualXScaleType(): string {
		return this.#chartContext.scaleTypes?.x || 'linear';
	}

	get actualYScaleType(): string {
		return this.#chartContext.scaleTypes?.y || 'linear';
	}

	get markId(): string {
		return this.#markId;
	}

	get tooltipTableName(): string {
		return this.#tooltipTable.name;
	}

	/** A picked mark with rows to pick: true from its first result on, whatever follows. */
	#pickable: boolean = $derived.by(() => this.picksRows && this.dataVersion > 0);

	/**
	 * Whether a hover picks the mark's row now, and does not look it up
	 * (MarkLifecycleV2Config.picked). A large scatter with a tip expression (an
	 * aggregate, a window) looks it up still: only the copy has those.
	 */
	picksRows: boolean = $derived.by(() => {
		const { picked } = this.#config;
		if (picked !== 'culled') return !!picked;
		return tooltipLookup.pick && this.culled && Object.keys(this.#getTipExtras()).length === 0;
	});

	get tooltipEnabled(): boolean {
		return (
			this.#reactiveConfig.tooltip !== false &&
			(this.#tooltipTable.ready || this.#readsTable || this.#pickable)
		);
	}

	/**
	 * Whether a hover reads the mark's table itself (tooltipSource) rather than
	 * a copy of its rows: it draws its table's resident rows, so its rows are
	 * the table's under its own clauses. Not with a tip expression (an
	 * aggregate or window), which the copy computes beside the rows. Nor on a
	 * band axis, where the lookup is by a category's id, which only the copy has. Whether
	 * a tooltip is on is tooltipEnabled's: a mark with none writes no copy
	 * either (a fit reads the copy only through JS transforms, never resident).
	 */
	#readsTable: boolean = $derived.by(
		() =>
			!tooltipLookup.copy &&
			this.resident !== null &&
			!this.#onBandAxis &&
			Object.keys(this.#getTipExtras()).length === 0
	);

	/**
	 * The hover lookup over the table itself, for TooltipManager: one object
	 * for the mark's life, its query built at each hover, so it reads the
	 * clauses in force then. While the mark draws a result it gives none, and
	 * the lookup reads the copy (`tooltipTableName`).
	 */
	get tooltipSource(): TooltipSource {
		return (this.#tooltipSource ??= {
			from: (box) => this.#tooltipFrom(box)
		});
	}
	#tooltipSource: TooltipSource | null = null;

	/** Whether a column of the table holds integers, by its SQL type (TINYINT to HUGEINT, unsigned too). */
	#isIntegerColumn = (column: string): boolean =>
		INTEGER_SQL_TYPE.test(this.#schema?.get(column)?.sqlType ?? '');

	/**
	 * The lookup over the base table (tableLookupSql), WHERE the rows the mark
	 * draws: its own predicate (`filter()`, `nulls="drop"`), then each clause
	 * that filters it as its mask evaluates it (maskedClauseSql: an interval in
	 * f32, as the GPU compares it, so a row at a brush's edge is found exactly
	 * when it is drawn). Read at the hover, so a clause that just moved is in it.
	 */
	#tooltipFrom(box: TooltipBox): string | null {
		if (!this.#readsTable) return null;
		const select = this.#resolvedSelect;
		if (!select) return null;
		const where: string[] = [];
		const own = this.#ownPredicate;
		if (own !== null) where.push(own);
		this.#selectionMask.clauseSql(where);
		return tableLookupSql({
			table: this.#config.table,
			select,
			where,
			box,
			isInteger: this.#isIntegerColumn,
			timeOrigins: { x: this.#timeOrigin('x'), y: this.#timeOrigin('y') }
		});
	}

	/**
	 * What the mark's rows are of, for a picked one to be read by (pickedRow):
	 * the result, and what its time channels count from. In the commit that
	 * draws them (RendererCommit.rows), so a row is read from the result it was
	 * drawn from.
	 */
	drawnRows: DrawnRows | null = $derived.by(() => {
		if (!this.picksRows) return null;
		if (this.resident) {
			const tableVersion = this.#columns.held?.tableVersion;
			return tableVersion === undefined ? null : { table: this.#config.table, tableVersion };
		}
		return this.#resultRows;
	});

	/** The result's rows, to read one of: null before the first, and of a table's. */
	#resultRows: ResultRows | null = $derived.by(() => {
		const data = this.data;
		if (!data) return null;
		const origins = untrack(() => this.#builtParts()?.timeOrigins) ?? {};
		if (!this.#config.bandSpread && !this.#curveTip) return { data, origins };
		// With the rows, which a rebin may hold on screen after a newer result.
		const windowed = (this.#handle?.resultWindow ?? null) !== null;
		return { data, origins, bins: { layout: this.rowLayout, windowed } };
	});

	/** What the tooltip of a kde() or a density histogram adds (distribution-tip.ts); null for any other mark. */
	#curveTip = $derived.by(() => {
		const { select, transforms, _orderConfig } = this.#config;
		return curveTip(select, transforms ?? [], _orderConfig?.seriesChannel ?? null);
	});

	/**
	 * What a distribution's tooltip has beside its columns, or null for any other
	 * mark: names for the channels drawn as something else than their field (none
	 * for smoothed counts), and what completes a row looked up.
	 */
	get tooltipExtras(): {
		fields: Record<string, string>;
		complete: (row: Record<string, unknown>) => Record<string, unknown>;
	} | null {
		const tip = this.#curveTip;
		return tip && { fields: tip.fields, complete: this.#withShare };
	}

	/** A row looked up in the tooltip table, with how much of its curve lies below it. */
	#withShare = (found: Record<string, unknown>): Record<string, unknown> => {
		const tip = this.#curveTip;
		const rows = tip?.share ? this.#resultRows : null;
		if (!tip || !rows) return found;
		const row = resultRowOf(rows, found, tip.columns);
		return withShare(found, row === null ? null : shareBelow(rows, row, tip.columns), tip.share);
	};

	/**
	 * A picked row as a tooltip lookup gives it: of a result, read (pickedRow);
	 * of the table, fetched, or null once the table is another. A tip expression
	 * (an aggregate or a window) is in neither: said once, and left out.
	 */
	async readPicked(
		rows: DrawnRows,
		row: number,
		hover: boolean
	): Promise<{ row: Record<string, unknown>; types: FieldTypes } | null> {
		if (Object.keys(this.#getTipExtras()).length > 0) {
			this.#log(
				'tooltip-extras',
				'warning',
				'shows its tooltip without its tip expressions: they are not read for grouped or jittered marks and violins yet.'
			);
		}
		if ('data' in rows) return pickedRow(rows, row);
		const { table, tableVersion } = rows;
		const engine = this.#queryEngine;
		const select = this.#resolvedSelect;
		const specs = this.#residentSpecs;
		if (!select || !specs || typeof specs === 'string') return null;
		const ids: Record<string, { keySql: string; dim: string }> = {};
		for (const channel in specs) {
			const spec = specs[channel];
			if (spec.encoding === 'id') ids[channel] = spec;
		}
		const isCurrent = () => engine.tableVersion(table) === tableVersion;
		if (!isCurrent()) return null;
		const sql = tableRowSql({
			table,
			select,
			ids,
			row,
			timeOrigins: { x: this.#timeOrigin('x'), y: this.#timeOrigin('y') }
		});
		// A hover's takes the place of an older one waiting; a click's is its own.
		const callerId = hover ? `tooltip:${this.#markId}` : undefined;
		const result = await engine.query(sql, { callerId, cache: false });
		const found = result.get(0) as Record<string, unknown> | undefined;
		return found && isCurrent() ? { row: { ...found }, types: temporalColumns(result) } : null;
	}

	get channelFieldMap(): Record<string, string> {
		return buildChannelFieldMap(this.#config.select);
	}

	/**
	 * The step of a numeric `bin()` channel in the rows on screen, or null for
	 * any other channel. Reactive: read again when a rebin's result lands.
	 */
	binStepOf(channel: string): number | null {
		void this.dataVersion;
		const bins = this.#builtParts()?.bins?.[channel];
		return bins?.kind === 'number' ? bins.alpha : null;
	}

	/** The axes this mark's values are not in the units of (TransformCompiler.rescalesAxis). */
	get offScaleAxes(): { x: boolean; y: boolean } {
		return {
			x: this.#transformCompiler.rescalesAxis('x'),
			y: this.#transformCompiler.rescalesAxis('y')
		};
	}

	// --- Selection routing ---

	/**
	 * The identity keys of the categorical fields this mark's renderer reads
	 * selection activity for, sorted: its ordinal colour, its band axes and a
	 * line's or area's own `by`, as activity-reads.ts says the renderer reads
	 * them. A categorical selection on one of these dims the mark; on any other
	 * field it filters it.
	 */
	#reads: readonly string[] = $derived.by(() => {
		// Again once identity setup has run: the scales' identity keys are plain
		// fields, and setup itself asks for the route (#filteredAtSetup) before
		// they have any. Kept from then, a mark was filtered by a click on a
		// field it draws by.
		void this.#identity;
		const renderer = rendererForMark(this.#config.markType);
		if (!renderer) return NO_READS;
		const color = this.#colorScaleState;
		const bandKey = (axis: 'x' | 'y'): string | null => {
			if (!isCategoricalType(this.#scaleTypeOf(axis))) return null;
			const band = this.#scaleOf(axis) as BandScaleState | null;
			return band?.identityKey ?? null;
		};
		// The series is a field of its own only on a separate channel (`by`);
		// without one, the series channel is the colour channel, read above.
		const ownSeries = this.#roles.ownSeries !== null;
		const seriesKey = ownSeries ? (this.#seriesScaleState?.identityKey ?? null) : null;
		return readsForResponse(
			this.#reactiveConfig.selectionResponse,
			readsFor(
				activityReads(
					renderer,
					this.#config.ruleExtent ?? false,
					this.#config.bandSpread?.band ?? null
				),
				{
					color: color?.isOrdinal ? color.identityKey : null,
					x: bandKey('x'),
					y: bandKey('y'),
					series: seriesKey,
					// A grouping field of its own travels as the series does (groupedConfig).
					group: this.#config.groupChannel ? seriesKey : null
				}
			)
		);
	});

	/** `#reads` as one string, so the registration effect re-runs only on a real change. */
	#readsKey: string = $derived(this.#reads.join('\u001f'));

	/** Built at registration; the engine and every predicate call hold this object. */
	#route: MarkRoute = $derived.by(() => {
		// By the reads' contents (a string), not the array: reads rebuilt the
		// same are the same route, and the engine keeps the object it was given.
		void this.#readsKey;
		const response = this.#reactiveConfig.selectionResponse;
		return untrack(() => ({ reads: this.#reads, chart: this.#chartContext.config, response }));
	});

	/**
	 * The page-wide index of this mark's filter group. Its renderer stores it in
	 * MarkConstants to read its group's run of each field's activity block.
	 */
	get groupIndex(): number {
		// NO_GROUP for selectionResponse 'filter', which never dims.
		return groupIndexForResponse(this.#reactiveConfig.selectionResponse, this.#filterGroup.index);
	}

	/**
	 * The data version that lands without animating, or 0: a catch-up result
	 * (the chart came back into view stale), a change nobody just made. A
	 * version, not a flag: the cause stays set until the next result, and a
	 * renderer lands only its FIRST write of this version. Later writes of the
	 * same data (an Other split on a click, a JS transform's parameter) are
	 * changes someone just made, and animate. Reactive through `dataVersion`,
	 * which the cause is set with.
	 */
	get landsFor(): number {
		return this.#handle?.resultCause === 'catchUp' ? this.dataVersion : 0;
	}

	/**
	 * The version of the rows the mark draws (#rowsVersion): a result, or a JS
	 * transform's parameter changing its values. What a path renderer lands
	 * by (rowsLandFor), so a param's change can land too.
	 */
	get rowsVersion(): number {
		return this.#rowsVersion;
	}

	/**
	 * The rows version that lands without animating, or 0, in rowsVersion's
	 * units: a catch-up result's rows, unless a param has changed them since
	 * (landsFor); and a change a Shift+scroll step made (a bandwidth scrubbed
	 * by the wheel follows it at once, per pixel). A param changed any other
	 * way (the palette, a toggle, the app) morphs, as a click's change does.
	 */
	get rowsLandFor(): number {
		const rows = this.#rowsVersion;
		if (rows !== 0 && rows === this.#scrubLands) return rows;
		if (this.#handle?.resultCause === 'catchUp' && this.#reparamDv !== this.dataVersion)
			return rows;
		return 0;
	}

	/**
	 * Whether a scale's change from the current result lands at once: a
	 * catch-up result, on a scale no other visible chart draws. Asked as the
	 * result is applied, since visibility moves during a scroll.
	 */
	#instantFor = (scale: object): boolean =>
		this.#handle?.resultCause === 'catchUp' && !this.#chartContext.shownElsewhere(scale);

	/**
	 * Moves when what the mark draws changes: a result arriving, or its
	 * table's columns becoming what is drawn (`resident`). It only grows,
	 * through a change from one to the other too.
	 */
	get dataVersion(): number {
		return this.#versionBase + (this.#handle?.dataVersion ?? 0) + this.#residentVersion;
	}

	/** The query parts last registered with the engine: what its reads are built from. */
	#registeredParts: QueryParts | null = null;

	/**
	 * Whether the result this mark holds is its query's as that query is NOW:
	 * the parts it would build today are the ones registered, and no read of
	 * them is in flight. Asked, not followed (plain state, and the parts are
	 * derived on demand): for whoever waits for "what was asked for is what is
	 * drawn", as a smoothing overlay does before it is taken down.
	 *
	 * Errs towards yes where a read was never sent (a mark off screen is not
	 * re-queried): there is then nothing to wait for.
	 */
	get resultIsCurrent(): boolean {
		// Resident GPU columns: current once the columns are held and shown, and
		// any active selection mask is ready (no query handle in flight).
		if (this.resident) {
			return !this.#selectionMask.masked || !!this.#selectionMask.drawn?.ready;
		}
		const handle = this.#handle;
		if (!handle || !handle.arrowTable) return false;
		return this.#registeredParts === this.#resolvedQueryParts && handle.queriesInFlight === 0;
	}

	/**
	 * The table's rows for a mark binned on x and y, which a suggestion to
	 * show it as a scatter weighs; counted after setup, not awaited by it.
	 * Plain: read only when a suggestion is weighed.
	 */
	#binnedTableRows: number | null = null;

	/** What suggestions to show this mark another way ask of it (MarkSuggestionFacts). */
	#suggestionFacts(): MarkSuggestionFacts {
		const limits = this.#chartContext.gpuCoordinator?.device?.limits;
		return {
			binnedFillInView: this.#binnedFillInView(),
			tableRows: this.#binnedTableRows,
			maxResidentRows: limits ? maxResidentRows(limits) : null,
			plotArea: this.#plotArea()
		};
	}

	/**
	 * The colour channel summed over the bins that meet the view, on a mark
	 * binned on x and y; null otherwise. A bin's extent on an axis spans its
	 * bin channels there (Bins.channelsOf: a rect's two edges, or a bar's
	 * one). One pass over the bins (screen-bounded, not the rows).
	 */
	#binnedFillInView(): number | null {
		const xs = this.#bins.channelsOf('x');
		const ys = this.#bins.channelsOf('y');
		if (xs.length === 0 || ys.length === 0) return null;
		const data = this.data;
		const x = this.#viewOf(this.#chartContext.xScaleState);
		const y = this.#viewOf(this.#chartContext.yScaleState);
		if (!data || !x || !y) return null;
		const column = (ch: string) => data.getColumn(ch) as ArrayLike<number> | null;
		const xa = column(xs[0]);
		const xb = column(xs[xs.length - 1]);
		const ya = column(ys[0]);
		const yb = column(ys[ys.length - 1]);
		const fill = data.getColumn(this.#roles.color) as ArrayLike<number | bigint> | null;
		if (!xa || !xb || !ya || !yb || !fill) return null;
		let sum = 0;
		for (let i = 0; i < data.length; i++) {
			if (Math.max(xa[i], xb[i]) < x[0] || Math.min(xa[i], xb[i]) >= x[1]) continue;
			if (Math.max(ya[i], yb[i]) < y[0] || Math.min(ya[i], yb[i]) >= y[1]) continue;
			const v = Number(fill[i]);
			if (Number.isFinite(v)) sum += v;
		}
		return sum;
	}

	/** The plot's area in CSS pixels, or null before layout. */
	#plotArea(): number | null {
		const area = (this.#chartContext.innerWidth ?? 0) * (this.#chartContext.innerHeight ?? 0);
		return area > 0 ? area : null;
	}

	/** A continuous axis's view (its domain's target), or null. */
	#viewOf(state: unknown): readonly [number, number] | null {
		const target = (state as { domain?: { target?: [number, number] } } | null)?.domain?.target;
		if (!target) return null;
		const lo = Number(target[0]);
		const hi = Number(target[1]);
		return Number.isFinite(lo) && Number.isFinite(hi) && lo < hi ? [lo, hi] : null;
	}

	/**
	 * Whether the mark is still reading what it asked for: its setup queries
	 * (schema, domains, identity) in flight, a query of its handle in flight,
	 * its resident columns held but not yet on the GPU, or their selection
	 * mask not yet drawn. Asked, not followed: for a crossfade telling a slow
	 * read from a stall.
	 */
	get reading(): boolean {
		if (this.#setupInFlight !== null) return true;
		if ((this.#handle?.queriesInFlight ?? 0) > 0) return true;
		if (this.#columns.held !== null && !this.#columns.landed) return true;
		return !!this.resident && this.#selectionMask.masked && !this.#selectionMask.drawn?.ready;
	}

	/**
	 * The result as the JS transforms take it: one accessor a result, so its
	 * columns are read once (ArrowDataAccessor's cache) and a parameter's
	 * scrub, which reruns `data` on the same result, reads none again and
	 * fills no constant again. A new result replaces it, and its arrays go
	 * with it.
	 */
	#baseData: DataAccessor | null = $derived.by(() => {
		const arrow = this.#handle?.arrowTable;
		if (!arrow) return null;

		// The query's select names its columns by channel: x, y, fill, …
		const accessor = new ArrowDataAccessor(arrow);
		if (!this.#transformCompiler.hasJSTransforms()) return accessor;

		// Constant channels as overlays, for the JS transforms to read
		const constants = this.#config.constants;
		if (!constants) return accessor;
		const overlays: Record<string, Float32Array> = {};
		for (const key in constants) {
			if (!accessor.hasColumn(key)) {
				const arr = new Float32Array(accessor.length);
				arr.fill(constants[key]);
				overlays[key] = arr;
			}
		}
		return Object.keys(overlays).length > 0 ? accessor.withOverlays(overlays) : accessor;
	});

	// Processed data with JS transforms applied — reads from MarkHandle
	data: DataAccessor | null = $derived.by(() => {
		const accessor = this.#baseData;
		if (!accessor) return null;

		// Fast path: no JS transforms
		if (!this.#transformCompiler.hasJSTransforms()) {
			return accessor;
		}

		// Getters: a scale is read, and so tracked, only by a transform that uses
		// it (a band's width, say; the stacks, none). Read here, both scales were
		// dependencies of every mark with a JS transform, and one animating (a
		// pan, a zoom) reran the transforms every frame with no data changed.
		const chart = this.#chartContext;
		// The result's grid, as the query padded it: what a pass along its bins
		// (kde) walks. Worked out before the transforms, which may change values
		// but not the rows.
		const rowLayout = this.#declaredLayout(this.#gridOf(accessor));
		return this.#transformCompiler.applyToData(
			accessor,
			this.#transformConfig,
			{
				get x() {
					return chart.xScale;
				},
				get y() {
					return chart.yScale;
				}
			},
			{ rowLayout }
		);
	});

	/** Facet index data for GPU upload. */
	facetData: Float32Array | null = $derived.by(() => {
		if (!this.#chartContext.fx || !this.data) return null;
		const raw = this.data.getColumn('__facet');
		if (!raw) return null;
		// The facet's ids, cast to REAL in the query: a Float32Array as it is, or refused.
		return f32ForGpu(raw, `${this.#markId}:__facet`);
	});

	/**
	 * The fill's pinned values, as a key: what a stack's series order
	 * (MarkConfig.seriesOrder) follows. The values, not their ids: they are
	 * known from the props before identity lands, so the key changes only when
	 * the author pins another order, and only that re-queries.
	 */
	#pinnedFillKey: string = $derived.by(() => {
		const color = this.#colorScaleState;
		if (!color) return '';
		void color._version;
		return color.pinnedDomain?.map((v) => String(v)).join('\u0000') ?? '';
	});

	/**
	 * For tests: the scales this mark readies and extends (its scale map), by
	 * id and readiness.
	 */
	debugScales(): Record<string, { id: string | null; ready: boolean | null }> {
		const out: Record<string, { id: string | null; ready: boolean | null }> = {};
		for (const [alias, scale] of Object.entries(this.#scaleMap)) {
			out[alias] = {
				id: (scale as { id?: string } | null)?.id ?? null,
				ready: scale?.ready ?? null
			};
		}
		return out;
	}

	/**
	 * Whether this mark's scales can be drawn against. Every mark component gates
	 * its renderer on it, so a chart whose scales are not usable has no layers
	 * and draws nothing.
	 *
	 * READINESS OF SCALE STATE, and nothing else — which is the boundary worth
	 * knowing, because it reads like a general "is this chart safe to draw" and
	 * is not. It says the scale objects exist, are ready, and have a domain. It
	 * says nothing about the COORDINATOR's view of them: which scale a chart's
	 * shaders actually resolve through when they run.
	 *
	 * Those are different failures, and the second one is invisible from here. A
	 * chart can pass every check in this getter — right scale, right domain,
	 * right slot table, right axis — and still render every mark through another
	 * chart's band layout, because nothing is UNREADY; something derived from
	 * the scale has gone stale on the way to the GPU. Gating harder cannot catch
	 * that, whatever the gate.
	 *
	 * How the coordinator holds that view is its business and has changed: today
	 * it is an index cached in the chart's frame uniform, kept true by
	 * reconciling it per frame rather than by pushing it on every writer, and
	 * the immediates work replaces it with the scale's params written into the
	 * pass, where there is no cache to go stale. What does not change is the
	 * boundary — this getter answers for the scale, not for what the shader
	 * reads.
	 */
	gpuReady: boolean = $derived.by(() => {
		if (!this.setupComplete) return false;

		const xSS = this.#chartContext.xScaleState;
		const xReady = isCategoricalType(this.actualXScaleType)
			? (xSS as BandScaleState | null | undefined)?.isReadyForGPU
			: xSS?.ready;

		if (this.#config.parallelMode) {
			if (!xReady) return false;
			for (const [key, scale] of Object.entries(this.#scaleMap)) {
				if (key === 'x' || key === 'y') continue;
				if (scale && !scale.ready) return false;
			}
			return true;
		}

		if (!this.#chartContext.scalesReady) return false;

		const ySS = this.#chartContext.yScaleState;
		const yReady = isCategoricalType(this.actualYScaleType)
			? (ySS as BandScaleState | null | undefined)?.isReadyForGPU
			: ySS?.ready;

		return !!(xReady && yReady);
	});

	// ===========================================================================
	// SCALE SETTERS (called by MarkColor, MarkSize, MarkSeries)
	// ===========================================================================

	setColorScale(colorScaleState: ColorScaleState): void {
		this.#colorScaleState = colorScaleState;
	}

	setSeriesScale(seriesScaleState: ColorScaleState): void {
		this.#seriesScaleState = seriesScaleState;
	}

	setSizeScale(sizeScaleState: SizeScaleState): void {
		this.#sizeScaleState = sizeScaleState;
	}

	// ===========================================================================
	// HELPERS
	// ===========================================================================

	#getFieldName(channel: string): string {
		if (this.#config.select[channel] != null) return channel;
		const constants = this.#config.constants;
		if (constants && constants[channel] != null) return channel;
		if (channel === 'x') {
			if (this.#config.select.x2 != null) return 'x2';
			if (this.#config.select.x1 != null) return 'x1';
			if (constants?.x2 != null) return 'x2';
			if (constants?.x1 != null) return 'x1';
		}
		if (channel === 'y') {
			if (this.#config.select.y2 != null) return 'y2';
			if (this.#config.select.y1 != null) return 'y1';
			if (constants?.y2 != null) return 'y2';
			if (constants?.y1 != null) return 'y1';
		}
		return channel;
	}

	// ===========================================================================
	// TOOLTIP
	// ===========================================================================

	/**
	 * The statements that write the tooltip table's copy of the rows this mark
	 * draws (tooltip-copy.ts), or null: nothing to write yet. From its own
	 * query; from its rows when JS transforms follow the query, whose rows are
	 * then not the query's.
	 */
	#tooltipCopy(table: string): string | string[] | null {
		if (this.#transformCompiler.hasJSTransforms()) {
			const data = this.data;
			return data ? copyFromRows(table, data, this.#handle?.resultParts?.timeOrigins) : null;
		}
		const query = this.buildQuery();
		if (!query) return null;
		return copyFromQuery({
			table,
			query,
			select: this.#config.select,
			// The select the copied query was built from: the held result's.
			resolved: this.#heldQuery()?.parts.selectDef ?? {},
			idChannels: this.#heldQuery()?.parts.categoricalKeys,
			schema: this.#schema,
			sorted:
				typeof this.#reactiveConfig.tooltip === 'object' &&
				this.#reactiveConfig.tooltip.sortTable === true,
			gaps: !!this.#transformConfig.gaps,
			timeOrigins: this.#heldQuery()?.parts.timeOrigins
		});
	}

	/** Extract expression nodes from the tip prop as { label: exprNode } pairs. */
	#getTipExtras(): Record<string, unknown> {
		const extras: Record<string, unknown> = {};
		const tipEntries = this.#reactiveConfig.tip;
		if (!tipEntries) return extras;
		for (const entry of tipEntries) {
			if (entry === '*' || typeof entry === 'string') continue;
			if (isLabeledTipEntry(entry)) {
				if (isNode(entry.value)) {
					extras[entry.label] = entry.value;
				}
				continue;
			}
			if (!isNode(entry)) continue;
			const label = buildExpressionLabel(entry);
			if (label) extras[label] = entry;
		}
		return extras;
	}

	/**
	 * The statement that merges tip expression extras into the tooltip table:
	 * aggregates computed against the source table under the same GROUP BY as
	 * the main query, and the table rebuilt with them (tipExtrasStatement).
	 */
	#tipExtrasStatement(table: string, tipExtras: Record<string, unknown>): string | null {
		// Of the rows the copy holds: a brush moved since, with its result still
		// in flight, would put the new selection's aggregates beside the old
		// one's rows.
		const held = this.#heldQuery();
		if (!held) return null;
		return (
			tipExtrasStatement({
				tooltipTable: table,
				table: this.#sourceTable,
				parts: held.parts,
				tipExtras,
				filter: held.filter,
				transformCompiler: this.#transformCompiler
			}) ?? null
		);
	}

	// ===========================================================================
	// FIT DOMAIN
	// ===========================================================================

	/**
	 * The channels whose extent the mark's own query computes for its fit
	 * (`fitExtent`), or null: a fit driven by a band axis (bars on categories, a
	 * topN or a sort), on a mark with no bins (whose fit reads its bins,
	 * #fitFromResult) and no JS transforms (whose channels are not the query's).
	 * Read when the query is assembled and tracked by the re-query effect, so it
	 * reads only what is fixed when the lifecycle is built: the resolved fit and
	 * the DECLARED scale type of the driving axis. The chart's resolved types
	 * arrive after the first query, and a spec that changed then would send a
	 * second one. Not the fit's mode, which needs no query.
	 */
	#fitExtentChannels(): readonly string[] | null {
		const fit = this.#reactiveConfig.fitDomain;
		const compiler = this.#transformCompiler;
		if (!fit || !compiler || compiler.hasJSTransforms()) return null;
		if (this.#bins.size > 0) return null;
		const drivingAxis = fit.axis === 'y' ? 'x' : 'y';
		const driving = this.#config.scaleRequirements?.[drivingAxis]?.type;
		if (driving !== 'band') return null;
		return this.#getFitDomainChannels(fit.axis, this.#fitIncludesTransformChannels());
	}

	#getFitDomainChannels(axis: 'x' | 'y', includeTransformChannels: boolean): string[] {
		return fitChannels(
			axis,
			this.#config.select,
			includeTransformChannels ? this.#transformCompiler.getAdditionalChannels() : []
		);
	}

	/** Whether the fit includes transform-generated channels (stack's y0/y1). */
	#fitIncludesTransformChannels(): boolean {
		// Tied to the transform actually adding channels, not to which query path
		// (tooltip table vs. sidecar-wrapped query) supplies them. A SQL-stage
		// stack has no tooltip table but #buildSidecarQuery still re-assembles
		// the full query (transforms included), so y0/y1 are there either way.
		return this.#transformCompiler.getAdditionalChannels().length > 0;
	}

	/**
	 * The fit from the result this mark holds, so no query is sent:
	 * - a binned mark whose driving axis is the binned one: the extent over the
	 *   bins in the window (null if none has one), read at stride from the
	 *   validated layout;
	 * - a mark whose driving axis is a band (bars on categories, a topN or a
	 *   sort; `drivingDomain` null, no bins): the extent its own query computed
	 *   over the rows it draws (`fitExtent`), one value read; null for a result
	 *   with no rows.
	 * Undefined when the result cannot answer — bins on the fitted axis, a JS
	 * transform (its channels are not the query's), or rows not in the dense
	 * layout (the dense cliff, a limit) — and the SQL fit runs instead.
	 */
	#fitFromResult(
		fittedAxis: 'x' | 'y',
		drivingDomain: readonly [number, number] | null
	): [number, number] | null | undefined {
		const drivingAxis = fittedAxis === 'y' ? 'x' : 'y';
		if (this.#transformCompiler.hasJSTransforms()) return undefined;
		const data = this.data;
		if (!data) return undefined;
		const binned = this.#bins.binnedAxis();
		if (!drivingDomain && binned === null) {
			// The extent the query computed (`fitExtent`), on every row: one value
			// read. Absent where the step passed the query through (an ungrouped
			// mark, a channel not selected): the fit's own query answers it.
			const lo = data.getColumn(FIT_LO_COLUMN) as ArrayLike<number> | null;
			const hi = data.getColumn(FIT_HI_COLUMN) as ArrayLike<number> | null;
			if (!lo || !hi) return undefined;
			// No rows (a filter that matches none): nothing to fit, and nothing to ask.
			if (data.length === 0) return null;
			// Counted from the result's time origin on the fitted axis, if any.
			const origin = this.#heldTimeOrigin(fittedAxis) ?? 0;
			const extent: [number, number] = [Number(lo[0]) + origin, Number(hi[0]) + origin];
			return Number.isFinite(extent[0]) && Number.isFinite(extent[1]) ? extent : null;
		}
		if (data.length === 0) return undefined;
		if (binned !== drivingAxis) return undefined;
		// A result over a window answers inside it only, the window it was
		// computed over (not the mark's current one: a pan moves that while a
		// query flies). Past it, the fit would see part of the visible bins.
		if (
			drivingDomain &&
			!insideBinWindow(
				this.#handle?.resultWindow,
				viewInBinUnits(drivingDomain, this.#timeOrigin(drivingAxis), this.#fitViewScratch)
			)
		) {
			return undefined;
		}

		const includeTransform = this.#fitIncludesTransformChannels();
		const edges = windowEdges(this.#getFitDomainChannels(drivingAxis, includeTransform));
		if (!edges || !('lower' in edges)) return undefined;
		// The driving axis is the binned one: its edges are the grid's.
		const bins = this.#resultGrid?.bins;
		if (!bins) return undefined;
		const { lower, upper, layout } = bins;

		const fitted: ArrayLike<number>[] = [];
		for (const ch of this.#getFitDomainChannels(fittedAxis, includeTransform)) {
			const values = data.getColumn(ch);
			if (values) fitted.push(values as ArrayLike<number>);
		}
		if (fitted.length === 0) return undefined;
		const fit = windowedFit(lower, upper, layout, fitted, drivingDomain);
		const origin = this.#heldTimeOrigin(fittedAxis) ?? 0;
		return fit && origin ? [fit[0] + origin, fit[1] + origin] : fit;
	}

	/**
	 * This mark's side of a rebin, for its renderer (`RebinSource`): its
	 * bins' (Bins.rebinSource).
	 */
	readonly rebinSource: RebinSource;

	/**
	 * The current result as a grid (result-grid.ts), or null: no result, or
	 * one with no rows. One a result: its alignment and its bins' layout are
	 * worked out once, whoever asks (`rowLayout`, a rebin, a fit).
	 */
	#resultGrid: ResultGrid | null = $derived.by(() => {
		const data = this.data;
		if (!data || data.length === 0) return null;
		return this.#gridOf(data);
	});

	/** `data` as a grid of the current result's parts (result-grid.ts). */
	#gridOf(data: DataAccessor): ResultGrid {
		const handle = this.#handle;
		return new ResultGrid(
			data,
			handle?.resultParts ?? null,
			handle?.resultWindow ?? null,
			this.#bins.binnedAxis(),
			(channels, facts) => this.#transformCompiler.alignment(channels, facts)
		);
	}

	/** How `grid`'s rows are laid out, as its query declared them (row-layout.ts). */
	#declaredLayout(grid: ResultGrid): RowLayout {
		if (!grid.parts || grid.data.length === 0) return RUNS;
		const data = grid.data;
		return rowLayoutOf(
			grid.aligned,
			data.length,
			(channel) => data.getColumn(channel) as ArrayLike<number> | null,
			grid.channels.includes(FACET_CHANNEL)
		);
	}

	/**
	 * How the current result's rows are laid out, for a renderer that joins
	 * them into a path (row-layout.ts). Declared by the query: the order its
	 * transforms promised for the parts this result was computed from, as
	 * a rebin's remap reads it; the rows are checked against it at stride.
	 *
	 * A padded result that is not a whole grid is refused: read as runs it
	 * would draw nothing and say nothing. Reported by the constructor's effect.
	 */
	readonly rowLayout: RowLayout = $derived.by(() => {
		const grid = this.#resultGrid;
		if (!grid || !grid.parts) return RUNS;
		const declared = this.#declaredLayout(grid);
		const readable = this.#config._rowLayouts;
		return readable ? layoutFor(declared, readable, this.#config.markType) : declared;
	});

	#buildFitDomainQuery(
		fittedAxis: 'x' | 'y',
		drivingDomain: [number, number] | null
	): Query | null {
		const useTooltipTable = this.#transformCompiler.hasJSTransforms() && this.#tooltipTable.ready;
		const includeTransformChannels = this.#fitIncludesTransformChannels();

		const fittedChannels = this.#getFitDomainChannels(fittedAxis, includeTransformChannels);
		if (fittedChannels.length === 0) return null;
		// The mark's query counts time channels from its parts' origins (the
		// sidecar wraps it as it is now); the tooltip table holds the scale's
		// own seconds.
		const origins = useTooltipTable ? undefined : this.#builtParts({ current: true })?.timeOrigins;
		const drivingAxis = fittedAxis === 'y' ? 'x' : 'y';
		const outerSelect = fitSelect(fittedChannels, origins?.[fittedAxis] ?? 0);

		let whereClause: FilterExpr | undefined = undefined;
		if (drivingDomain) {
			const drivingChannels = this.#getFitDomainChannels(drivingAxis, includeTransformChannels);
			whereClause = fitWindowWhere(drivingChannels, drivingDomain, origins?.[drivingAxis] ?? 0);
		}

		if (useTooltipTable) {
			const q = Query.from(this.#tooltipTable.name).select(outerSelect);
			if (whereClause) q.where(whereClause);
			return q;
		}

		// Path A: CTE-wrap the mark's base query
		return this.#buildSidecarQuery(outerSelect, whereClause);
	}

	/**
	 * Build a sidecar query by wrapping this mark's base query as a derived table.
	 * Used by fitDomain (MIN/MAX).
	 */
	#buildSidecarQuery(outerSelect: Record<string, unknown>, where?: unknown): Query | null {
		// The view as it is, not the rows on screen: see buildQuery.
		const markQuery = this.buildQuery({ current: true });
		if (!markQuery) return null;
		const q = Query.from({ mark_data: sql`(${markQuery})` }).select(
			outerSelect as Record<string, ExprValue>
		);
		if (where) q.where(where as FilterExpr);
		return q;
	}

	// ===========================================================================
	// CLEANUP
	// ===========================================================================

	destroy(): void {
		this.#destroyed = true;
		if (this.#setupWatch !== null) clearTimeout(this.#setupWatch);
		this.#setupWatch = null;
		this.#selectionMask.destroy();
		this.#fit.destroy();
		// Not releasing the entrance here: a mark rebuilds its lifecycle when
		// its scales resolve, and the rebuilt one re-holds the same id. The
		// mark's unmount releases it (ChartConfig.unregisterMark).
		this.#identityResetOff?.();
		this.#identityResetOff = null;
		this.#sourceMadeOff?.();
		this.#sourceMadeOff = null;
		this.otherRows.unregister();
		this.#others.releaseAll();
		this.#handle?.destroy();

		if (this.#lodRegistered) {
			this.#chartContext.config.unregisterMarkParams(this.#markId);
			this.#onMarkLOD?.(null);
			this.#onMarkLOD = null;
			this.#lodRegistered = false;
		}
		if (this.#adaptiveBinRung) {
			this.#adaptiveBinRung.destroy();
			this.#adaptiveBinRung = null;
		}
		this.releaseDensity();

		this.#tooltipTable.destroy();
	}
}

/** Same scale states and types, compared by identity. */
function sameInputs(a: readonly unknown[], b: readonly unknown[]): boolean {
	return a.length === b.length && a.every((v, i) => v === b[i]);
}
