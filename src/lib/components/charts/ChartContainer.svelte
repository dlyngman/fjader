<script lang="ts">
	import { ScaleGeneration } from '$lib/scales/ScaleGeneration.svelte';
	import { ChartVisibility } from './ChartVisibility.svelte';
	import { ChartHover } from './ChartHover.svelte';
	import { ChartReadout } from './ChartReadout.svelte';
	import { setContext, getContext, onDestroy, untrack } from 'svelte';
	import type { Snippet } from 'svelte';
	import { ChartLayout } from '$lib/layout/ChartLayout.svelte';
	import type { AxisDomain, Margin } from '$lib/types';
	import { ChartScales } from '$lib/scales/ChartScales.svelte';
	import { MarkContributions } from './MarkContributions';
	import { ChartConfig, type ChartProblem, type ChartStatus } from '$lib/config';
	import { getGPUContext } from '$lib/gpu';
	import type { ScaleRegistry, AnyScaleState } from '$lib/scales/ScaleRegistry.svelte';
	import type { ChartContext, EntranceMode, FieldRef } from '$lib/types';
	import type { ScaleRequirementFacts } from '$lib/scales/ScalePriorities';
	import type { BandScaleState } from '$lib/scales/BandScaleState.svelte';
	import type { DimValue } from '$lib/query-engine/categorical-identity';
	import { identityKeyFor } from '$lib/query-engine/identity-key';
	import { checkFacetCells } from './facet-limits';
	import { problemView } from './problem-view';
	import { FACET_LABEL_HEIGHT, hasTopYTitle } from './facet-margin';
	import ChartCell from './ChartCell.svelte';
	import {
		DECLARATION_CHART,
		DECLARATION_REGISTRY,
		DeclarationRegistry,
		type DeclarationChart
	} from './declarations.svelte';
	import WebGPUCanvas from '../rendering/WebGPUCanvas.svelte';
	import { CHART_TEXT_ATLAS, TextAtlas } from '$lib/gpu/text/TextAtlas.svelte';
	import { categoryLabel } from '$lib/query-engine/categorical-identity';
	import { clampBinMultiplier } from '$lib/lod/bin-multiplier';
	import { createDynamicLayerResolver, MARK_REGISTRY } from '$lib/spec/MarkRegistry';

	interface Props {
		xLabel?: string | null;
		yLabel?: string | null;
		/**
		 * Which charts share the x axis (domain, zoom and pan). By default axes
		 * on the same table and column share; an aggregate or a stacked or
		 * normalized measure is this chart's own. Labels are display only: they
		 * neither join nor split axes. A name shares with the charts naming it,
		 * across columns or tables (one measurement: start and end dates, two
		 * datasets' dates) on numeric and time axes; band and point ignore it with
		 * a warning, and share only the same table and column. False keeps the
		 * axis to this chart.
		 */
		xScale?: string | false;
		/** As `xScale`, for the y axis. */
		yScale?: string | false;
		/**
		 * The facet channel: a column name, or a fixed SQL expression over one.
		 *
		 * Whatever a categorical channel accepts anywhere else, because it goes
		 * through the same `identityKeyFor` and the same dim (#197) — an
		 * expression is keyed on its own text and gets an identity exactly as a
		 * column does. bin(), aggregates and window functions are refused for the
		 * reasons stated there, and the mark reports the refusal.
		 *
		 * Expressions matter here more than on an axis: one cell per distinct
		 * TIMESTAMP is one cell per row, so `date_trunc` is the operation a
		 * temporal facet almost always wants, and before this it could only be
		 * had by materialising a column in SQL first.
		 */
		fx?: FieldRef | null;
		/**
		 * Explicit cell order for the facet grid, as source values.
		 *
		 * Without it, cell order is the dim's — ordered by value, so id equals
		 * cell index and the two are indistinguishable. This is what makes them
		 * differ, which every part of the facet identity path depends on being
		 * handled and no chart previously exercised.
		 *
		 * Applied during MARK setup, not here. ScaleRegistry destroys a scale when
		 * its chart-id usage hits zero — clearing the explicit domain and the
		 * extents while keeping the instance — and a faceted container triggers
		 * exactly that when it stops being a single chart and becomes a grid. So
		 * anything registered at container init is wiped before the cells mount.
		 *
		 * Static, not reactive: changing it after mount will not move the cells.
		 *
		 * SHARED, and this will surprise you. ScaleRegistry keys scales by name
		 * plus type plus config, and a facet scale is named `__facet__<fx>`, so
		 * every ChartContainer faceting on the same field holds the SAME
		 * BandScaleState. Setting this reorders the cells of all of them, not
		 * just this one. Give a chart its own facet column when you want its
		 * order to be its own — the same workaround the positional `domain` prop
		 * needs, for the same reason.
		 */
		fxDomain?: DimValue[] | null;
		columns?: number | null;
		/**
		 * The chart's components: marks, `Grid`, `Frame`, the axes, overlays
		 * (`Crosshair`, `MarginLabel`, `SvgLayer`), brushes, `Toggle` and
		 * `Legend`. Each draws where it belongs, in every cell of a facet grid (a
		 * legend once, above the plot or to its right); the chart makes its own
		 * canvas for them.
		 */
		children?: Snippet;
		/**
		 * The chart's status, drawn by the host: given `{ loading, problems }`
		 * (ChartStatus), rendered in a layer over the whole chart, and rendered
		 * again as either changes.
		 *
		 * Given, it TAKES OVER: the chart then draws nothing of its own for a
		 * problem (no strip, no panel, no facet refusal). The library never
		 * draws a loading indicator; this is where a host draws one.
		 *
		 * The layer lets the pointer through to the chart; what the snippet
		 * renders takes it.
		 */
		status?: Snippet<[ChartStatus]>;
		/**
		 * Called with the chart's status (a plain copy) each time it changes:
		 * for chrome outside the chart, or a dashboard's own list of what is
		 * wrong. Not called at mount: a chart starts
		 * `{ loading: true, problems: [] }`, and the first call is the first
		 * change from that.
		 */
		onstatus?: (status: ChartStatus) => void;
		/**
		 * Removed in 0.3.0, with `canvas`, `foreground`, `interactors` and
		 * `overlay`: place the components as the chart's children. Typed never so
		 * an upgrade fails to type-check rather than render a blank chart.
		 */
		background?: never;
		canvas?: never;
		foreground?: never;
		interactors?: never;
		overlay?: never;
		wheelInteraction?: { dwellTimeMs?: number; momentumThreshold?: number; enabled?: boolean };
		xZoomLimit?: number;
		yZoomLimit?: number;
		xPanLimit?: number;
		yPanLimit?: number;
		xDisableZoom?: boolean;
		yDisableZoom?: boolean;
		/**
		 * A fixed range for a continuous x axis, `[min, max]`: `[0, 100]`, or
		 * `[0, null]` from zero up to the data (a null end follows it, rounded;
		 * a given one is exact). Dates, ISO strings or epoch milliseconds on a
		 * time axis. Zoom and pan stay on unless `xDisableZoom`, and a
		 * double-click returns here. Changing it moves the axis; null, the axis
		 * follows the data again. Passed at all, even as null, the axis is this
		 * chart's own from then on (unless `xScale` names a group), so a column
		 * shared with another chart does not pin that chart's too; never passed,
		 * it shares by table and column as usual. Not for band axes, whose
		 * categories a mark's `domain` gives.
		 */
		xDomain?: AxisDomain | null;
		/** As `xDomain`, for the y axis. */
		yDomain?: AxisDomain | null;
		margin?: Partial<Margin>;
		clipPadding?: number;
		/**
		 * The x domain follows an IntervalX brush (a linked detail chart) on an
		 * axis in the same named group (`xScale`, across columns or tables), else
		 * on the same table and column, of the same scale type. A string names
		 * the brush instead, by its filter group (`<IntervalX selection="b2">`),
		 * on any table or column: a chart following one brush can then carry the
		 * next (a cascade), which `true` never follows. Interval2D and
		 * ParallelBrushes only filter: they can't be followed. Fixed at mount.
		 */
		useXSelection?: boolean | string;
		/** As `useXSelection`, for y: follows an IntervalY brush. Fixed at mount. */
		useYSelection?: boolean | string;
		/**
		 * The tooltip's colours against the color-scheme the chart inherits:
		 * `contrast` is the opposite scheme (dark on a light page), `follow` the
		 * same. Unset, the nearest `data-fjader-tooltip` ancestor decides, else
		 * contrast. `--fjader-tooltip-bg`/`-text` set by the app override both.
		 */
		tooltipScheme?: 'contrast' | 'follow';
		/**
		 * How the marks enter when data first draws: 'auto' grows bars and
		 * areas from 0 and fades the rest, 'fade' fades everything, 'none'
		 * shows them at once. Reduced motion turns 'auto' into 'fade'.
		 */
		entrance?: EntranceMode;
		/** Chart-wide bin step multiplier for binned marks (default 1.0). */
		binStepMultiplier?: number;
	}

	let {
		xLabel = null,
		yLabel = null,
		xScale = undefined,
		yScale = undefined,
		fx = null,
		fxDomain = null,
		columns: facetColumns = null,
		children = undefined,
		status = undefined,
		onstatus = undefined,
		background: removedBackground,
		canvas: removedCanvas,
		foreground: removedForeground,
		interactors: removedInteractors,
		overlay: removedOverlay,
		entrance = 'auto',
		binStepMultiplier = 1.0,
		wheelInteraction = {
			dwellTimeMs: 250,
			momentumThreshold: 150,
			enabled: true
		},
		xZoomLimit = undefined,
		yZoomLimit = undefined,
		xPanLimit = undefined,
		yPanLimit = undefined,
		xDisableZoom = undefined,
		yDisableZoom = undefined,
		xDomain = undefined,
		yDomain = undefined,
		margin: marginOverride = {},
		clipPadding = 0,
		useXSelection = false,
		useYSelection = false,
		tooltipScheme = undefined
	}: Props = $props();

	// The chart snippets removed in 0.3.0. Svelte ignores an unknown prop, so a
	// chart upgraded as is would render blank with nothing said: say it, once.
	{
		const removed = Object.entries({
			background: removedBackground,
			canvas: removedCanvas,
			foreground: removedForeground,
			interactors: removedInteractors,
			overlay: removedOverlay
		})
			.filter(([, v]) => v !== undefined)
			.map(([k]) => k);
		const verb =
			removed.length > 1
				? 'props were removed in 0.3.0 and draw'
				: 'prop was removed in 0.3.0 and draws';
		if (removed.length > 0)
			console.warn(
				`fjader: <ChartContainer>'s ${removed.map((k) => `\`${k}\``).join(', ')} snippet ` +
					`${verb} ` +
					'nothing: place the components directly inside the chart, as its children ' +
					'(a canvas snippet: the contents of its canvasComponents).'
			);
	}

	const defaultMargin = { top: 30, right: 50, bottom: 35, left: 75 };
	// Derived: a margin prop changed after mount moves the plot (ChartCell syncs
	// it into its layout; a palette override still wins there).
	const cellMargin = $derived({ ...defaultMargin, ...marginOverride });

	// The chart's declarations (axes, parallel axes, the plot border), read by
	// every cell (charts/declarations).
	const declarationRegistry = new DeclarationRegistry();
	setContext(DECLARATION_REGISTRY, declarationRegistry);

	/**
	 * Room a facet cell adds above its plot. A y title on top needs two rows
	 * there: the cell's facet label, at the top of the cell, and the title, just
	 * above the plot; the top margin holds one, so a cell grows it by the label's
	 * height, unless `margin.top` was given. The cell's own layout, not the chart's
	 * margins: export and the palette see only the margins that were set. A legend
	 * at the right starts where the plots do, so it moves down with them.
	 */
	const facetTitleRoom = $derived(
		fx && marginOverride.top === undefined && hasTopYTitle(declarationRegistry.axes)
			? FACET_LABEL_HEIGHT
			: 0
	);

	// Layout — used for chartId (stable UUID) and legend positioning
	const layout = new ChartLayout({
		margin: untrack(() => cellMargin),
		height: 250,
		clipPadding
	});

	const scaleRegistry = getContext<ScaleRegistry>('scale-registry');
	const gpuCoordinator = getGPUContext();

	// --- Faceting ---
	//
	// Named and registered on the IDENTITY KEY, not on `fx` itself. For a column
	// the two are the same string; for an expression the key is its SQL text,
	// while `${fx}` on the node would name the scale after whatever toString
	// happens to produce. The key is also what CategoricalIdentity names the dim
	// after and what the mark looks the scale up by, so deriving all three from
	// one function is what stops them diverging (see identity-key.ts).
	const facetKey = identityKeyFor(fx);
	const facetBandScale = facetKey
		? (scaleRegistry.getOrCreateScale(
				`__facet__${facetKey.key}`,
				'band',
				{ sourceField: facetKey.key },
				layout.chartId
			) as BandScaleState)
		: null;
	// The container HOLDS this scale for its whole life, but its usage as a
	// *chart* is transient: it registers under layout.chartId, then becomes a
	// grid, and ChartScales' teardown calls removeChartUsage for that id. Usage
	// hits zero while the object is still in use by the container and every cell
	// it handed the reference to, and deregisterChart then destroys it, drops it
	// from scaleUsage and removes it from storage.
	//
	// So ownership is registered separately from chart usage, under an id that
	// lives exactly as long as this component. Synchronous here rather than in
	// onMount because the teardown it has to outlive happens before cells mount
	// — an onMount registration would restore the refcount after the eviction
	// instead of preventing it.
	//
	// Cells are NOT registered individually. They come and go with the facet
	// domain, which would reintroduce a window at every domain change; the
	// container outlives all of them and is the honest owner.
	const facetOwnerId = facetBandScale ? `${layout.chartId}-fx-owner` : null;
	if (facetBandScale && facetOwnerId) {
		scaleRegistry.registerChart(facetBandScale, facetOwnerId);
	}

	onDestroy(() => {
		if (facetBandScale && facetOwnerId) {
			scaleRegistry.deregisterChart(facetBandScale, facetOwnerId);
		}
	});

	const facetCategories = $derived(
		facetBandScale?.effectiveDomain?.length ? facetBandScale.effectiveDomain : null
	);

	// A grid of one chart per category, gated on the count. The dim's
	// own limit is three orders of magnitude higher and answers a different
	// question — see facet-limits.ts.
	const facetCheck = $derived(
		facetCategories ? checkFacetCells(facetCategories.length, facetKey?.key ?? 'fx') : null
	);
	const facetRefusal = $derived(facetCheck && !facetCheck.ok ? facetCheck.message : null);
	const isFaceted = $derived(!!facetCategories && !facetRefusal);
	const effectiveColumns = $derived(facetColumns ?? facetCategories?.length ?? 1);
	// Gated on isFaceted, not on facetCategories: a refused grid must not hand
	// out cell ids, or the marks compile a faceted pipeline for cells that are
	// never mounted.
	const facetChartIds = $derived(
		isFaceted ? (facetCategories?.map((_, i) => `${layout.chartId}-fx-${i}`) ?? []) : []
	);

	const facetingProps = {
		fx,
		fxDomain,
		get isFaceted() {
			return isFaceted;
		},
		get facetChartIds() {
			return facetChartIds;
		},
		get facetBandScale() {
			return facetBandScale;
		}
	};

	// --- ChartScales ---
	let scales = $state<ChartScales | null>(null);
	// Counts scale id swaps on the chart (a relabel): see ScaleGeneration.
	const scaleGeneration = new ScaleGeneration(() => scales);
	// Whether any cell is on screen; the cells report into it.
	const chartVisibility = new ChartVisibility(
		gpuCoordinator
			? {
					chartsUsing: (scale) => scaleRegistry.chartsUsing(scale as AnyScaleState),
					isChartVisible: (chartId) => gpuCoordinator.isChartVisible(chartId)
				}
			: null
	);
	// Whether the pointer is over any cell; the cells report into it.
	const chartHover = new ChartHover();
	// What a gesture just did, said for a moment in the margins (ReadoutCell).
	const chartReadout = new ChartReadout();

	// Queue for scale registrations that arrive before ChartScales is created.
	// Marks mount synchronously during render, but ChartScales is created in an
	// $effect (which runs after render). Without queuing, registerScaleType calls
	// from mark constructors silently fail via optional chaining on null.
	interface PendingRegistration {
		dimension: 'x' | 'y';
		type: string;
		priority: number;
		markId: string;
		config: Record<string, unknown>;
		columnName: FieldRef | null;
		facts?: ScaleRequirementFacts;
	}
	let pendingScaleRegistrations: PendingRegistration[] = [];

	// What the chart's marks contributed, by mark id: the chart owns it because
	// it outlives the lifecycles a mark rebuilds (see MarkContributions).
	const markContributions = new MarkContributions();

	/**
	 * Register a mark's scale requirement, or queue it until ChartScales exists.
	 * The one entry point for every context a mark can get (this container's,
	 * the cells'): a mark that registers from its constructor mounts before the
	 * scales are created, and a dropped registration leaves its chart with no
	 * scales at all.
	 */
	const registerScaleType: ChartContext['registerScaleType'] = (
		dimension,
		type,
		priority,
		markId,
		config,
		columnName,
		facts
	) => {
		// A lifecycle's registration landing after its mark left.
		if (markContributions.departed(markId)) return;
		const dim = dimension as 'x' | 'y';
		if (scales) {
			scales.registerScaleType(dim, type, priority, markId, config, columnName, facts);
		} else {
			pendingScaleRegistrations.push({
				dimension: dim,
				type,
				priority,
				markId,
				config,
				columnName,
				facts
			});
		}
	};
	/** Unregister, or drop the queued registration of a mark gone before the scales came. */
	const unregisterScaleType: ChartContext['unregisterScaleType'] = (dimension, markId) => {
		if (scales) scales.unregisterScaleType(dimension, markId);
		else
			pendingScaleRegistrations = pendingScaleRegistrations.filter(
				(r) => r.dimension !== dimension || r.markId !== markId
			);
	};
	/** A parallel mark's columns; refused for a mark that has left. */
	const setParallelColumns: ChartContext['setParallelColumns'] = (markId, columns, table) => {
		if (markContributions.departed(markId)) return;
		scales?.setParallelColumns(markId, columns, table);
	};
	const placeExtent: ChartContext['placeExtent'] = (markId, axis, state) =>
		markContributions.place(markId, axis, state);
	const placeColumnExtent: ChartContext['placeColumnExtent'] = (markId, column, state) =>
		markContributions.placeColumn(markId, column, state);
	/**
	 * Hide a mark non-destructively: take back its extents, scale-type
	 * requirements, parallel columns and entrance hold while keeping its
	 * ChartConfig entry alive so it can be shown again or undone.
	 */
	const suspendMark: NonNullable<ChartContext['suspendMark']> = (markId) => {
		markContributions.suspend(markId);
		unregisterScaleType('x', markId);
		unregisterScaleType('y', markId);
		scales?.setParallelColumns(markId, [], null, { holdIfEmpty: true });
		chartConfig.entrance.release(markId);
	};
	/** Re-allow a hidden mark to register scale requirements and extents on show. */
	const resumeMark: NonNullable<ChartContext['resumeMark']> = (markId) => {
		markContributions.resume(markId);
	};
	/**
	 * A mark leaves the chart (its unmount): its extents, scale-type
	 * requirements, parallel columns and entrance hold go, and its later writes
	 * are refused. Not on a lifecycle rebuild, whose successor holds the same id
	 * and takes them over. A mark whose table is unset while it stays mounted
	 * keeps its contributions until it unmounts.
	 */
	const unregisterMark: ChartContext['unregisterMark'] = (markId) => {
		suspendMark(markId);
		scales?.setParallelColumns(markId, []);
		chartConfig.unregisterMark(markId);
	};

	// The chart's scales, built once. The props reach them as getters, which
	// ChartScales' own effect tracks: a changed label re-keys the axis scale in
	// place (#resolveScaleInstances). Read here, they would rebuild the scales
	// from empty, and until every mark registered again the chart would resolve
	// to (linear, linear): its renderers recompiled for that, and a legend lost
	// its color use.
	$effect(() => {
		const newScales = new ChartScales({
			get xLabel() {
				return xLabel;
			},
			get yLabel() {
				return yLabel;
			},
			get xScale() {
				return xScale;
			},
			get yScale() {
				return yScale;
			},
			layout,
			gpuCoordinator,
			scaleRegistry: scaleRegistry,
			getFacetChartIds: () => facetChartIds,
			axisFormat: (axis) => declarationRegistry.axisFormat(axis),
			get xZoomLimit() {
				return xZoomLimit;
			},
			get yZoomLimit() {
				return yZoomLimit;
			},
			get xPanLimit() {
				return xPanLimit;
			},
			get yPanLimit() {
				return yPanLimit;
			},
			get xDisableZoom() {
				return xDisableZoom;
			},
			get yDisableZoom() {
				return yDisableZoom;
			},
			get xDomain() {
				return xDomain;
			},
			get yDomain() {
				return yDomain;
			},
			// Fixed when the chart mounts: ChartScales sets up the selection link in
			// its constructor, so a getter would subscribe this effect and a toggle
			// would rebuild the scales from empty.
			useXSelection: untrack(() => useXSelection),
			useYSelection: untrack(() => useYSelection),
			entranceGate: chartConfig.entrance,
			getBinStepMultiplier: () => chartConfig.chartProps?.binStepMultiplier ?? 1.0,
			setBinStepMultiplier: (v) => chartConfig.setChartProp('binStepMultiplier', v)
		});

		// Replay any scale registrations that were queued before scales existed.
		// Untracked: they run inside the effect that creates the scales, and
		// whatever a registration reads must not become a reason to rebuild the
		// chart's scales from empty.
		untrack(() => {
			for (const reg of pendingScaleRegistrations) {
				newScales.registerScaleType(
					reg.dimension,
					reg.type,
					reg.priority,
					reg.markId,
					reg.config,
					reg.columnName,
					reg.facts
				);
			}
		});
		pendingScaleRegistrations = [];

		scales = newScales;

		return () => {
			if (newScales) {
				newScales.destroy();
			}
		};
	});

	// --- ChartConfig (reactive configuration store) ---
	const NO_FACET_PROBLEMS: readonly ChartProblem[] = [];
	const chartConfig = new ChartConfig();
	// What the chart says of its problems, or null: none. The marks are read
	// only when there is one.
	const problems = $derived.by(() => {
		const current = chartConfig.problems;
		return current.length === 0 ? null : problemView(current, [...chartConfig.entries.values()]);
	});
	// The container's side of the chart's status (ChartConfig.describe): what
	// it knows of the chart that the marks do not, its facet.
	const facetProblems = $derived.by((): readonly ChartProblem[] => {
		if (!facetCheck?.message) return NO_FACET_PROBLEMS;
		return [
			{
				markId: null,
				kind: 'facet',
				severity: facetCheck.ok ? 'warning' : 'fatal',
				message: facetCheck.message
			}
		];
	});
	chartConfig.describe({
		// A faceted chart is loading until its categories are known: its cells,
		// and their marks, mount only then. Not when it is refused, nor when no
		// data mark of it can draw (the panel's own condition): neither will
		// ever load. One broken mark beside a healthy one is still loading: the
		// healthy one's categories are on their way, and saying "loaded" now
		// would be taken back when they land. An unfaceted chart, and a faceted
		// one with its grid: the entrance gate's.
		loading: () => {
			if (!fx) return null;
			if (facetRefusal) return false;
			if (!facetCategories) return !problems?.panel;
			return null;
		},
		problems: () => facetProblems
	});
	// Read as it is called: a callback replaced is the one called.
	chartConfig.watchStatus(() => onstatus);

	// What its reader dismissed (a strip, or the panel) stays away while it
	// would say the same thing; anything else to say brings it back, a strip
	// that became a panel included (the mark that still drew has left).
	const problemsKey = $derived(
		problems
			? `${problems.panel}\n${problems.severity}\n${problems.lines.join('\n')}\n${problems.more}`
			: ''
	);
	let dismissedProblems = $state<string | null>(null);
	onDestroy(() => chartConfig.entrance.destroy());
	onDestroy(() => chartHover.destroy());
	onDestroy(() => chartReadout.destroy());

	// Register chart-level props for palette overrides
	chartConfig.registerChart({
		entrance: () => entrance,
		marginTop: () => cellMargin.top,
		marginRight: () => cellMargin.right,
		marginBottom: () => cellMargin.bottom,
		marginLeft: () => cellMargin.left,
		binStepMultiplier: () => clampBinMultiplier(binStepMultiplier)
	});

	// --- Marks-only context for hidden container (faceted mode) ---
	// In non-faceted mode, ChartCell overrides this with a full context.
	// In faceted mode, marks in the hidden container use this minimal context.
	const marksContext: ChartContext = {
		get width() {
			return layout.width;
		},
		get height() {
			return layout.height;
		},
		get innerWidth() {
			return layout.innerWidth;
		},
		get innerHeight() {
			return layout.innerHeight;
		},
		get margin() {
			return layout.margin;
		},
		get chartId() {
			return layout.chartId;
		},
		get clipPathId() {
			return layout.clipPathId;
		},
		get clipPathUrl() {
			return layout.clipPathUrl;
		},
		get isReady() {
			return layout.isReady;
		},
		get innerTransform() {
			return layout.innerTransform;
		},
		get dimensions() {
			return layout.dimensions;
		},

		updateWidth: (w) => layout.updateWidth(w),
		updateHeight: (h) => layout.updateHeight(h),
		updateMargin: (m) => layout.updateMargin(m),
		toInnerCoordinates: (p) => layout.toInnerCoordinates(p),
		toScreenCoordinates: (p) => layout.toScreenCoordinates(p),
		isWithinInnerBounds: (p) => layout.isWithinInnerBounds(p),
		getActiveAxes: (p) => layout.getActiveAxes(p),
		reset: () => layout.reset(),
		getDebugInfo: () => layout.getDebugInfo(),

		get xScale() {
			return scales?.xScale;
		},
		get yScale() {
			return scales?.yScale;
		},
		get xTargetScale() {
			return scales?.xTargetScale;
		},
		get yTargetScale() {
			return scales?.yTargetScale;
		},

		get xLabel() {
			return scales?.xLabel;
		},
		get yLabel() {
			return scales?.yLabel;
		},
		get xTitle() {
			return scales?.xTitle ?? null;
		},
		get yTitle() {
			return scales?.yTitle ?? null;
		},
		get xColumnName() {
			return scales?.xColumnName ?? null;
		},
		get yColumnName() {
			return scales?.yColumnName ?? null;
		},

		get readout() {
			return chartReadout;
		},
		get currentXDataPoint() {
			return scales?.currentXDataPoint;
		},
		get currentYDataPoint() {
			return scales?.currentYDataPoint;
		},
		get currentXScreenPoint() {
			return scales?.currentXScreenPoint;
		},
		get currentYScreenPoint() {
			return scales?.currentYScreenPoint;
		},
		get pointerInCell() {
			return chartHover.hovered;
		},

		get xScaleState() {
			return scales?.xScaleState;
		},
		get scaleGeneration() {
			return scaleGeneration.value;
		},
		axisWithoutMarks: (axis) => scales?.axisWithoutMarks(axis) ?? false,
		get visible() {
			return chartVisibility.visible;
		},
		shownElsewhere: (scale) => chartVisibility.shownElsewhere(scale),
		get hovered() {
			return chartHover.hovered;
		},
		get gesturing() {
			return chartHover.gesturing;
		},
		get yScaleState() {
			return scales?.yScaleState;
		},
		get scaleTypes() {
			return scales?.scaleTypes;
		},
		get scalesReady() {
			return scales?.scalesReady;
		},
		get active() {
			return scales?.active;
		},

		get xBandwidth() {
			return scales?.xBandwidth;
		},
		get yBandwidth() {
			return scales?.yBandwidth;
		},

		registerScaleType,
		unregisterScaleType,
		placeExtent,
		placeColumnExtent,
		unregisterMark,
		suspendMark,
		resumeMark,

		// Not queued, unlike registerScaleType: a facet pass-through mark that sets
		// columns before the scales exist loses them (no page facets parallel coordinates).
		setParallelColumns,
		reorderParallelAxis: (from, to) => scales?.reorderParallelAxis(from, to),
		get parallelReorderState() {
			return { dataIdx: scales?.reorderDataIdx ?? null, currentX: scales?.reorderCurrentX ?? null };
		},
		get animatedAxisXPositions() {
			return scales?.animatedAxisXPositions ?? [];
		},
		axisFormat: (axis) => declarationRegistry.axisFormat(axis),

		get parallelScales() {
			return scales?.parallelScales ?? null;
		},

		get binStepMultiplier() {
			return (
				scales?.binStepMultiplier ??
				clampBinMultiplier(chartConfig.chartProps?.binStepMultiplier ?? 1.0)
			);
		},
		adjustBinMultiplier: (delta: number) => scales?.adjustBinMultiplier(delta) ?? false,
		setBinStepMultiplier: (value: number) => scales?.setBinStepMultiplier(value),

		get tooltipManager() {
			return null;
		},

		fx,
		fxDomain,
		get isFaceted() {
			return isFaceted;
		},
		get facetChartIds() {
			return facetChartIds;
		},
		get facetBandScale() {
			return facetBandScale;
		},

		config: chartConfig,
		gpuCoordinator,

		onChartClick: null,
		onInteractorPointerDown: null,
		onInteractorPointerMove: null,
		onInteractorPointerUp: null,
		onInteractorDragEnd: null,
		// Presses belong to the chart cells, whose context the brushes get.
		reroutePress: () => {},
		activators: new Set()
	};

	setContext('chart', marksContext);
	// The legends declared in the chart, by where it places them.
	const topLegends = $derived(declarationRegistry.legends('top'));
	const rightLegends = $derived(declarationRegistry.legends('right'));
	// What a declaration may read of the chart: what every cell shares.
	const declarationChart: DeclarationChart = {
		chartId: layout.chartId,
		config: chartConfig,
		get xScaleState() {
			return scales?.xScaleState;
		},
		get yScaleState() {
			return scales?.yScaleState;
		},
		get xColumnName() {
			return scales?.xColumnName ?? null;
		},
		get yColumnName() {
			return scales?.yColumnName ?? null;
		},
		get xLabel() {
			return scales?.xLabel;
		},
		get yLabel() {
			return scales?.yLabel;
		},
		get parallelScales() {
			return scales?.parallelScales ?? null;
		},
		registerBrushTarget: (axis, selection) => scales?.registerBrushTarget(axis, selection),
		get colorScales() {
			return scaleRegistry.colorScalesOf(layout.chartId);
		}
	};
	setContext(DECLARATION_CHART, declarationChart);
	// The chart's text atlas: its strings and slots, painted by each of its
	// canvases (one, or a facet grid's cells), so text layers in a facet grid's
	// pass-through canvas (<Labels>, TextMark) draw in every cell.
	setContext(CHART_TEXT_ATLAS, new TextAtlas());

	// Dynamic layers added through ChartConfig.addMark / replaceMark, resolved
	// into mark components + props and rendered alongside static Svelte children
	// inside the single chartMarks snippet (works for both unfaceted and faceted).
	// WeakMap-cached by immutable DynamicLayer object so adding/removing one
	// layer preserves expression and transform identities on all other layers.
	const resolveDynamicLayer = createDynamicLayerResolver();
	const resolvedDynamicLayers = $derived(chartConfig.mountedDynamicLayers.map(resolveDynamicLayer));

	// The chart's canvas, with its children as its components: the unfaceted
	// cell renders it, or a facet grid renders it once, in the hidden marks
	// container (the pass-through), whose marks every cell's canvas draws.
</script>

{#snippet chartMarks()}
	{@render children?.()}
	{#each resolvedDynamicLayers as layer (layer.id)}
		{@const MarkComponent = layer.component}
		<MarkComponent _markId={layer.id} {...layer.props} />
	{/each}
	{#each chartConfig.derivedLayers as layer (layer.id)}
		{@const MarkComponent = MARK_REGISTRY[layer.mark]}
		{#if MarkComponent}
			<MarkComponent _markId={layer.id} {...layer.props()} />
		{/if}
	{/each}
{/snippet}

{#snippet chartCanvas()}
	<WebGPUCanvas components={chartMarks} />
{/snippet}

<!-- What is wrong with the chart's marks, said on the chart: a blank plot and
     a console line is no way to learn that a table is missing. Nothing is
     mounted for a chart with no problem. -->
<!-- Over the plot area, inside the axes: no mark of the chart that draws data
     can. Over it, not in its place: the marks stay mounted, and say when
     they can draw again. Placed by the cell, which knows where its plot is. -->
{#snippet plotPanel()}
	{#if problems}
		<div
			class="chart-problem over"
			class:fatal={problems.severity === 'fatal'}
			role={problems.severity === 'fatal' ? 'alert' : 'status'}
		>
			{@render problemLines(problems)}
			{@render dismissProblems('corner')}
		</div>
	{/if}
{/snippet}

<!-- Puts away what the chart says of its problems: its reader has read it.
     It comes back when what it says changes. -->
{#snippet dismissProblems(place)}
	<button
		type="button"
		class="chart-problem-dismiss"
		class:corner={place === 'corner'}
		aria-label="Dismiss"
		title="Dismiss"
		onclick={() => (dismissedProblems = problemsKey)}>×</button
	>
{/snippet}

{#snippet problemLines(view)}
	{#each view.lines as line, i (i)}
		<p>{line}</p>
	{/each}
	{#if view.more > 0}
		<p>And {view.more} more: see the console.</p>
	{/if}
{/snippet}

<div
	class="figure-container"
	data-fjader-chart
	bind:clientWidth={layout.width}
	data-fjader-tooltip={tooltipScheme}
	style:--fjader-font={scaleRegistry.themeColors?.font}
>
	<!-- Resolves the theme's page colours (light-dark(), var()) and reads the
	     page's palette (--fjader-color-1..N): the first chart mounted does. -->
	<span
		class="fjader-theme-probe"
		hidden
		{@attach (probe) => scaleRegistry.themeColors?.attachProbe(probe)}
	></span>
	{#if topLegends.length > 0}
		<div
			class="legend-container legend-top"
			class:legend-top-reserved={topLegends.some((l) => l.inferred)}
			style:padding-left="{cellMargin.left}px"
			style:padding-right="{cellMargin.right}px"
		>
			{#each topLegends as declared (declared)}
				{@render declared.snippet()}
			{/each}
		</div>
	{/if}

	{#if !status && problems && !problems.panel && problemsKey !== dismissedProblems}
		<!-- A strip, in the layout: some mark still draws, and the plot stays.
		     Its reader can put it away; it comes back when what it says changes. -->
		<div
			class="chart-problem strip"
			class:fatal={problems.severity === 'fatal'}
			role={problems.severity === 'fatal' ? 'alert' : 'status'}
		>
			<div class="chart-problem-lines">
				{@render problemLines(problems)}
			</div>
			{@render dismissProblems('strip')}
		</div>
	{/if}

	{#if fx}
		<!-- Faceted mode -->
		<div class="facet-marks-container">
			{@render chartCanvas()}
		</div>

		{#if facetRefusal}
			<!-- Shown, not logged. A blank area plus a console line is the failure
			     mode the dim's refusals were written to avoid. A host that draws
			     the status itself is handed it instead (`status.problems`). -->
			{#if !status}
				<div class="chart-problem fatal fills" role="alert">{facetRefusal}</div>
			{/if}
		{:else if facetCategories}
			{#if facetCheck?.message && !status}
				<div class="chart-problem">{facetCheck.message}</div>
			{/if}
			<div class="facet-grid" style:grid-template-columns="repeat({effectiveColumns}, 1fr)">
				{#if !status && problems?.panel && problemsKey !== dismissedProblems}
					<!-- Over the grid of cells: no mark of the chart that draws data can. -->
					<div
						class="chart-problem over grid"
						class:fatal={problems.severity === 'fatal'}
						role={problems.severity === 'fatal' ? 'alert' : 'status'}
					>
						{@render problemLines(problems)}
						{@render dismissProblems('corner')}
					</div>
				{/if}
				<!-- Keyed by POSITION (the cell's chart id), not by category. A cell is
				     a slot of the grid: its chart id and facet index are taken once,
				     at mount, and the GPU asks the facet scale which id sits at that
				     slot (idAtSlot), so a reorder changes what a cell draws and
				     rewrites nothing. Keyed by category, a reorder (an fxDomain
				     landing after the dim's own order) moved each mounted cell to
				     its category's new place with the index it was mounted at: its
				     heading named one category and its bars were another's. -->
				{#each facetCategories as cat, i (facetChartIds[i])}
					<ChartCell
						cellChartId={facetChartIds[i]}
						facetIndex={i}
						facetLabel={String(categoryLabel(cat))}
						extraTop={facetTitleRoom}
						margin={{ top: 20, right: 10, bottom: 35, left: 55 }}
						{scales}
						{registerScaleType}
						{unregisterScaleType}
						{placeExtent}
						{placeColumnExtent}
						{unregisterMark}
						{suspendMark}
						{resumeMark}
						{setParallelColumns}
						{scaleGeneration}
						{chartVisibility}
						{chartHover}
						{chartReadout}
						{chartConfig}
						{facetingProps}
						{gpuCoordinator}
						{wheelInteraction}
						canvas={null}
					/>
				{/each}
			</div>
		{:else if !status && problems?.panel && problemsKey !== dismissedProblems}
			<!-- No categories yet, and none coming: the chart's marks failed before
			     its facet was known (a table that is not there, a facet with no
			     identity, props a mark refuses). In the grid's place. -->
			<div
				class="chart-problem over"
				class:fatal={problems.severity === 'fatal'}
				role={problems.severity === 'fatal' ? 'alert' : 'status'}
			>
				{@render problemLines(problems)}
				{@render dismissProblems('corner')}
			</div>
		{/if}
		<!-- Nothing while the facet's categories are being found: the library
		     draws no loading indicator. A host draws its own from the chart's
		     status, which says it is loading. -->
	{:else if scales}
		<!-- Normal (non-faceted) mode. Once the chart's scales exist (the effect
		     above, right after the first render): the cell's marks mount without
		     waiting for WebGPU, and everything they hand the chart's scales
		     (requirements, parallel columns) needs them there. Replaced, never
		     unset, so this does not remount the cell. -->
		<ChartCell
			cellChartId={layout.chartId}
			margin={cellMargin}
			{clipPadding}
			{scales}
			{registerScaleType}
			{unregisterScaleType}
			{placeExtent}
			{placeColumnExtent}
			{unregisterMark}
			{suspendMark}
			{resumeMark}
			{setParallelColumns}
			{scaleGeneration}
			{chartVisibility}
			{chartHover}
			{chartReadout}
			{chartConfig}
			{facetingProps}
			{gpuCoordinator}
			{wheelInteraction}
			canvas={chartCanvas}
			plotProblem={!status && problems?.panel && problemsKey !== dismissedProblems
				? plotPanel
				: null}
		/>
	{/if}

	{#if rightLegends.length > 0}
		<div
			class="legend-container legend-right"
			style:top="{cellMargin.top + facetTitleRoom}px"
			style:left="{cellMargin.left + layout.innerWidth + 8}px"
		>
			{#each rightLegends as declared (declared)}
				{@render declared.snippet()}
			{/each}
		</div>
	{/if}

	{#if status}
		<div class="chart-status">
			{@render status(chartConfig.status)}
		</div>
	{/if}
</div>

<style>
	/* A chart lays itself out in border-box, the way it is developed and tested:
	   its pages (open-props' normalize) and marimo (Tailwind's reset) set it on
	   every element, Jupyter leaves the default content-box. Scoped to the chart,
	   so the host page keeps its own; :where() gives it no specificity, so a
	   component's own box-sizing still wins. */
	:global {
		:where(
			[data-fjader-chart],
			[data-fjader-chart] *,
			[data-fjader-chart] ::before,
			[data-fjader-chart] ::after
		) {
			box-sizing: border-box;
		}
	}

	.figure-container {
		display: flex;
		flex-direction: column;
		flex: 1;
		height: 100%;
		position: relative;
		overflow: visible;
	}

	.legend-container {
		pointer-events: none;
	}

	.legend-top {
		flex-shrink: 0;
		margin-bottom: -20px;
		position: relative;
		z-index: 4;
	}

	/* An inferred top legend can swap between a continuous ramp (~50px),
	   ordinal swatches (~33px), and empty; reserve the taller height so
	   the inner plot area stays stationary during mark handoffs. */
	.legend-top-reserved {
		min-height: 52px;
		display: flex;
		flex-direction: column;
		justify-content: flex-end;
	}

	.legend-right {
		position: absolute;
		/* Bounded by the chart's right edge: a long label ellipsises in the
		   margin rather than running off it. The plot's width is unchanged. */
		right: 0;
		z-index: 4;
		overflow-y: auto;
		max-height: calc(100% - 60px);
	}

	.facet-marks-container {
		position: absolute;
		width: 0;
		height: 0;
		overflow: hidden;
		pointer-events: none;
	}

	.facet-grid {
		display: grid;
		flex: 1;
		min-height: 0;
		gap: 4px;
		/* For the problem panel laid over it. */
		position: relative;
	}

	/* What is wrong with the chart, said on it: a strip in the layout above the
	   plot (muted for a warning), or filling or covering the plot when nothing
	   of it can draw. Text a reader can select and copy. */
	.chart-problem {
		flex: 0 0 auto;
		padding: 10px 12px;
		border-radius: 4px;
		font-size: 12px;
		line-height: 1.45;
		color: var(--fjader-text-muted, #6b7280);
		overflow-wrap: anywhere;
		user-select: text;
	}

	.chart-problem :global(p) {
		margin: 0;
	}

	.chart-problem :global(p + p) {
		margin-top: 4px;
	}

	.chart-problem.fatal {
		color: var(--fjader-error-text, #b00020);
		background: var(--fjader-error-bg, rgba(176, 0, 32, 0.06));
	}

	/* In place of the plot (a refused facet grid), or over it. */
	.chart-problem.fills,
	.chart-problem.over {
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		text-align: center;
	}

	.chart-problem.fills {
		flex: 1;
	}

	/* Fills the plot area the cell lays it over; or the whole grid of a
	   faceted chart, which has a plot area a cell. */
	.chart-problem.over {
		position: relative;
		flex: 1;
		min-width: 0;
		overflow: auto;
		/* Room for the dismiss button in its corner. */
		padding-right: 28px;
		padding-left: 28px;
	}

	.chart-problem-dismiss.corner {
		position: absolute;
		top: 6px;
		right: 6px;
		margin: 0;
	}

	.chart-problem.strip {
		display: flex;
		align-items: flex-start;
		gap: 8px;
	}

	.chart-problem-lines {
		flex: 1;
		min-width: 0;
	}

	.chart-problem-dismiss {
		flex: 0 0 auto;
		margin: -4px -4px 0 0;
		padding: 2px 6px;
		border: none;
		border-radius: 4px;
		background: none;
		color: inherit;
		font: inherit;
		font-size: 14px;
		line-height: 1;
		cursor: pointer;
		opacity: 0.7;
	}

	.chart-problem-dismiss:hover,
	.chart-problem-dismiss:focus-visible {
		opacity: 1;
		background: color-mix(in srgb, currentColor 12%, transparent);
	}

	.chart-problem.over.grid {
		position: absolute;
		inset: 0;
		z-index: 2;
	}

	/* The host's own status chrome: over the whole chart, letting the pointer
	   through to it but for what the host renders there. */
	.chart-status {
		position: absolute;
		inset: 0;
		z-index: 5;
		pointer-events: none;
	}

	.chart-status > :global(*) {
		pointer-events: auto;
	}
</style>
