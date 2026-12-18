// src/lib/scales/ChartScales.svelte.ts
import { PARALLEL_MAX_AXES } from '$lib/components/rendering/uniform-sizes';
import { clampBinMultiplier } from '$lib/lod/bin-multiplier';
import { untrack } from 'svelte';
import type { EntranceGate } from '$lib/animation/EntranceGate';
import { resolveScaleConfiguration, SCALE_PRIORITIES } from './ScalePriorities';
import type {
	RegisteredScaleRequirement,
	ResolvedScaleConfiguration,
	ScaleRequirementFacts
} from './ScalePriorities';
import type { ScaleRegistry } from './ScaleRegistry.svelte';
import type { GPUCoordinator } from '$lib/gpu/GPUCoordinator.svelte';
import { ParallelAxisReorder } from './ParallelAxisReorder.svelte';
import type { ChartLayout } from '$lib/layout/ChartLayout.svelte';
import type {
	AxisDomain,
	ScaleStateInstance,
	ContinuousScaleState,
	D3Scale,
	D3BandScale,
	FieldRef
} from '$lib/types';
import { isBinExpression } from '$lib/sql/bin';
import { isNode, isAggregateExpression, isColumnRef, isColumnParam } from '@uwdata/mosaic-sql';
import { isContinuousScale } from '$lib/scales/scale-categories';
import { originShift } from './TimeScaleState.svelte';
import {
	scaleKeyFor,
	groupScaleName,
	columnScaleName,
	unusedAxisKey,
	type ScaleKey
} from './scale-key';

/** The placeholder extent's source on an axis no mark asks for (ChartScales.fillUnusedAxes). */
const UNUSED_AXIS_SOURCE = '__unused-axis__';
import { FacetCellScales } from './FacetCellScales';
import {
	LinearScaleState,
	DEFAULT_PAN_LIMIT,
	DEFAULT_ZOOM_LIMIT,
	type ValueFormat
} from '$lib/scales/LinearScaleState.svelte';

/** Type guard: narrows ScaleStateInstance to ContinuousScaleState via supportsPanZoom. */
function isPanZoomScale(inst: ScaleStateInstance | null): inst is ContinuousScaleState {
	return !!inst?.supportsPanZoom;
}

/**
 * What a mark's channel would title its axis (ScaleRequirement.title): the bare
 * name of a column or of a bin's column. Never an expression's SQL.
 */
function columnTitle(channel: unknown): string | null | undefined {
	const field: unknown = isBinExpression(channel) ? channel.field : channel;
	if (typeof field === 'string') return field;
	if (!isNode(field)) return undefined;
	return isColumnRef(field) && !isColumnParam(field) ? field.column : null;
}

interface PanContext {
	initialScreenPos: number;
	initialDomain: number[];
	domainWidth: number;
	screenSize: number;
	axis: 'x' | 'y';
	lastScreenPos: number;
}

/**
 * Adapter that registers axis position springs with GPUCoordinator's animation loop.
 * Implements the ScaleInstance interface so the existing 360Hz physics step drives the springs.
 */
interface ChartScalesConfig {
	gpuCoordinator: GPUCoordinator;
	scaleRegistry: ScaleRegistry;
	layout: ChartLayout;
	xLabel?: string | null;
	yLabel?: string | null;
	/** Which charts share the axis: a name shares with charts naming it, false keeps it to this chart (see #scaleKey). */
	xScale?: string | false;
	yScale?: string | false;
	getFacetChartIds?: (() => string[]) | null;
	xZoomLimit?: number;
	yZoomLimit?: number;
	xPanLimit?: number;
	yPanLimit?: number;
	xDisableZoom?: boolean;
	yDisableZoom?: boolean;
	/** Fixed ends of a continuous axis (LinearScaleState.setPinnedDomain); null ends follow the data. */
	xDomain?: AxisDomain | null;
	yDomain?: AxisDomain | null;
	/** Follow a brush: true finds it by table and column (or named group), a string by its filter group. */
	useXSelection?: boolean | string;
	useYSelection?: boolean | string;
	/** The chart's entrance gate: its scales snap, and show no ticks, until it opens. */
	entranceGate?: EntranceGate | null;
	/** Reactive getter for the chart's bin step multiplier (owned by ChartConfig). */
	getBinStepMultiplier?: () => number;
	/** The chart's axis formats (its declarations' tickFormat), registered on its scales (setAxisFormat). */
	axisFormat?: (axis: 'x' | 'y') => ValueFormat | null;
	/** Persist a clamped bin step multiplier back to ChartConfig. */
	setBinStepMultiplier?: (value: number) => void;
}

export class ChartScales {
	#scaleRegistry: ScaleRegistry;
	scaleRequirements = $state<{ x: RegisteredScaleRequirement[]; y: RegisteredScaleRequirement[] }>({
		x: [],
		y: []
	});

	#xScaleInstance = $state<ScaleStateInstance | null>(null);
	#yScaleInstance = $state<ScaleStateInstance | null>(null);
	// Remember the last resolved type for each axis alongside its retained
	// instance: when the sole mark hides and unregisters its requirements,
	// `#resolveScaleInstances` keeps the scale instance and `scaleTypes` must
	// not fall back to `'linear'` (which would force axes/grid pipelines to
	// recompile to linear and back on show).
	#lastXType = $state<string | null>(null);
	#lastYType = $state<string | null>(null);
	// Remember the last resolved inferred title for each axis alongside its
	// retained scale instance so hiding the sole mark does not blink the axis
	// title out; any active configuration (including an explicit `null` when
	// visible marks disagree or use aggregates) overrides it, and explicit
	// `xLabel`/`yLabel` always wins.
	#lastXTitle = $state<string | null>(null);
	#lastYTitle = $state<string | null>(null);

	// --- PARALLEL COORDINATES SCALES ---
	// Each parallel mark's columns, in its order. The axes are their union.
	#parallelColumnsByMark = new Map<string, string[]>();
	/** Each parallel mark's table: its columns' axes are named by table and column. */
	#parallelTableByMark = new Map<string, string | null>();

	/** The table of the first parallel mark drawing `column`. */
	#parallelTableOf(column: string): string | null {
		for (const [markId, columns] of this.#parallelColumnsByMark) {
			if (columns.includes(column)) return this.#parallelTableByMark.get(markId) ?? null;
		}
		return null;
	}
	#parallelScaleInstances = $state(new Map<string, LinearScaleState>());
	#parallelAxisOrder = $state<number[]>([]);

	// Lazily instantiated when parallel columns are registered
	#reorder: ParallelAxisReorder | null = null;

	active = $state(false);

	// --- MEMORY POOLS ---
	_xPanContext: PanContext = {
		initialScreenPos: 0,
		initialDomain: [0, 0],
		domainWidth: 0,
		screenSize: 0,
		axis: 'x',
		lastScreenPos: 0
	};

	_yPanContext: PanContext = {
		initialScreenPos: 0,
		initialDomain: [0, 0],
		domainWidth: 0,
		screenSize: 0,
		axis: 'y',
		lastScreenPos: 0
	};

	// Fallback only when constructed standalone without ChartConfig getters (unit tests).
	#fallbackBinMultiplier = $state(1.0);

	get binStepMultiplier(): number {
		const raw = this.config.getBinStepMultiplier?.() ?? this.#fallbackBinMultiplier;
		return clampBinMultiplier(raw);
	}

	config: ChartScalesConfig;
	gpuCoordinator: GPUCoordinator;
	activePanX = false;
	activePanY = false;

	#getFacetChartIds: (() => string[]) | null;

	constructor(config: ChartScalesConfig) {
		this.config = config;
		this.gpuCoordinator = config.gpuCoordinator;
		this.#scaleRegistry = config.scaleRegistry;
		this.#getFacetChartIds = config.getFacetChartIds ?? null;
		this.#entranceGateOff = config.entranceGate?.onOpen(() => this.#markScalesEntered()) ?? null;

		if (!this.#scaleRegistry) {
			console.error('ChartScales initialized without scaleRegistry!');
		}

		// Effect: Update scale instances when requirements or labels change.
		// Scale resolution also runs eagerly from registerScaleType() so that
		// MarkLifecycle effects always see the correct scale instances.
		$effect(() => {
			// Read reactive inputs to establish dependency tracking
			this.xLabel;
			this.yLabel;
			this.scaleConfigurations;

			this.#resolveScaleInstances();
			this.fillUnusedAxes();

			// Register facets — reuses the same scale instances resolved above
			const facetIds = this.#getFacetChartIds?.();
			if (facetIds && this.#xScaleInstance && this.#yScaleInstance) {
				const xConfig = this.scaleConfigurations.x;
				const yConfig = this.scaleConfigurations.y;
				if (xConfig && yConfig) {
					const xKey = this.#axisKey('x', xConfig);
					const yKey = this.#axisKey('y', yConfig);
					this.#registerFacetCells(facetIds, xKey, yKey);
				}
			}

			// Apply zoom/pan limits and disable flags (props: reactive through getters)
			this.#applyPanZoom(
				this.#xScaleInstance,
				this.config.xZoomLimit,
				this.config.xPanLimit,
				this.config.xDisableZoom,
				this.#appliedPanZoom.x
			);
			this.#applyPanZoom(
				this.#yScaleInstance,
				this.config.yZoomLimit,
				this.config.yPanLimit,
				this.config.yDisableZoom,
				this.#appliedPanZoom.y
			);
			this.#applyPinned('x', this.#xScaleInstance, this.config.xDomain ?? null);
			this.#applyPinned('y', this.#yScaleInstance, this.config.yDomain ?? null);
		});

		// Effect: the chart's axis formats on its scales, for charts sharing a
		// scale with no format of their own (LinearScaleState.setAxisFormat).
		// Withdrawn when the scale or the format changes, and when the chart
		// goes. Untracked: setting one writes the scale's shared format.
		$effect(() => {
			const x = this.#xScaleInstance;
			const y = this.#yScaleInstance;
			const fx = this.config.axisFormat?.('x') ?? null;
			const fy = this.config.axisFormat?.('y') ?? null;
			const chartId = this.chartId;
			untrack(() => {
				if (x instanceof LinearScaleState) x.setAxisFormat(chartId, fx);
				if (y instanceof LinearScaleState) y.setAxisFormat(chartId, fy);
			});
			return () =>
				untrack(() => {
					if (x instanceof LinearScaleState) x.setAxisFormat(chartId, null);
					if (y instanceof LinearScaleState) y.setAxisFormat(chartId, null);
				});
		});

		// Effect: Notify GPU coordinator of scale mapping changes
		$effect(() => {
			const xScale = this.#xScaleInstance;
			const yScale = this.#yScaleInstance;

			if (xScale?.id && yScale?.id && this.gpuCoordinator) {
				const mapping = { xScaleId: xScale.id, yScaleId: yScale.id };
				const trySetMapping = () => {
					try {
						this.gpuCoordinator.setChartScaleMapping(this.chartId, mapping);
						const facetIds = this.#getFacetChartIds?.();
						if (facetIds) {
							for (const cellId of facetIds) {
								this.gpuCoordinator.setChartScaleMapping(cellId, mapping);
							}
						}
					} catch (_error) {
						setTimeout(trySetMapping, 10);
					}
				};
				trySetMapping();
			}
		});

		// Effect: Drive rendering scale domain from source scale's selectionExtent
		// (forward direction: brush on overview → detail domain)
		this.#setupSelectionLink('x');
		this.#setupSelectionLink('y');
	}

	/**
	 * What this chart set on each axis scale, so it clears only that. Axis
	 * scales are shared through the registry: a chart that names no limit must
	 * leave another chart's alone, but one whose prop goes back to unset (or
	 * `disableZoom` to false) undoes what it set. The scales are no longer
	 * rebuilt when a prop changes, which is what used to hide that nothing was
	 * ever undone.
	 *
	 * Two limits, by design:
	 * - The record is per axis, not per scale instance. If a relabel moves the
	 *   axis to another scale in the same update that this chart's prop goes
	 *   back to unset, the reset lands on the new scale (perhaps another
	 *   chart's) and the old one keeps this chart's value. Storing the instance
	 *   with the record would fix that, should it ever matter.
	 * - A shared scale holds one value: when two charts set a limit on it and
	 *   the last to set it unsets, it goes back to the default, not to the
	 *   other chart's value.
	 */
	#appliedPanZoom = {
		x: { zoom: false, pan: false, disable: false },
		y: { zoom: false, pan: false, disable: false }
	};

	#applyPanZoom(
		inst: ScaleStateInstance | null,
		zoomLimit: number | undefined,
		panLimit: number | undefined,
		disableZoom: boolean | undefined,
		applied: { zoom: boolean; pan: boolean; disable: boolean }
	): void {
		if (!isPanZoomScale(inst)) return;
		if (zoomLimit !== undefined) inst.setZoomLimit(zoomLimit);
		else if (applied.zoom) inst.setZoomLimit(DEFAULT_ZOOM_LIMIT);
		applied.zoom = zoomLimit !== undefined;

		if (panLimit !== undefined) inst.setPanLimit(panLimit);
		else if (applied.pan) inst.setPanLimit(DEFAULT_PAN_LIMIT);
		applied.pan = panLimit !== undefined;

		if (disableZoom) inst.disableZoom = true;
		else if (applied.disable) inst.disableZoom = false;
		applied.disable = !!disableZoom;
	}

	/** The scale each axis's pinned domain was last set on, so unsetting clears only that. */
	#pinnedOn: { x: LinearScaleState | null; y: LinearScaleState | null } = { x: null, y: null };
	#warnedPinnedBand = { x: false, y: false };

	/**
	 * Pin an axis's domain ends (`xDomain`), or give them back to the data. On
	 * the chart's own scale unless the axis is in a named group (#chartAxisScaleConfig),
	 * so a label shared with another chart does not pin that chart's axis too.
	 */
	#applyPinned(axis: 'x' | 'y', inst: ScaleStateInstance | null, domain: AxisDomain | null): void {
		const previous = this.#pinnedOn[axis];
		if (domain && inst && !(inst instanceof LinearScaleState)) {
			if (!this.#warnedPinnedBand[axis]) {
				this.#warnedPinnedBand[axis] = true;
				console.warn(
					`<ChartContainer> ${axis}Domain is ignored on a ${inst.scaleType} axis: it fixes a ` +
						`continuous range. A band axis takes its categories from a mark's domain prop.`
				);
			}
		}
		const scale = domain && inst instanceof LinearScaleState ? inst : null;
		if (previous && previous !== scale) untrack(() => previous.setPinnedDomain(null));
		if (scale) untrack(() => scale.setPinnedDomain(domain));
		this.#pinnedOn[axis] = scale;
	}

	/**
	 * Set up bidirectional selection-linking for one axis.
	 * - Effect A (forward): source.selectionExtent → render.setExternalDomain()
	 * - Effect B (backward): render.domain.target → source.setSelectionExtent('external')
	 *
	 * Critical: each effect must only track its *input* signal reactively.
	 * The comparison value (used for loop-prevention guards) is read inside
	 * untrack() so it doesn't create a spurious dependency that would cause
	 * the effects to fight each other during detail pan/zoom.
	 */
	#setupSelectionLink(axis: 'x' | 'y'): void {
		const useSelection = axis === 'x' ? this.config.useXSelection : this.config.useYSelection;
		if (!useSelection) return;

		// Effect A (forward): source.selectionExtent → render scale domain
		// Tracks: sourceScale.selectionExtent (the input signal)
		// Untracks: renderInst.domain.target (comparison-only, not a trigger)
		$effect(() => {
			const renderInst = axis === 'x' ? this.#xScaleInstance : this.#yScaleInstance;
			const sourceScale = axis === 'x' ? this.#xSource : this.#ySource;
			linkSelectionForward(sourceScale, renderInst);
		});

		// Effect B (backward): render scale domain.target → source.selectionExtent
		// Tracks: renderInst.domain.target (the input signal)
		// Untracks: sourceScale.selectionExtent (comparison-only, not a trigger)
		$effect(() => {
			const renderInst = axis === 'x' ? this.#xScaleInstance : this.#yScaleInstance;
			const sourceScale = axis === 'x' ? this.#xSource : this.#ySource;
			linkSelectionBackward(renderInst, sourceScale);
		});
	}

	get xLabel(): string | null | undefined {
		return this.config.xLabel;
	}

	get yLabel(): string | null | undefined {
		return this.config.yLabel;
	}

	/** The x axis's title: the label, else the one column its marks show (never SQL). */
	get xTitle(): string | null {
		return resolveAxisTitle(this.xLabel, this.scaleConfigurations?.x, this.#lastXTitle);
	}

	/** As `xTitle`, for y. */
	get yTitle(): string | null {
		return resolveAxisTitle(this.yLabel, this.scaleConfigurations?.y, this.#lastYTitle);
	}

	/** Column name from mark registrations — used as interactor field fallback. */
	get xColumnName(): string | null {
		return this.scaleConfigurations?.x?.columnName?.toString() ?? null;
	}

	get yColumnName(): string | null {
		return this.scaleConfigurations?.y?.columnName?.toString() ?? null;
	}

	get layout(): ChartLayout {
		return this.config.layout;
	}

	get chartId(): string {
		return this.config.layout.chartId;
	}

	/**
	 * What configures an axis's scale itself: the marks' resolved settings, and
	 * on a band or point axis its column (`sourceField`), since two columns'
	 * categories are not one axis.
	 */
	#scaleConfig(axisConfig: ResolvedScaleConfiguration): Record<string, unknown> {
		const cfg: Record<string, unknown> = { ...(axisConfig.config || {}) };
		const col = axisConfig.columnName;
		if (typeof col === 'string' && (axisConfig.type === 'band' || axisConfig.type === 'point')) {
			cfg.sourceField = col;
		}
		return cfg;
	}

	/**
	 * Which scale this chart's axis uses (`scaleKeyFor`, where the rule lives):
	 * the axis and its facet cells take the same one.
	 */
	#axisKey(axis: 'x' | 'y', config: ResolvedScaleConfiguration): ScaleKey {
		const x = axis === 'x';
		// Passed at all, even as null, the axis is the chart's own from then on:
		// clearing or setting the range later moves this scale (it springs)
		// rather than swapping it for another, which would snap the axis and
		// rebuild the chart's marks.
		if ((x ? this.config.xDomain : this.config.yDomain) !== undefined)
			this.#pinsOwnAxis[axis] = true;
		return scaleKeyFor({
			chartId: this.chartId,
			axis,
			type: config.type,
			group: this.#groupName(axis, config),
			unshared: (x ? this.config.xScale : this.config.yScale) === false,
			column: config.columnName ?? null,
			table: config.table ?? null,
			aggregate: !!config.aggregate,
			followsSelection: !!(x ? this.config.useXSelection : this.config.useYSelection),
			fitted: !!this.scaleRequirements[axis]?.some((r) => r.config?.__fitDomain),
			pinned: this.#pinsOwnAxis[axis],
			config: this.#scaleConfig(config)
		});
	}

	/** Whether the chart has passed each axis's domain prop: sticky (#axisKey). */
	#pinsOwnAxis = { x: false, y: false };

	#warnedGroup = new Set<string>();

	// What a following chart follows. Derived, so the link's effects re-run when
	// the source changes, not whenever a brush registers somewhere on the page:
	// the backward one writes, and clears the source's selection at full extent.
	// Fields, which are lazy: nothing resolves before the marks register.
	#xSource = $derived.by(() => this.selectionSourceScale('x'));
	#ySource = $derived.by(() => this.selectionSourceScale('y'));

	/**
	 * The group this axis is named into, if it can be. Not on band or point: two
	 * columns' categories are not one axis. Time axes join, as numeric ones do:
	 * each mark draws its own date column from the shared origin.
	 */
	#groupName(axis: 'x' | 'y', config: ResolvedScaleConfiguration): string | null {
		const share = axis === 'x' ? this.config.xScale : this.config.yScale;
		if (!share) return null;
		const { type } = config;
		if (type !== 'band' && type !== 'point') return share;
		const warning = `${axis}:${type}:${share}`;
		if (!this.#warnedGroup.has(warning)) {
			this.#warnedGroup.add(warning);
			console.warn(
				`<ChartContainer> ${axis}Scale="${share}" is ignored on a ${type} axis: named ` +
					`groups are for continuous axes. It shares by table and column instead.`
			);
		}
		return null;
	}

	/**
	 * What links a detail chart to an overview's brush: the table and column,
	 * whatever either chart's `xScale` says and aggregates included, the same
	 * name a shared axis has. Linking follows what an axis shows; a label is
	 * only what it is called. Across columns or tables, a named group links
	 * (selectionSourceScale looks there first).
	 */
	#linkKey(_axis: 'x' | 'y', config: ResolvedScaleConfiguration): string | null {
		return config.columnName ? columnScaleName(config.table ?? null, config.columnName) : null;
	}

	/**
	 * A brush on `axis`, writing filter group `selection` (undefined: the
	 * default one), writes its extent to this chart's scale: announce it to the
	 * charts that follow it. Returns the release. A chart that itself follows a
	 * brush is followed only by name (`useXSelection="<selection>"`, a
	 * cascade), never by table and column, so a `true` follower keeps finding
	 * the overview.
	 */
	registerBrushTarget(axis: 'x' | 'y', selection?: string): (() => void) | undefined {
		const scale = axis === 'x' ? this.#xScaleInstance : this.#yScaleInstance;
		const config = this.scaleConfigurations?.[axis];
		if (!(scale instanceof LinearScaleState) || !config) return;
		const linkKey = this.#linkKey(axis, config);
		if (!linkKey && !selection) return;
		return this.#scaleRegistry.addBrushTarget({
			scale,
			linkKey,
			column: config.columnName ?? null,
			selection: selection ?? null,
			follows: !!(axis === 'x' ? this.config.useXSelection : this.config.useYSelection)
		});
	}

	/**
	 * The scale a following chart (`useXSelection`) takes its domain from.
	 * Named (`useXSelection="b2"`): the scale of the oldest brush writing that
	 * filter group, whatever its table, column or group, its own chart's
	 * included only if it is not this one. Else (`true`):
	 * 1. its named group's scale, if another chart holds one;
	 * 2. a scale a brush writes to under the same link key (preferring the
	 *    shared one when several do), which also finds an overview that keeps
	 *    its axis to itself;
	 * 3. the scale shared under the link key, brushed or not.
	 * A source has the follower's type.
	 */
	selectionSourceScale(axis: 'x' | 'y'): LinearScaleState | null {
		const config = this.scaleConfigurations?.[axis];
		if (!config) return null;
		const follows = axis === 'x' ? this.config.useXSelection : this.config.useYSelection;
		if (typeof follows === 'string' && follows) {
			const own = axis === 'x' ? this.#xScaleInstance : this.#yScaleInstance;
			const except = own instanceof LinearScaleState ? own : null;
			return this.#scaleRegistry.brushTargetNamed(follows, config.type, except)?.scale ?? null;
		}
		// Shared scales only (a group's or a column's): an own axis is named by
		// its chart, so a lookup here cannot return a follower's scale.
		const sourceConfig = this.#scaleConfig(config);
		const byKey = (name: string) => {
			const scale = this.#scaleRegistry.findScale(name, config.type, sourceConfig);
			return scale instanceof LinearScaleState ? scale : null;
		};

		const group = this.#groupName(axis, config);
		const grouped = group ? byKey(groupScaleName(group)) : null;
		if (grouped) return grouped;

		const linkKey = this.#linkKey(axis, config);
		if (!linkKey) return null;
		const shared = byKey(linkKey);
		const brushed = this.#scaleRegistry
			.brushTargetsOf(linkKey)
			.filter((target) => target.scale.type === config.type)
			.map((target) => target.scale);
		if (shared && brushed.includes(shared)) return shared;
		return brushed[0] ?? shared;
	}

	/** The scale a key names, counted as used by `holderId` (a chart or a facet cell). */
	#acquire(key: ScaleKey, holderId: string): ScaleStateInstance {
		return this.#scaleRegistry.getOrCreateScale(
			key.name,
			key.type,
			key.config,
			holderId
		) as ScaleStateInstance;
	}

	/** The axis scales the facet cells hold (FacetCellScales). */
	#facetCells: FacetCellScales | null = null;

	/** Each facet cell holds the chart's axis scales, and lets go of what it held before. */
	#registerFacetCells(cellIds: readonly string[], xKey: ScaleKey, yKey: ScaleKey): void {
		this.#facetCells ??= new FacetCellScales(this.#scaleRegistry);
		this.#facetCells.register(cellIds, (axis, cellId) =>
			this.#acquire(axis === 'x' ? xKey : yKey, cellId)
		);
	}

	/**
	 * Resolve scale instances from current scaleConfigurations.
	 * Called both eagerly (from registerScaleType, synchronous) and
	 * reactively (from the $effect). Idempotent — a no-op when scales
	 * are already correct.
	 */
	#resolveScaleInstances(): void {
		const xConfig = this.scaleConfigurations.x;
		const yConfig = this.scaleConfigurations.y;

		// Resolve each axis independently — parallel coordinates only registers x.
		// Both are acquired before either old one is released: with x and y on
		// one scale, a re-keyed x must not release (and so destroy) the scale y
		// keeps, only for y to be handed a fresh empty one.
		const oldX = this.#xScaleInstance;
		const oldY = this.#yScaleInstance;
		const nextX = xConfig ? this.#acquire(this.#axisKey('x', xConfig), this.chartId) : oldX;
		const nextY = yConfig ? this.#acquire(this.#axisKey('y', yConfig), this.chartId) : oldY;
		if (oldX && oldX !== nextX && oldX !== nextY) {
			this.#scaleRegistry.deregisterChart(oldX, this.chartId);
		}
		if (oldY && oldY !== oldX && oldY !== nextY && oldY !== nextX) {
			this.#scaleRegistry.deregisterChart(oldY, this.chartId);
		}
		if (nextX !== oldX) this.#xScaleInstance = nextX;
		if (nextY !== oldY) this.#yScaleInstance = nextY;
		// A mark asks for an axis that was unused: its scale took the placeholder's place.
		if (this.#unusedX && nextX !== this.#unusedX) this.#unusedX = null;
		if (this.#unusedY && nextY !== this.#unusedY) this.#unusedY = null;
		if (xConfig) {
			this.#lastXType = xConfig.type;
			this.#lastXTitle = xConfig.title;
		}
		if (yConfig) {
			this.#lastYType = yConfig.type;
			this.#lastYTitle = yConfig.title;
			// A non-parallel mark took over (parallel marks never register a y
			// scale): release any parallel axes held from a previously hidden mark.
			if (this.#parallelColumnsByMark.size === 0 && this.#parallelScaleInstances.size > 0) {
				this.#clearParallelScales();
			}
		}
		this.#markScalesEntered();
	}

	/** The placeholder scale on each axis no mark asks for (fillUnusedAxes), or null. */
	#unusedX = $state.raw<ScaleStateInstance | null>(null);
	#unusedY = $state.raw<ScaleStateInstance | null>(null);

	/**
	 * An axis no mark asks for gets a scale of its own, linear on [0, 1], where
	 * the chart draws without it: its other axis has marks (a rule across the
	 * plot asks only for the axis it stands on), the axis has a domain prop,
	 * or no data mark holds the chart (its border, and any pinned axis). Mark
	 * setup, the GPU's scale mapping and the guides all want both axes.
	 *
	 * Not otherwise: a chart's marks register their axes as they mount, and a
	 * placeholder replaced by them would count as a scale replacement, which
	 * rebuilds every mark. Its axis is not drawn (`axisWithoutMarks`) unless
	 * a domain is pinned on it. Called from the effect, after the marks that
	 * mounted together have registered (public for tests, where effects do not
	 * run); a parallel chart's y is left alone.
	 */
	fillUnusedAxes(): void {
		// Whether a mark asks for an axis: its requirements, whatever they resolve to.
		const asked = (axis: 'x' | 'y') => this.scaleRequirements[axis].length > 0;
		const gate = this.config.entranceGate;
		const noDataMarks = gate ? gate.canEnter : false;
		let filled = false;
		for (const axis of ['x', 'y'] as const) {
			const instance = axis === 'x' ? this.#xScaleInstance : this.#yScaleInstance;
			if (asked(axis) || instance) continue;
			if (axis === 'y' && this.#parallelColumnsByMark.size > 0) continue;
			const other = asked(axis === 'x' ? 'y' : 'x');
			const pinned = (axis === 'x' ? this.config.xDomain : this.config.yDomain) != null;
			if (!other && !pinned && !noDataMarks) continue;
			const scale = untrack(() => {
				const made = this.#acquire(unusedAxisKey(this.chartId, axis), this.chartId);
				if (made instanceof LinearScaleState) {
					made.addMark([0, 1], UNUSED_AXIS_SOURCE, { instant: true });
					made.setReady();
				}
				return made;
			});
			if (axis === 'x') {
				this.#xScaleInstance = scale;
				this.#unusedX = scale;
			} else {
				this.#yScaleInstance = scale;
				this.#unusedY = scale;
			}
			filled = true;
		}
		if (filled) this.#markScalesEntered();
	}

	/**
	 * Whether `axis` is drawn by no mark and has no domain prop: its scale is
	 * a placeholder (fillUnusedAxes), and the axis, its ticks and its grid are
	 * not drawn.
	 */
	axisWithoutMarks(axis: 'x' | 'y'): boolean {
		const unused = axis === 'x' ? this.#unusedX : this.#unusedY;
		if (!unused || unused !== (axis === 'x' ? this.#xScaleInstance : this.#yScaleInstance)) {
			return false;
		}
		return (axis === 'x' ? this.config.xDomain : this.config.yDomain) == null;
	}

	scaleConfigurations = $derived.by(() => {
		try {
			return {
				x: resolveScaleConfiguration(this.scaleRequirements.x),
				y: resolveScaleConfiguration(this.scaleRequirements.y)
			};
		} catch (error) {
			console.error('Scale config error', error);
			return {
				x: {
					type: 'linear',
					config: {},
					columnName: null,
					aggregate: false,
					title: null
				} as ResolvedScaleConfiguration,
				y: {
					type: 'linear',
					config: {},
					columnName: null,
					aggregate: false,
					title: null
				} as ResolvedScaleConfiguration
			};
		}
	});

	scaleTypes = $derived.by(() =>
		resolveScaleTypes(this.scaleConfigurations, { x: this.#lastXType, y: this.#lastYType })
	);

	get xScaleState(): ScaleStateInstance | null {
		return this.#xScaleInstance;
	}

	get yScaleState(): ScaleStateInstance | null {
		return this.#yScaleInstance;
	}

	baseXScale = $derived(
		this.layout.isReady && this.#xScaleInstance
			? this.#xScaleInstance.getBaseScale('x', this.layout.innerWidth)
			: null
	);

	baseYScale = $derived(
		this.layout.isReady && this.#yScaleInstance
			? this.#yScaleInstance.getBaseScale('y', this.layout.innerHeight)
			: null
	);

	get xScale(): D3Scale | null {
		if (!this.layout.isReady || !this.baseXScale || !this.#xScaleInstance) return null;
		this.#xScaleInstance.domainForReactivity; // Register dependency
		return this.#xScaleInstance.updateScaleDomain(this.baseXScale) as D3Scale;
	}

	get yScale(): D3Scale | null {
		if (!this.layout.isReady || !this.baseYScale || !this.#yScaleInstance) return null;
		this.#yScaleInstance.domainForReactivity; // Register dependency
		return this.#yScaleInstance.updateScaleDomain(this.baseYScale) as D3Scale;
	}

	get xTargetScale(): D3Scale | null {
		if (!this.layout.isReady || !this.baseXScale || !this.#xScaleInstance) return null;
		return this.#xScaleInstance.updateScaleDomain(this.baseXScale) as D3Scale;
	}

	get yTargetScale(): D3Scale | null {
		if (!this.layout.isReady || !this.baseYScale || !this.#yScaleInstance) return null;
		return this.#yScaleInstance.updateScaleDomain(this.baseYScale) as D3Scale;
	}

	currentXDataPoint = $derived(this.#xScaleInstance?.currentDataPoint);
	currentYDataPoint = $derived(this.#yScaleInstance?.currentDataPoint);
	currentXScreenPoint = $derived(this.xScale?.(this.currentXDataPoint));
	currentYScreenPoint = $derived(this.yScale?.(this.currentYDataPoint));
	scalesReady = $derived(this.#xScaleInstance?.ready && this.#yScaleInstance?.ready);

	registerScaleType = (
		dimension: 'x' | 'y',
		type: string,
		priority: number = SCALE_PRIORITIES.PREFER,
		markId: string = 'unknown',
		config: Record<string, unknown> = {},
		columnName: FieldRef | null = null,
		facts: ScaleRequirementFacts = {}
	): void => {
		let rawColumn: FieldRef | null = columnName;
		// A transform's title for the value axis (a binStat's `density`), else the column's.
		const title = facts.title ?? columnTitle(columnName);
		// A stacked or normalized measure (`derived`, from the mark's transforms)
		// is derived as an aggregate is: running sums or shares, not the column.
		const aggregate = (isNode(rawColumn) && !!isAggregateExpression(rawColumn)) || !!facts.derived;
		const table = facts.table ?? null;
		if (isBinExpression(rawColumn)) {
			rawColumn = rawColumn.field;
		}
		if (rawColumn && typeof rawColumn !== 'string') {
			rawColumn = rawColumn.toString();
		}
		const resolvedColumnName: string | null = typeof rawColumn === 'string' ? rawColumn : null;

		// One requirement per mark per dimension: a mark's lifecycle registers one
		// for each, and its successor's (a rebuilt lifecycle, under the same id)
		// replaces it. Appended, a changed field or transform left the old one
		// deciding the axis type until the mark unmounted.
		const requirements = this.scaleRequirements[dimension];
		const index = requirements.findIndex((req) => req.markId === markId);
		const current = index >= 0 ? requirements[index] : null;
		const unchanged =
			current !== null &&
			current.type === type &&
			current.priority === priority &&
			current.columnName === resolvedColumnName &&
			current.aggregate === aggregate &&
			current.title === title &&
			(current.table ?? null) === table &&
			JSON.stringify(current.config) === JSON.stringify(config);

		if (!unchanged) {
			const next = {
				type,
				priority,
				markId,
				config,
				columnName: resolvedColumnName,
				aggregate,
				title,
				table
			};
			this.scaleRequirements[dimension] =
				index >= 0
					? requirements.map((req, i) => (i === index ? next : req))
					: [...requirements, next];
		}

		// Eagerly resolve scale instances so MarkLifecycle effects (which may
		// run before the ChartScales $effect) always see the correct scales.
		// Safe from untrack() contexts — reads $derived synchronously, writes
		// $state. No-op when only one axis has requirements (the other config
		// will be null, causing #resolveScaleInstances to return early).
		this.#resolveScaleInstances();
	};

	unregisterScaleType = (dimension: 'x' | 'y', markId: string): void => {
		const requirements = this.scaleRequirements[dimension];
		const filtered = requirements.filter((req) => req.markId !== markId);
		if (filtered.length !== requirements.length) {
			this.scaleRequirements[dimension] = filtered;
		}
	};

	// --- PARALLEL COLUMN SCALE MANAGEMENT ---

	#ensureReorder(): ParallelAxisReorder {
		if (!this.#reorder) {
			this.#reorder = new ParallelAxisReorder({
				gpuCoordinator: this.gpuCoordinator,
				chartId: this.chartId,
				getAxisOrder: () => this.#parallelAxisOrder,
				setAxisOrder: (order) => {
					this.#parallelAxisOrder = order;
				}
			});
		}
		return this.#reorder;
	}

	/**
	 * Set a parallel mark's columns: its whole list, in its order; an empty list
	 * when it goes. The axes are the union of every mark's columns, in mark
	 * order, so a column a mark drops loses its axis once no mark has it, and a
	 * column put back returns to its place in the mark's list. A parallel mark
	 * draws its i-th column on the i-th axis, so the axes must follow its list.
	 *
	 * One call replaces the mark's previous list, so a mark that re-creates its
	 * setup when its columns change needs nothing else; the mark clears its list
	 * when it unmounts. A change of axes resets the axis order to column order,
	 * dropping a manual reorder, as adding a column always has.
	 */
	#warnedParallelColumns = false;

	#clearParallelScales(): void {
		for (const scale of this.#parallelScaleInstances.values()) {
			this.#scaleRegistry.deregisterChart(scale, this.chartId);
		}
		this.#parallelScaleInstances = new Map();
		this.#parallelAxisOrder = [];
		this.#reorder?.resetSprings();
	}

	setParallelColumns = (
		markId: string,
		columns: string[],
		table: string | null = null,
		opts?: { holdIfEmpty?: boolean }
	): void => {
		if (columns.length > 0) this.#parallelColumnsByMark.set(markId, [...columns]);
		else this.#parallelColumnsByMark.delete(markId);
		if (columns.length > 0) this.#parallelTableByMark.set(markId, table);
		else this.#parallelTableByMark.delete(markId);

		// At most PARALLEL_MAX_AXES across the chart's marks (parallelAxisColumns).
		const wanted = parallelAxisColumns(this.#parallelColumnsByMark);
		// Mirror x/y scale holding: when the sole parallel mark is suspended
		// (hidden) and no non-parallel mark is active on y, keep the last axes
		// and their manual reorder in place until the mark returns, unmounts, or
		// a non-parallel mark replaces it.
		if (wanted.length === 0 && opts?.holdIfEmpty && this.scaleRequirements.y.length === 0) {
			return;
		}
		if (wanted.length === PARALLEL_MAX_AXES && !this.#warnedParallelColumns) {
			const all = parallelAxisColumns(this.#parallelColumnsByMark, Infinity).length;
			if (all > PARALLEL_MAX_AXES) {
				this.#warnedParallelColumns = true;
				console.warn(
					`Parallel coordinates: ${all} columns across the chart's marks, drawing the first ${PARALLEL_MAX_AXES}.`
				);
			}
		}
		// Named as a shared axis is (table and column), so each shares with any
		// other chart showing the same column (domain sync). A held scale is kept
		// only under the same name: a mark on another table, same columns, re-keys.
		const names = wanted.map((column) => columnScaleName(this.#parallelTableOf(column), column));
		const current = [...this.#parallelScaleInstances];
		if (
			wanted.length === current.length &&
			wanted.every((c, i) => c === current[i][0] && current[i][1].name === names[i])
		)
			return;

		const next = new Map<string, LinearScaleState>();
		wanted.forEach((column, i) => {
			const held = this.#parallelScaleInstances.get(column);
			next.set(
				column,
				held && held.name === names[i]
					? held
					: (this.#scaleRegistry.getOrCreateScale(
							names[i],
							'linear',
							{},
							this.chartId
						) as LinearScaleState)
			);
		});
		const kept = new Set(next.values());
		for (const scale of this.#parallelScaleInstances.values()) {
			if (!kept.has(scale)) this.#scaleRegistry.deregisterChart(scale, this.chartId);
		}
		this.#parallelScaleInstances = next;
		this.#markScalesEntered();
		this.#parallelAxisOrder = wanted.map((_, i) => i);
		if (next.size > 0) this.#ensureReorder().resetSprings();
		else this.#reorder?.resetSprings();
	};

	get parallelScales(): {
		scaleStates: LinearScaleState[];
		columns: string[];
		axisOrder: number[];
	} | null {
		if (this.#parallelScaleInstances.size === 0) return null;
		return {
			scaleStates: [...this.#parallelScaleInstances.values()],
			columns: [...this.#parallelScaleInstances.keys()],
			axisOrder: this.#parallelAxisOrder
		};
	}

	/** Reorder parallel axes: move the axis at visual position `from` to position `to`. */
	reorderParallelAxis = (from: number, to: number): void => {
		const order = [...this.#parallelAxisOrder];
		const [moved] = order.splice(from, 1);
		order.splice(to, 0, moved);
		this.#parallelAxisOrder = order;
	};

	getRegisteredScaleRequirementsSummary = () => {
		return {
			x: this.scaleRequirements.x,
			y: this.scaleRequirements.y,
			resolvedTypes: this.scaleTypes
		};
	};

	clearCurrentDataPoints = (): void => {
		if (this.#xScaleInstance) this.#xScaleInstance.currentDataPoint = null;
		if (this.#yScaleInstance) this.#yScaleInstance.currentDataPoint = null;
	};

	#isContinuous(axis: 'x' | 'y'): boolean {
		return isContinuousScale(this.scaleTypes?.[axis]);
	}

	updateCurrentDataPoints = (
		innerPoint: { x: number; y: number },
		innerWidth: number,
		innerHeight: number
	): void => {
		if (this.#yScaleInstance?.invertScreenToData) {
			this.#yScaleInstance.currentDataPoint = this.#yScaleInstance.invertScreenToData(
				innerPoint.y,
				innerHeight,
				true
			);
		}
		if (this.#xScaleInstance?.invertScreenToData) {
			this.#xScaleInstance.currentDataPoint = this.#xScaleInstance.invertScreenToData(
				innerPoint.x,
				innerWidth,
				false
			);
		}
	};

	resetZoom = (resetX = true, resetY = true): void => {
		if (resetX && this.#isContinuous('x') && this.#xScaleInstance) {
			this.#xScaleInstance.resetZoom();
		}
		if (resetY && this.#isContinuous('y') && this.#yScaleInstance) {
			this.#yScaleInstance.resetZoom();
		}
	};

	/** Zoom the axes asked for that can zoom; whether any did. */
	accumulateZoom = (
		innerPoint: { x: number; y: number },
		scaleFactor: number,
		doX: boolean,
		doY: boolean,
		innerWidth: number,
		innerHeight: number
	): boolean => {
		let zoomed = false;
		if (doX && isPanZoomScale(this.#xScaleInstance)) {
			zoomed = this.#xScaleInstance.accumulateZoom(innerPoint.x / innerWidth, scaleFactor);
		}
		if (doY && isPanZoomScale(this.#yScaleInstance)) {
			zoomed =
				this.#yScaleInstance.accumulateZoom(1 - innerPoint.y / innerHeight, scaleFactor) || zoomed;
		}
		return zoomed;
	};

	startPan = (
		x: number,
		y: number,
		activePanX: boolean,
		activePanY: boolean,
		innerWidth: number,
		innerHeight: number
	): void => {
		this.activePanX = activePanX;
		this.activePanY = activePanY;

		const xInst = this.#xScaleInstance;
		if (activePanX && isPanZoomScale(xInst)) {
			const currentDomain = xInst.domain.current;

			this._xPanContext.initialScreenPos = x;
			this._xPanContext.initialDomain[0] = currentDomain[0];
			this._xPanContext.initialDomain[1] = currentDomain[1];
			this._xPanContext.domainWidth = currentDomain[1] - currentDomain[0];
			this._xPanContext.screenSize = innerWidth;
			this._xPanContext.lastScreenPos = x;

			xInst.setPanContext(this._xPanContext);
		}

		const yInst = this.#yScaleInstance;
		if (activePanY && isPanZoomScale(yInst)) {
			const currentDomain = yInst.domain.current;

			this._yPanContext.initialScreenPos = y;
			this._yPanContext.initialDomain[0] = currentDomain[0];
			this._yPanContext.initialDomain[1] = currentDomain[1];
			this._yPanContext.domainWidth = currentDomain[1] - currentDomain[0];
			this._yPanContext.screenSize = innerHeight;
			this._yPanContext.lastScreenPos = y;

			yInst.setPanContext(this._yPanContext);
		}
	};

	endPan = (): void => {
		this.activePanX = false;
		this.activePanY = false;

		const xInst = this.#xScaleInstance;
		if (isPanZoomScale(xInst)) {
			xInst.endPan();
		}
		const yInst = this.#yScaleInstance;
		if (isPanZoomScale(yInst)) {
			yInst.endPan();
		}
	};

	updatePanPosition = (screenX: number, screenY: number): void => {
		const xInst = this.#xScaleInstance;
		if (this.activePanX && isPanZoomScale(xInst)) {
			xInst.updatePanPosition(screenX, 0);
		}
		const yInst = this.#yScaleInstance;
		if (this.activePanY && isPanZoomScale(yInst)) {
			yInst.updatePanPosition(0, screenY);
		}
		// Parallel axis pan
		if (this.#parallelPanAxis) {
			this.#parallelPanAxis.updatePanPosition(0, screenY);
		}
	};

	// --- PARALLEL AXIS PAN/ZOOM ---

	#parallelPanAxis: LinearScaleState | null = null;

	// --- PARALLEL AXIS REORDER (delegated to ParallelAxisReorder) ---

	get reorderCurrentX(): number | null {
		return this.#reorder?.reorderCurrentX ?? null;
	}
	get reorderDataIdx(): number | null {
		return this.#reorder?.reorderDataIdx ?? null;
	}
	get animatedAxisXPositions(): number[] {
		return this.#reorder?.animatedAxisXPositions ?? [];
	}

	startParallelReorder = (innerX: number, innerWidth: number): boolean => {
		return this.#reorder?.startReorder(innerX, innerWidth) ?? false;
	};
	updateParallelReorder = (innerX: number, innerWidth: number): void => {
		this.#reorder?.updateReorder(innerX, innerWidth);
	};
	endParallelReorder = (): void => {
		this.#reorder?.endReorder();
	};
	cancelParallelReorder = (): void => {
		this.#reorder?.cancelReorder();
	};

	/** Find the nearest parallel axis DATA index from an inner x-coordinate.
	 *  Uses axisOrder for visual positioning. */
	#nearestParallelAxis(innerX: number, innerWidth: number): number | null {
		const order = this.#parallelAxisOrder;
		const n = order.length;
		if (n === 0) return null;
		const gap = n > 1 ? innerWidth / (n - 1) : innerWidth;
		let bestVisual = 0;
		let bestDist = Infinity;
		for (let v = 0; v < n; v++) {
			const axisX = n > 1 ? (v / (n - 1)) * innerWidth : innerWidth / 2;
			const dist = Math.abs(innerX - axisX);
			if (dist < bestDist) {
				bestDist = dist;
				bestVisual = v;
			}
		}
		return bestDist <= gap * 0.5 ? order[bestVisual] : null;
	}

	/** Get the parallel scale state by data index. */
	#parallelScaleAt(dataIdx: number): LinearScaleState | null {
		const values = [...this.#parallelScaleInstances.values()];
		return values[dataIdx] ?? null;
	}

	/** Start a pan on the nearest parallel axis. Returns true if a parallel axis was found. */
	startParallelPan = (
		screenY: number,
		innerX: number,
		innerWidth: number,
		innerHeight: number
	): boolean => {
		const idx = this.#nearestParallelAxis(innerX, innerWidth);
		if (idx == null) return false;
		const scale = this.#parallelScaleAt(idx);
		if (!scale || !scale.supportsPanZoom) return false;

		scale.setPanContext({
			screenSize: innerHeight,
			axis: 'y',
			initialScreenPos: screenY
		});
		this.#parallelPanAxis = scale;
		return true;
	};

	endParallelPan = (): void => {
		if (this.#parallelPanAxis) {
			this.#parallelPanAxis.endPan();
			this.#parallelPanAxis = null;
		}
	};

	/** Reset zoom on the nearest parallel axis, or all if no position given. */
	resetParallelZoom = (innerX?: number, innerWidth?: number): boolean => {
		if (this.#parallelScaleInstances.size === 0) return false;
		if (innerX != null && innerWidth != null) {
			const idx = this.#nearestParallelAxis(innerX, innerWidth);
			if (idx == null) return false;
			this.#parallelScaleAt(idx)?.resetZoom();
		} else {
			for (const scale of this.#parallelScaleInstances.values()) {
				scale.resetZoom();
			}
		}
		return true;
	};

	/** Zoom the nearest parallel axis. Returns true if a parallel axis was found. */
	zoomParallelAxis = (
		innerX: number,
		innerY: number,
		scaleFactor: number,
		innerWidth: number,
		innerHeight: number
	): boolean => {
		const idx = this.#nearestParallelAxis(innerX, innerWidth);
		if (idx == null) return false;
		const scale = this.#parallelScaleAt(idx);
		if (!scale || !scale.supportsPanZoom) return false;

		const visualCenter = 1 - innerY / innerHeight;
		scale.accumulateZoom(visualCenter, scaleFactor);
		return true;
	};

	xBandwidth = $derived.by(() => {
		if (this.scaleTypes?.x !== 'band' || !this.baseXScale || !this.layout.isReady) return 0;
		return (this.baseXScale as D3BandScale).bandwidth();
	});

	yBandwidth = $derived.by(() => {
		if (this.scaleTypes?.y !== 'band' || !this.baseYScale || !this.layout.isReady) return 0;
		return (this.baseYScale as D3BandScale).bandwidth();
	});

	setBinStepMultiplier(value: number): void {
		const clamped = clampBinMultiplier(value);
		if (Math.abs(clamped - this.binStepMultiplier) <= 0.001) return;
		if (this.config.setBinStepMultiplier) {
			this.config.setBinStepMultiplier(clamped);
		} else {
			this.#fallbackBinMultiplier = clamped;
		}
	}

	/** Scale the bin step multiplier by `1 + delta`; whether it changed (not at its bound). */
	adjustBinMultiplier(delta: number): boolean {
		const current = this.binStepMultiplier;
		const next = clampBinMultiplier(current + current * delta);
		if (Math.abs(next - current) <= 0.001) return false;
		if (this.config.setBinStepMultiplier) {
			this.config.setBinStepMultiplier(next);
		} else {
			this.#fallbackBinMultiplier = next;
		}
		return true;
	}

	getContextData() {
		const coordinator = this;
		return {
			get xScale() {
				return coordinator.xScale;
			},
			get yScale() {
				return coordinator.yScale;
			},
			get xTargetScale() {
				return coordinator.xTargetScale;
			},
			get yTargetScale() {
				return coordinator.yTargetScale;
			},
			get xLabel() {
				return coordinator.xLabel;
			},
			get yLabel() {
				return coordinator.yLabel;
			},
			get currentXDataPoint() {
				return coordinator.currentXDataPoint;
			},
			get currentYDataPoint() {
				return coordinator.currentYDataPoint;
			},
			get currentXScreenPoint() {
				return coordinator.currentXScreenPoint;
			},
			get currentYScreenPoint() {
				return coordinator.currentYScreenPoint;
			},
			get xScaleState() {
				return coordinator.xScaleState;
			},
			get yScaleState() {
				return coordinator.yScaleState;
			},
			get scaleTypes() {
				return coordinator.scaleTypes;
			},
			get scalesReady() {
				return coordinator.scalesReady;
			},
			get active() {
				return coordinator.active;
			},
			get scaleConfigurations() {
				return coordinator.scaleConfigurations;
			},
			get xBandwidth() {
				return coordinator.xBandwidth;
			},
			get yBandwidth() {
				return coordinator.yBandwidth;
			},
			registerScaleType: coordinator.registerScaleType,
			unregisterScaleType: coordinator.unregisterScaleType,
			setParallelColumns: coordinator.setParallelColumns,
			reorderParallelAxis: coordinator.reorderParallelAxis,
			get parallelReorderState() {
				return {
					dataIdx: coordinator.reorderDataIdx,
					currentX: coordinator.reorderCurrentX
				};
			},
			get parallelScales() {
				return coordinator.parallelScales;
			},
			get animatedAxisXPositions() {
				return coordinator.animatedAxisXPositions;
			},
			getRegisteredScaleRequirementsSummary: coordinator.getRegisteredScaleRequirementsSummary,
			get binStepMultiplier() {
				return coordinator.binStepMultiplier;
			},
			adjustBinMultiplier: (d: number) => coordinator.adjustBinMultiplier(d),
			setBinStepMultiplier: (v: number) => coordinator.setBinStepMultiplier(v)
		};
	}

	/**
	 * A scale snaps every extent change until a chart drawing it has its marks'
	 * first data in, so the domain is that chart's whole extent when it enters,
	 * and its axes show no ticks before then (the domain is a placeholder).
	 * Marked here when the chart's entrance gate opens, and again whenever the
	 * scale instances change after that.
	 */
	#entranceGateOff: (() => void) | null = null;

	#markScalesEntered(): void {
		const gate = this.config.entranceGate;
		if (gate && !gate.opened) return;
		for (const scale of [
			this.#xScaleInstance,
			this.#yScaleInstance,
			...this.#parallelScaleInstances.values()
		]) {
			if (scale instanceof LinearScaleState && !scale.entered) scale.entered = true;
		}
	}

	destroy(): void {
		this.#entranceGateOff?.();
		this.#entranceGateOff = null;
		this.#reorder?.destroy();
		this.#reorder = null;

		if (this.#scaleRegistry) {
			this.#scaleRegistry.removeChartUsage(this.chartId);
			this.#facetCells?.release();
			this.#facetCells = null;
		}

		// Clean up parallel column scales
		for (const scale of this.#parallelScaleInstances.values()) {
			this.#scaleRegistry.deregisterChart(scale, this.chartId);
		}
		this.#parallelScaleInstances = new Map();
		this.#parallelColumnsByMark.clear();

		this.#xScaleInstance = null;
		this.#yScaleInstance = null;
	}
}

/**
 * A parallel chart's axes: the union of its marks' column lists, each column
 * once, in mark order (the first mark's columns first, each in its own order).
 *
 * At most `max` (PARALLEL_MAX_AXES): the lines' and axes' per-axis arrays,
 * and the scale block they share, are sized for it. Columns past it are left
 * out: the ones that come last in that order.
 */
export function parallelAxisColumns(
	columnsByMark: ReadonlyMap<string, readonly string[]>,
	max: number = PARALLEL_MAX_AXES
): string[] {
	const axes: string[] = [];
	for (const list of columnsByMark.values()) {
		for (const column of list) if (!axes.includes(column)) axes.push(column);
	}
	return axes.length > max ? axes.slice(0, max) : axes;
}

/**
 * Effective axis scale types for renderers and shaders. When no mark currently
 * declares a requirement on an axis (e.g. the sole mark was hidden), retain the
 * last resolved type alongside the retained scale instance instead of bouncing
 * through `'linear'` and forcing axes/grid pipelines to recompile.
 */
export function resolveScaleTypes(
	configs: { x: { type: string } | null; y: { type: string } | null } | null | undefined,
	retained: { x: string | null; y: string | null }
): { x: string; y: string } {
	return {
		x: configs?.x?.type || retained.x || 'linear',
		y: configs?.y?.type || retained.y || 'linear'
	};
}

/**
 * Effective axis title: an explicit `label` (including `""`) always wins;
 * otherwise an active `config`'s inferred title wins (including `null` when
 * visible marks disagree on column name or use aggregates); only when no mark
 * declares a requirement on the axis (`config == null`) is `retained` kept.
 */
export function resolveAxisTitle(
	label: string | null | undefined,
	config: { title: string | null } | null | undefined,
	retained: string | null
): string | null {
	if (label != null) return label;
	return config ? config.title : retained;
}

/**
 * The forward link, an effect's body (ChartScales: Effect A): a source scale's
 * selection (an overview's brush) becomes the render scale's held domain, in
 * the render scale's offsets. Tracks the selection and both time origins.
 */
export function linkSelectionForward(
	sourceScale: LinearScaleState | null,
	renderInst: ScaleStateInstance | null
): void {
	if (!renderInst || !(renderInst instanceof LinearScaleState)) return;
	if (!sourceScale || sourceScale === renderInst) return;

	const extent = sourceScale.selectionExtent; // reactive trigger
	if (extent) {
		// Into this scale's offsets (time scales count from their own origin).
		// Tracked: an origin that moves later re-places the window.
		const shift = originShift(sourceScale, renderInst);
		if (shift === null) return;
		const lo = extent[0] + shift;
		const hi = extent[1] + shift;
		const [targetMin, targetMax] = untrack(() => renderInst.domain.target);
		if (!sameOffset(lo, targetMin) || !sameOffset(hi, targetMax)) {
			untrack(() => renderInst.setExternalDomain(lo, hi));
		}
	} else {
		untrack(() => renderInst.clearExternalDomain());
	}
}

/**
 * The backward link, an effect's body (ChartScales: Effect B): the render
 * scale's target (a detail chart's pan or zoom) becomes the source's selection,
 * in the source's offsets, or clears it at the full extent. Tracks the target.
 */
export function linkSelectionBackward(
	renderInst: ScaleStateInstance | null,
	sourceScale: LinearScaleState | null
): void {
	if (!renderInst || !(renderInst instanceof LinearScaleState)) return;
	if (!sourceScale || sourceScale === renderInst) return;

	const [targetMin, targetMax] = renderInst.domain.target; // reactive trigger

	// If detail is at full data extent, clear the selection (removes brush)
	const [extMin, extMax] = untrack(() => renderInst.effectiveExtent);
	if (targetMin === extMin && targetMax === extMax) {
		untrack(() => sourceScale.clearSelectionExtent());
		return;
	}

	// Propagate detail domain to source selection (creates or updates brush),
	// in the source's offsets.
	const shift = originShift(renderInst, sourceScale);
	if (shift === null) return;
	const lo = targetMin + shift;
	const hi = targetMax + shift;
	const current = untrack(() => sourceScale.selectionExtent);
	if (!current || !sameOffset(current[0], lo) || !sameOffset(current[1], hi)) {
		untrack(() => sourceScale.setSelectionExtent(lo, hi, 'external'));
	}
}

/**
 * Two offsets name the same place: equal within a microsecond (offsets on a
 * time axis are seconds). A window copied between time scales is shifted by
 * the gap between their origins, and shifted back it may differ in the last
 * bits; strict equality would let the two link effects answer each other.
 */
function sameOffset(a: number, b: number): boolean {
	return Math.abs(a - b) <= 1e-6 * Math.max(1, Math.abs(a));
}
