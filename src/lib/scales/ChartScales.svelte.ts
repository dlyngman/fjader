// src/lib/scales/ChartScales.svelte.ts
import { valueUnderPointer } from './HoverPoint.svelte';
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
import { followed, type BrushWindow } from './BrushWindow.svelte';
import type { BrushSource } from './ScaleRegistry.svelte';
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
import { SpreadScales } from './SpreadScales';
import {
	LinearScaleState,
	type AxisClaim,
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
export function columnTitle(channel: unknown): string | null | undefined {
	const field: unknown = isBinExpression(channel) ? channel.field : channel;
	if (typeof field === 'string') return field;
	if (!isNode(field)) return undefined;
	return isColumnRef(field) && !isColumnParam(field) ? field.column : null;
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

	/** What the chart's violins measure their widths on: on no axis of its own. */
	readonly spreadScales: SpreadScales;

	constructor(config: ChartScalesConfig) {
		this.config = config;
		this.gpuCoordinator = config.gpuCoordinator;
		this.#scaleRegistry = config.scaleRegistry;
		this.#getFacetChartIds = config.getFacetChartIds ?? null;
		this.spreadScales = new SpreadScales({
			registry: config.scaleRegistry,
			gpu: config.gpuCoordinator ?? null,
			chartIds: () => {
				const cells = this.#getFacetChartIds?.();
				return cells?.length ? cells : [this.chartId];
			}
		});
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

			// Limits and pinned ends (props: reactive through getters)
			const { config } = this;
			this.#claimAxis('x', {
				zoomLimit: config.xZoomLimit,
				panLimit: config.xPanLimit,
				disableZoom: config.xDisableZoom,
				pinned: config.xDomain ?? null
			});
			this.#claimAxis('y', {
				zoomLimit: config.yZoomLimit,
				panLimit: config.yPanLimit,
				disableZoom: config.yDisableZoom,
				pinned: config.yDomain ?? null
			});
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
				// Kept there for a chart whose canvas is not registered yet, or is
				// taken away and comes back (setChartScaleMapping).
				const chartIds = [this.chartId, ...(this.#getFacetChartIds?.() ?? [])];
				for (const id of chartIds) this.gpuCoordinator.setChartScaleMapping(id, mapping);
				return () => {
					for (const id of chartIds) this.gpuCoordinator.forgetChartScaleMapping(id);
				};
			}
		});

		// Effect: Drive rendering scale domain from the brush the chart follows
		// (forward direction: brush on overview → detail domain)
		this.#setupSelectionLink('x');
		this.#setupSelectionLink('y');
	}

	/** The scale each axis's claims are on (LinearScaleState.claim), to withdraw them from it. */
	#claimedOn: { x: LinearScaleState | null; y: LinearScaleState | null } = { x: null, y: null };
	#warnedPinnedBand = { x: false, y: false };

	/**
	 * What this chart asks of an axis's scale, which other charts may share: its
	 * limits and its pinned ends (`xDomain`). Withdrawn by #leaveScale. A pinned
	 * axis is the chart's own unless it is in a named group (#axisKey).
	 */
	#claimAxis(axis: 'x' | 'y', asked: AxisClaim): void {
		const inst = axis === 'x' ? this.#xScaleInstance : this.#yScaleInstance;
		if (asked.pinned && inst && !(inst instanceof LinearScaleState)) {
			if (!this.#warnedPinnedBand[axis]) {
				this.#warnedPinnedBand[axis] = true;
				console.warn(
					`<ChartContainer> ${axis}Domain is ignored on a ${inst.scaleType} axis: it fixes a ` +
						`continuous range. A band axis takes its categories from a mark's domain prop.`
				);
			}
		}
		const scale = inst instanceof LinearScaleState ? inst : null;
		// Dates are for the scale to come, not for the placeholder before it.
		const placeholder = inst !== null && inst === (axis === 'x' ? this.#unusedX : this.#unusedY);
		const claim = placeholder && !this.#pinsNumbers(axis) ? { ...asked, pinned: null } : asked;
		untrack(() => scale?.claim(`${this.chartId}:${axis}`, claim));
		this.#claimedOn[axis] = scale;
	}

	/**
	 * An axis is about to move off its scale, or the chart to go: take back what
	 * it asked of the scale, and the pointer's place if this chart put it there.
	 */
	#leaveScale(axis: 'x' | 'y'): void {
		untrack(() => {
			this.#claimedOn[axis]?.claim(`${this.chartId}:${axis}`, null);
			this.#hoveredOn[axis]?.hover.clear(this.chartId);
		});
		this.#claimedOn[axis] = null;
		this.#hoveredOn[axis] = null;
	}

	/**
	 * Link one axis to the brush it follows, both ways.
	 * - Effect A (forward): the brush's window → render.setExternalDomain()
	 * - Effect B (backward): render.domain.target → the window
	 *
	 * Critical: each effect must only track its *input* signal reactively.
	 * The comparison value (used for loop-prevention guards) is read inside
	 * untrack() so it doesn't create a spurious dependency that would cause
	 * the effects to fight each other during detail pan/zoom.
	 */
	#setupSelectionLink(axis: 'x' | 'y'): void {
		const useSelection = axis === 'x' ? this.config.useXSelection : this.config.useYSelection;
		if (!useSelection) return;
		const source = () => (axis === 'x' ? this.#xSource : this.#ySource)?.window ?? null;
		const render = () => (axis === 'x' ? this.#xScaleInstance : this.#yScaleInstance);

		// Forward first: where the brush followed changes (another one moved, this
		// one cleared), the axis goes to it before its own view is written back.
		$effect(() => linkSelectionForward(source(), render()));
		// Written back only as the view moves: a brush that comes, or that takes
		// over from one that went, has not been drawn by anyone.
		$effect(() => linkSelectionBackward(render(), untrack(source)));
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
	 * on a band axis its column (`sourceField`), since two columns'
	 * categories are not one axis.
	 */
	#scaleConfig(axisConfig: ResolvedScaleConfiguration): Record<string, unknown> {
		const cfg: Record<string, unknown> = { ...(axisConfig.config || {}) };
		const col = axisConfig.columnName;
		if (typeof col === 'string' && axisConfig.type === 'band') {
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
	#xSource = $derived.by(() => this.selectionSource('x'));
	#ySource = $derived.by(() => this.selectionSource('y'));

	/**
	 * The group this axis is named into, if it can be. Not on band: two
	 * columns' categories are not one axis. Time axes join, as numeric ones do:
	 * each mark draws its own date column from the shared origin.
	 */
	#groupName(axis: 'x' | 'y', config: ResolvedScaleConfiguration): string | null {
		const share = axis === 'x' ? this.config.xScale : this.config.yScale;
		if (!share) return null;
		const { type } = config;
		if (type !== 'band') return share;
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
	 * (selectionSource looks there first).
	 */
	#linkKey(_axis: 'x' | 'y', config: ResolvedScaleConfiguration): string | null {
		return config.columnName ? columnScaleName(config.table ?? null, config.columnName) : null;
	}

	/**
	 * A brush on `axis`, writing filter group `selection` (undefined: the
	 * default one), with its window: announce it to the charts that follow it.
	 * Returns the release. A chart that itself follows a brush is followed only
	 * by name (`useXSelection="<selection>"`, a cascade), never by table and
	 * column, so a `true` follower keeps finding the overview.
	 */
	registerBrushTarget(
		axis: 'x' | 'y',
		window: BrushWindow,
		selection?: string
	): (() => void) | undefined {
		const scale = axis === 'x' ? this.#xScaleInstance : this.#yScaleInstance;
		const config = this.scaleConfigurations?.[axis];
		if (!(scale instanceof LinearScaleState) || !config) return;
		return this.#scaleRegistry.addBrushTarget({
			window,
			scale,
			linkKey: this.#linkKey(axis, config),
			column: config.columnName ?? null,
			selection: selection ?? null,
			follows: !!(axis === 'x' ? this.config.useXSelection : this.config.useYSelection)
		});
	}

	/**
	 * The brush a following chart (`useXSelection`) takes its domain from, of
	 * several the last one moved that is still drawn (`followed`).
	 * Named (`useXSelection="b2"`): of the brushes writing that filter group,
	 * whatever their table, column or group, on another axis than its own.
	 * Else (`true`):
	 * 1. of those on its named group's scale, if another chart holds one;
	 * 2. of those under the same link key, which also finds an overview that
	 *    keeps its axis to itself;
	 * 3. with none, that scale itself, unbrushed (unbrushedSource), so charts
	 *    following it move together.
	 * A source has the follower's type.
	 */
	selectionSource(axis: 'x' | 'y'): BrushSource | null {
		const config = this.scaleConfigurations?.[axis];
		if (!config) return null;
		const follows = axis === 'x' ? this.config.useXSelection : this.config.useYSelection;
		const registry = this.#scaleRegistry;
		if (typeof follows === 'string' && follows) {
			const own = axis === 'x' ? this.#xScaleInstance : this.#yScaleInstance;
			const except = own instanceof LinearScaleState ? own : null;
			return followed(registry.brushesNamed(follows, config.type, except));
		}
		// Shared scales only (a group's or a column's): an own axis is named by
		// its chart, so a lookup here cannot return a follower's scale.
		const sourceConfig = this.#scaleConfig(config);
		const byKey = (name: string) => {
			const scale = registry.findScale(name, config.type, sourceConfig);
			return scale instanceof LinearScaleState ? scale : null;
		};

		const group = this.#groupName(axis, config);
		const grouped = group ? byKey(groupScaleName(group)) : null;
		if (grouped) return followed(registry.brushesOn(grouped)) ?? registry.unbrushedSource(grouped);

		const linkKey = this.#linkKey(axis, config);
		if (!linkKey) return null;
		const brushed = followed(registry.brushesUnder(linkKey, config.type));
		if (brushed) return brushed;
		const shared = byKey(linkKey);
		return shared && registry.unbrushedSource(shared);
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
		// What the chart had on a scale goes before the chart does: with no other
		// chart on it the scale is then destroyed, and must not be moved after.
		if (oldX !== nextX) this.#leaveScale('x');
		if (oldY !== nextY) this.#leaveScale('y');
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
			// A pinned axis waits for a data mark that has not asked yet, whose type
			// is not known while its table's schema loads: a time axis drawn as
			// numbers until then would be written in its date format, which throws.
			const pinned = !gate && this.#pinsNumbers(axis);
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

	/** Whether the axis's domain prop fixes an end with a number: what a placeholder can show, unlike a date. */
	#pinsNumbers(axis: 'x' | 'y'): boolean {
		const domain = axis === 'x' ? this.config.xDomain : this.config.yDomain;
		const ends = (domain ?? []).filter((end) => end != null);
		return ends.length > 0 && ends.every((end) => typeof end === 'number');
	}

	/**
	 * Whether `axis` is drawn by no mark and has no domain prop in numbers: its scale is
	 * a placeholder (fillUnusedAxes), and the axis, its ticks and its grid are
	 * not drawn.
	 */
	axisWithoutMarks(axis: 'x' | 'y'): boolean {
		const unused = axis === 'x' ? this.#unusedX : this.#unusedY;
		if (!unused || unused !== (axis === 'x' ? this.#xScaleInstance : this.#yScaleInstance)) {
			return false;
		}
		return !this.#pinsNumbers(axis);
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

	clearCurrentDataPoints = (): void => {
		this.#hoveredOn.x?.hover.clear(this.chartId);
		this.#hoveredOn.y?.hover.clear(this.chartId);
		this.#hoveredOn.x = null;
		this.#hoveredOn.y = null;
	};

	#isContinuous(axis: 'x' | 'y'): boolean {
		return isContinuousScale(this.scaleTypes?.[axis]);
	}

	updateCurrentDataPoints = (
		innerPoint: { x: number; y: number },
		innerWidth: number,
		innerHeight: number
	): void => {
		const x = this.#xScaleInstance;
		const y = this.#yScaleInstance;
		const on = this.#hoveredOn;
		if (y?.invertScreenToData) {
			y.hover.set(this.chartId, y.invertScreenToData(innerPoint.y, innerHeight, true));
			on.y = y;
		}
		if (x?.invertScreenToData) {
			x.hover.set(this.chartId, x.invertScreenToData(innerPoint.x, innerWidth, false));
			on.x = x;
		}
	};

	/**
	 * The view may have moved under a pointer that did not (a reset, a zoom out
	 * against the pan limit, another chart's gesture): the value there now, for
	 * the charts that draw this one's pointer on their own axes. Only that: no
	 * tooltip and no pick follows from it. For the cell the pointer is over.
	 */
	followPointer = (x: number, y: number, innerWidth: number, innerHeight: number): void => {
		this.#followOn('x', x, innerWidth);
		this.#followOn('y', y, innerHeight);
	};

	#followOn(axis: 'x' | 'y', at: number, size: number): void {
		const scale = axis === 'x' ? this.#xScaleInstance : this.#yScaleInstance;
		if (!(scale instanceof LinearScaleState) || this.#hoveredOn[axis] !== scale) return;
		const value = scale.hover.value;
		if (value === null) return;
		const now = valueUnderPointer(scale, value, at, size, axis === 'y');
		if (now !== null) scale.hover.set(this.chartId, now);
	}

	/** The scales this chart last wrote the pointer's place on. */
	#hoveredOn: { x: ScaleStateInstance | null; y: ScaleStateInstance | null } = { x: null, y: null };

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
			xInst.setPanContext({ screenSize: innerWidth, axis: 'x', initialScreenPos: x });
		}

		const yInst = this.#yScaleInstance;
		if (activePanY && isPanZoomScale(yInst)) {
			yInst.setPanContext({ screenSize: innerHeight, axis: 'y', initialScreenPos: y });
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
		// Off the scales other charts go on with, while this one still has them.
		this.#leaveScale('x');
		this.#leaveScale('y');

		this.#entranceGateOff?.();
		this.#entranceGateOff = null;
		this.#reorder?.destroy();
		this.#reorder = null;
		this.spreadScales.destroy();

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
 * The forward link, an effect's body: the window of the brush followed becomes
 * the render scale's held domain, in its own offsets. With no brush drawn, or
 * none left to follow, the scale goes back to its data. Tracks the window, and
 * the scale's origin on a time axis: one that moves later re-places it.
 */
export function linkSelectionForward(
	window: BrushWindow | null,
	renderInst: ScaleStateInstance | null
): void {
	if (!(renderInst instanceof LinearScaleState)) return;
	if (!window?.drawn) {
		untrack(() => renderInst.clearExternalDomain());
		return;
	}
	const range = window.rangeOn(renderInst); // reactive trigger
	if (!range) return;
	const lo = range[0];
	const hi = range[1];
	const [targetMin, targetMax] = untrack(() => renderInst.domain.target);
	if (!sameOffset(lo, targetMin) || !sameOffset(hi, targetMax)) {
		untrack(() => renderInst.setExternalDomain(lo, hi));
	}
}

/**
 * The backward link, an effect's body: the render scale's target (a detail
 * chart's pan or zoom) becomes the window of the brush it follows, which then
 * holds the scale as one drawn by hand does, or clears it at the full extent.
 * Tracks the target.
 */
export function linkSelectionBackward(
	renderInst: ScaleStateInstance | null,
	window: BrushWindow | null
): void {
	if (!(renderInst instanceof LinearScaleState)) return;

	// The reactive trigger, read with no brush to follow as well: one that comes
	// later is written by the next move, which must still run this.
	const [targetMin, targetMax] = renderInst.domain.target;
	if (!window) return;

	untrack(() => {
		// If detail is at full data extent, clear the selection (removes brush)
		const [extMin, extMax] = renderInst.effectiveExtent;
		if (targetMin === extMin && targetMax === extMax) {
			window.clear();
			return;
		}
		const current = window.rangeOn(renderInst);
		if (!current || !sameOffset(current[0], targetMin) || !sameOffset(current[1], targetMax)) {
			window.set(renderInst, targetMin, targetMax, 'external');
			// By the brush drawn there now: cleared, it lets this view go too.
			renderInst.holdDomain();
		}
	});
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
