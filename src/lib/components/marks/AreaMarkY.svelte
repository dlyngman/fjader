<script lang="ts">
	import { inheritSelectBins, takesPartInBins } from '$lib/config/same-chart';
	import { distributionFit } from './utils/distribution-fit';
	import { pathDimChannels, pathDimTooltipColumns } from './utils/path-dim';
	import { READS_RUNS_AND_GRIDS } from './lifecycle/row-layout';
	import { outlineColor } from './utils/area-outline';
	import { getContext, onDestroy, untrack } from 'svelte';
	import { MarkLifecycleV2 } from './lifecycle/MarkLifecycleV2.svelte';
	import { createMarkPresence, LifecycleMount } from './lifecycle/mount-lifecycle.svelte';
	import {
		areasDriver,
		AREA_BINDINGS,
		type AreasDriver,
		type AreasInputs
	} from '../rendering/AreasDriver.svelte';
	import { linesDriver, type LinesDriver, type LinesInputs } from '../rendering/LinesDriver.svelte';
	import { getGPUContext } from '$lib/gpu';
	import { parseColorToRGBA } from '$lib/scales/color-utils';
	import { zeroBaselineFor } from './utils/zero-baseline';
	import { SCALE_PRIORITIES } from '$lib/scales/ScalePriorities';
	import {
		buildSelectFromChannels,
		buildConstantsFromChannels,
		resolveChannelData,
		computeInstanceCount,
		buildTooltipConfig,
		MarkColor,
		MarkSeries,
		inferMarkScaleType,
		generateMarkId,
		resolveTip
	} from './utils';
	import { buildReactiveConfig } from './utils/reactive-config';
	import { withImplicitStack } from '$lib/transforms';
	import type {
		FieldRef,
		BaseMarkProps,
		ContinuousScaleTypeProps,
		ConnectedTopologyProps,
		ChartContext,
		WebGPUCanvasContext
	} from '$lib/types';
	import type { ScaleRegistry } from '$lib/scales/ScaleRegistry.svelte';
	import type { QueryEngine } from '$lib/query-engine/QueryEngine';
	import type { FilterGroupRegistry } from '$lib/query-engine/FilterGroupRegistry.svelte';

	interface Props extends BaseMarkProps, ContinuousScaleTypeProps, ConnectedTopologyProps {
		x: FieldRef;
		y: FieldRef;
		y1?: number | FieldRef;
		y2?: FieldRef;
		fill?: FieldRef | null;
		fillOpacity?: number;
		stroke?: string | null;
		dotRadius?: number;
		autoDots?: boolean;
		strokeWidth?: number;
	}

	let {
		table,
		selection = undefined,
		selectionResponse = undefined,
		nulls = undefined,
		holdsEntrance = undefined,
		x,
		y,
		y1: y1Prop,
		y2: y2Prop,
		fill = null,
		by = null,
		order = undefined,
		scheme,
		curve = 'linear',
		fillOpacity = undefined,
		stroke = null,
		dotRadius = 0,
		autoDots = false,
		strokeWidth = 0,
		limit,
		preferredXScaleType = null,
		preferredYScaleType = null,
		transforms = [],
		sort = null,
		domain = null,
		tooltip = true,
		tooltipProximity,
		tip = undefined,
		fitDomain = undefined,
		hidden = false,
		_markId = undefined
	}: Props = $props();

	const markId = _markId ?? generateMarkId('areay');
	const queryEngine = getContext<QueryEngine>('query-engine');
	const chartContext = getContext<ChartContext>('chart');
	const scaleRegistry = getContext<ScaleRegistry>('scale-registry');
	const filterGroups = getContext<FilterGroupRegistry>('filter-groups');
	const gpuCoordinator = getGPUContext();

	// --- ChartConfig registration ---
	const entry = chartContext.config.registerMark(markId, 'areay', {
		table: () => table,
		x: () => x,
		y: () => y,
		y1: () => y1Prop,
		y2: () => y2Prop,
		fill: () => fill,
		by: () => by,
		order: () => order,
		scheme: () => scheme,
		curve: () => curve,
		fillOpacity: () => fillOpacity,
		stroke: () => stroke,
		dotRadius: () => dotRadius,
		autoDots: () => autoDots,
		strokeWidth: () => strokeWidth,
		transforms: () => transforms,
		selection: () => selection,
		selectionResponse: () => selectionResponse,
		nulls: () => nulls,
		holdsEntrance: () => holdsEntrance,
		limit: () => limit,
		preferredXScaleType: () => preferredXScaleType,
		preferredYScaleType: () => preferredYScaleType,
		sort: () => sort,
		domain: () => domain,
		tooltip: () => tooltip,
		tooltipProximity: () => tooltipProximity,
		tip: () => tip,
		fitDomain: () => fitDomain,
		hidden: () => hidden
	});

	// Observable Plot pattern: y shorthand → auto-stack, explicit y1/y2 → opt-out
	const hasExplicitBounds = $derived(entry.y1 !== undefined || entry.y2 !== undefined);
	const hasSeriesGrouping = $derived(entry.fill != null || entry.by != null);
	let y1 = $derived(entry.y1 ?? 0);
	let y2 = $derived(entry.y2 ?? entry.y);
	// Skip implicit stack for single-series areas: no-op that breaks zero-copy
	let effectiveTransforms = $derived(
		withImplicitStack(entry.transforms ?? [], hasExplicitBounds || !hasSeriesGrouping, 'y')
	);

	// Map user-facing 'monotone' to the correct axis-specific variant
	const effectiveCurve = $derived.by(() => {
		const c = entry.curve ?? 'linear';
		return c === 'monotone' ? 'monotone-x' : c === 'bump' ? 'bump-x' : c;
	});

	// 0. Scale Type Inference — reads from entry
	const effectiveXScaleType = $derived.by(() =>
		inferMarkScaleType(entry.x, entry.table, entry.preferredXScaleType)
	);
	// y2 is the value column for scale inference (y1 is baseline)
	const effectiveYScaleType = $derived.by(() =>
		inferMarkScaleType(y2 ?? entry.y, entry.table, entry.preferredYScaleType)
	);

	const presence = createMarkPresence({
		markId,
		chartContext,
		intent: () => !entry.hidden
	});

	// Series grouping: `by` overrides fill for grouping
	const seriesChannelKey = entry.by != null ? 'by' : 'fill';
	const markSeries = new MarkSeries(
		() => entry.by ?? entry.fill,
		seriesChannelKey,
		() => setup,
		scaleRegistry,
		chartContext,
		() => markColor.scaleState,
		() => !presence.mounted
	);

	// Color: fill determines area color — reads from entry
	const markColor = new MarkColor(
		() => entry.fill,
		() => entry.scheme,
		'fill',
		() => entry.table,
		() => setup,
		scaleRegistry,
		chartContext,
		() => !presence.mounted,
		() => presence.interactive
	);

	// --- SETUP LIFECYCLE ---
	const lifecycle = new LifecycleMount({
		markId,
		chartContext,
		gpuCoordinator,
		track: () => {
			void config;
			void scaleGeneration;
			// Its filter group: read once, when the lifecycle is built.
			void entry.selection;
		},
		hidden: () => !presence.mounted,
		create: () =>
			// Don't create MarkLifecycle until scale type inference has resolved
			entry.table && effectiveXScaleType && effectiveYScaleType && queryEngine
				? new MarkLifecycleV2(
						config,
						reactiveConfig,
						queryEngine,
						chartContext,
						markId,
						filterGroups.get(entry.selection as string | undefined)
					)
				: null
	});
	const setup = $derived(lifecycle.current);

	/** The outline's colour, and the fill's activity it dims by (see area-outline.ts). */
	const outline = $derived(outlineColor(entry.stroke, markColor));

	let hasStackTransform = $derived(effectiveTransforms.some((t) => t.type === 'stack'));
	let showBothBoundaries = $derived(typeof entry.y1 === 'string' && !hasStackTransform);

	// Config with _orderConfig for automatic ORDER BY (series, dimension) — reads from entry
	// Three steps, so a change elsewhere in the chart stops at the grid's string
	// (inheritSelectBins): the select, its inherited grid, the select with it.
	const rawSelect = $derived(
		buildSelectFromChannels({
			// A bin() draws at its bins' centres and brings their edges (path-dim.ts).
			...pathDimChannels('x', entry.x),
			y: y2, // Alias for tooltip nearest-point query (expects 'y' column)
			y1,
			y2,
			...(markColor.selectField && { fill: markColor.selectField }),
			...(entry.by != null && markSeries.selectField && { by: markSeries.selectField }),
			...(entry.order != null && { __order: entry.order })
		})
	);
	const binGrid = $derived(
		chartContext.config.binInheritanceFor(entry.table, rawSelect, takesPartInBins(entry.transforms))
	);
	const channelSelect = $derived(inheritSelectBins(rawSelect, binGrid));
	const resolvedTip = $derived(resolveTip(entry.tip, channelSelect));

	// The mark's fit (fitDomain), resolved: y where the prop names no axis.
	const resolvedFit = $derived(
		distributionFit(entry.fitDomain, channelSelect, effectiveTransforms, 'y')
	);
	const resolvedFitAxis = $derived(resolvedFit?.axis ?? null);

	const config = $derived({
		markType: 'areay',
		supportedScaleTypes: {
			x: ['linear', 'time', 'log', 'symlog'],
			y: ['linear', 'time', 'log', 'symlog']
		},
		scaleRequirements: {
			x: effectiveXScaleType
				? {
						type: effectiveXScaleType,
						priority: SCALE_PRIORITIES.PREFER,
						config: resolvedFitAxis === 'x' ? { __fitDomain: true } : {}
					}
				: null,
			y: effectiveYScaleType
				? {
						type: effectiveYScaleType,
						priority: SCALE_PRIORITIES.PREFER,
						config: resolvedFitAxis === 'y' ? { __fitDomain: true } : {}
					}
				: null
		},
		inferredScaleColumns: {
			x: entry.x,
			y: y2 // Y scale uses the value column (y2, not y1 which is baseline)
		},
		table: entry.table,
		transforms: effectiveTransforms,
		select: { ...channelSelect, ...resolvedTip.extraSelect },
		// A time x of the table's rows is drawn from a column derived on the
		// GPU, exact at any zoom. A SQL stack passes the exact values through (it
		// is a window over the row query); a binned or aggregated area's query
		// selects none, and it draws its arrays as before.
		exactTime: true,
		// The fill and its outline read a padded grid as well as runs (PathShaderLib).
		_rowLayouts: READS_RUNS_AND_GRIDS,
		// Ensures SQL ORDER BY series, dimension for consistent stacking and path rendering
		_orderConfig: {
			seriesChannel: markSeries.selectField ? seriesChannelKey : null,
			dimensionChannel: entry.order != null ? '__order' : 'x'
		},
		// Its series scale (MarkSeries) reads the series ids: setup waits for it.
		seriesScale: true,
		// Area charts with aggregates should include zero in the domain
		zeroBaseline: zeroBaselineFor('y', y2),
		// A constant start the author gave (not the default 0): the value axis
		// reaches it (MarkLifecycleV2's constant ends).
		constants: buildConstantsFromChannels({ y1: entry.y1 })
	});

	const reactiveConfig = buildReactiveConfig(entry, {
		resolveFitDomain: () => resolvedFit
	});

	// Rebuild only when a scale is replaced, not on its first resolution.
	let scaleGeneration = $derived(chartContext.scaleGeneration);

	let instanceCount = $derived(computeInstanceCount(setup?.data, entry.x, y2));

	// --- DATA RESOLUTION ---

	// A time bin's exact edges less the origin (MarkLifecycleV2.edgeData);
	// else the result's rows as an array.
	const xArray = () =>
		resolveChannelData({
			value: entry.x,
			channel: 'x',
			dataAccessor: setup?.data,
			instanceCount
		});
	let xData = $derived.by(() => (setup ? setup.edgeData('x', xArray) : xArray()));

	// Y top (y2): Stack output 'y1' -> y2 prop -> default column
	let yTopData = $derived.by(() =>
		resolveChannelData({
			value: y2,
			channel: 'y2',
			dataAccessor: setup?.data,
			instanceCount,
			tryColumns: hasStackTransform ? ['y1'] : undefined
		})
	);

	// Y bottom (y1): Stack output 'y0' -> y1 prop -> 0
	let yBottomData = $derived.by(() =>
		resolveChannelData({
			value: y1,
			channel: 'y1',
			dataAccessor: setup?.data,
			instanceCount,
			tryColumns: hasStackTransform ? ['y0'] : undefined,
			fallback: 0
		})
	);

	// Series data comes from MarkSeries (uses scale infrastructure)
	let seriesData = $derived(markSeries.data);

	// Stroke outline color: parse CSS color string, or inherit from fill color
	const strokeConstantColor = $derived.by(() => {
		if (entry.stroke) return parseColorToRGBA(entry.stroke as string);
		return markColor.constantColor;
	});

	// Auto-dots: negative dotRadius signals density-based fade to the vertex shader
	const effectiveDotRadius = $derived.by(() => {
		const dr = entry.dotRadius ?? 0;
		if (!entry.autoDots) return dr;
		const baseR = dr > 0 ? dr : 2.5;
		return -baseR;
	});

	// Full data domain span for density calculation (x-axis for vertical areas)
	const fullDomainSpan = $derived.by(() => {
		const xScale = chartContext.xScaleState;
		if (!xScale || !('effectiveExtent' in xScale)) return 0;
		const [min, max] = xScale.effectiveExtent;
		return max - min;
	});

	// Tooltip registration — guard conditions are tracked; registration body
	// runs in untrack() to avoid reactive deps on scaleTypes/colorScaleState
	// that cause spurious unregister/re-register cycles.
	$effect(() => {
		const tm = chartContext.tooltipManager;
		if (!tm || !entry.tooltip || !setup?.tooltipEnabled || !presence.interactive) return;
		untrack(() => {
			tm.registerMark(
				markId,
				buildTooltipConfig({
					tempTable: setup!.tooltipTableName,
					markType: 'areay',
					chartContext,
					channelFields: setup!.channelFieldMap,
					offScaleAxes: setup!.offScaleAxes,
					colorColumn: 'fill',
					...(entry.by != null && { seriesColumn: 'by', markSeries }),
					// Stacked areas: containment-based proximity (y0 ≤ cursor ≤ y1)
					// A bin() on x shows as its range, not as one of its three values.
					columns: {
						...(hasStackTransform && { y: 'y1', yLow: 'y0', yHigh: 'y1' }),
						...pathDimTooltipColumns('x', entry.x)
					},
					markColor,
					proximityAxis: entry.tooltipProximity,
					constantRadius: entry.dotRadius ? Number(entry.dotRadius) : undefined,
					displayFields: resolvedTip.displayFields,
					displayLabels: resolvedTip.displayLabels
				})
			);
		});
		return () => tm.unregisterMark(markId);
	});

	// --- The outlines: lines drivers, made once the mark has what it draws ---

	const webGPUContext = getContext<WebGPUCanvasContext>('webgpu-canvas');

	/**
	 * Whether there is something to draw, and whether it has an outline, as
	 * booleans of their own: the effects below depend on THOSE and not on the
	 * arrays or the stroke width. A new result is a new array, and must reach
	 * a driver's effects without remaking the driver.
	 */
	const canDraw = $derived(
		Boolean(
			presence.mounted &&
				(setup?.gpuReady || !table) &&
				markColor.ready &&
				markSeries.ready &&
				xData &&
				yTopData &&
				yBottomData
		)
	);
	const hasOutline = $derived((entry.strokeWidth ?? 0) > 0);

	// --- The fill: an areas driver, made before the outlines, as it mounted before them ---

	/** What the fill draws from: getters, so its effects track the mark's state. */
	const fillInputs: AreasInputs = {
		get markId() {
			return markId;
		},
		get origins() {
			return setup?.gpuOrigins;
		},
		get dimData() {
			return xData!;
		},
		get topData() {
			return yTopData!;
		},
		get bottomData() {
			return yBottomData!;
		},
		get seriesData() {
			return seriesData;
		},
		get curve() {
			return effectiveCurve;
		},
		get colorValueData() {
			return markColor.data;
		},
		get colorMode() {
			return markColor.colorMode;
		},
		get colorScaleIndex() {
			return markColor.colorScaleIndex;
		},
		get groupIndex() {
			return setup?.groupIndex ?? 0;
		},
		get activitySeriesMode() {
			return markSeries.activityMode;
		},
		get activitySeriesScaleIndex() {
			return markSeries.activityScaleIndex;
		},
		get constantColor() {
			return markColor.constantColor;
		},
		// A stack's bands do not overlap, so they draw opaque by default: their
		// shades as the legend shows them. Areas drawn over one another (no
		// stack) default to half, so each stays readable through the others.
		get fillOpacity() {
			return entry.fillOpacity ?? (hasStackTransform ? 1 : 0.5);
		},
		get dotRadius() {
			return effectiveDotRadius;
		},
		get fullDomainSpan() {
			return fullDomainSpan;
		},
		get showBottomDots() {
			return showBothBoundaries;
		},
		get orientation() {
			return 'vertical' as const;
		},
		get facetData() {
			return setup?.facetData;
		},
		get dataVersion() {
			return setup?.dataVersion || 0;
		},
		get grow() {
			return !hasExplicitBounds;
		},
		get rebinSource() {
			return setup?.rebinSource ?? null;
		},
		// In rowsVersion's units: a param's change can land too (a Shift+scroll scrub).
		get landsFor() {
			return setup?.rowsLandFor ?? 0;
		},
		get rowsVersion() {
			return setup?.rowsVersion || 0;
		},
		get bottomMoves() {
			return hasStackTransform || typeof y1 !== 'number';
		},
		get stacked() {
			return hasStackTransform;
		},
		get seriesCount() {
			return markSeries.selectField ? (markSeries.scaleState?.domain?.length ?? 0) : 0;
		}
	};

	let fillDriver = $state.raw<AreasDriver | null>(null);
	$effect(() => {
		if (!canDraw) return;
		void effectiveCurve;
		const driver = untrack(() =>
			areasDriver({ chartContext, webGPUContext, gpuCoordinator }, fillInputs)
		);
		fillDriver = driver;
		return () => {
			driver.destroy();
			if (fillDriver === driver) fillDriver = null;
		};
	});

	/** What an outline draws from: getters, so its effects track the mark's state. */
	const topOutlineInputs: LinesInputs = {
		get partOf() {
			return markId;
		},
		// The fill's own buffers: its top edge as it stands on the GPU, or
		// as its store has it while a transition's samples are drawn.
		source: {
			get renderer() {
				return fillDriver?.renderer ?? null;
			},
			get columns() {
				return fillDriver?.columns ?? null;
			},
			names: { x: 'dim', y: 'value' },
			x: AREA_BINDINGS.DIM,
			y: AREA_BINDINGS.TOP,
			series: AREA_BINDINGS.SERIES,
			color: AREA_BINDINGS.COLOR,
			facet: AREA_BINDINGS.FACET
		},
		get xData() {
			return xData!;
		},
		get yData() {
			return yTopData!;
		},
		get seriesData() {
			return seriesData;
		},
		get curve() {
			return effectiveCurve;
		},
		get colorValueData() {
			return outline.colorValueData;
		},
		get colorMode() {
			return outline.colorMode;
		},
		get colorScaleIndex() {
			return outline.colorScaleIndex;
		},
		get activityColorMode() {
			return outline.activityColorMode;
		},
		get activityColorScaleIndex() {
			return outline.activityColorScaleIndex;
		},
		get groupIndex() {
			return setup?.groupIndex ?? 0;
		},
		get activitySeriesMode() {
			return markSeries.activityMode;
		},
		get activitySeriesScaleIndex() {
			return markSeries.activityScaleIndex;
		},
		get constantColor() {
			return strokeConstantColor;
		},
		get strokeWidth() {
			return entry.strokeWidth ?? 0;
		},
		get zIndex() {
			return 1;
		},
		get facetData() {
			return setup?.facetData;
		},
		get dataVersion() {
			return setup?.dataVersion || 0;
		},
		get grow() {
			return hasExplicitBounds ? null : ('y' as const);
		},
		get rebinSource() {
			return setup?.rebinSource ?? null;
		},
		// In rowsVersion's units: a param's change can land too (a Shift+scroll scrub).
		get landsFor() {
			return setup?.rowsLandFor ?? 0;
		},
		get rowsVersion() {
			return setup?.rowsVersion || 0;
		}
	};
	const bottomOutlineInputs: LinesInputs = {
		get partOf() {
			return markId;
		},
		// The fill's own buffers: its bottom edge as it stands on the GPU, or
		// as its store has it while a transition's samples are drawn.
		source: {
			get renderer() {
				return fillDriver?.renderer ?? null;
			},
			get columns() {
				return fillDriver?.columns ?? null;
			},
			names: { x: 'dim', y: 'bottom' },
			x: AREA_BINDINGS.DIM,
			y: AREA_BINDINGS.BOTTOM,
			series: AREA_BINDINGS.SERIES,
			color: AREA_BINDINGS.COLOR,
			facet: AREA_BINDINGS.FACET
		},
		get xData() {
			return xData!;
		},
		get yData() {
			return yBottomData!;
		},
		get seriesData() {
			return seriesData;
		},
		get curve() {
			return effectiveCurve;
		},
		get colorValueData() {
			return outline.colorValueData;
		},
		get colorMode() {
			return outline.colorMode;
		},
		get colorScaleIndex() {
			return outline.colorScaleIndex;
		},
		get activityColorMode() {
			return outline.activityColorMode;
		},
		get activityColorScaleIndex() {
			return outline.activityColorScaleIndex;
		},
		get groupIndex() {
			return setup?.groupIndex ?? 0;
		},
		get activitySeriesMode() {
			return markSeries.activityMode;
		},
		get activitySeriesScaleIndex() {
			return markSeries.activityScaleIndex;
		},
		get constantColor() {
			return strokeConstantColor;
		},
		get strokeWidth() {
			return entry.strokeWidth ?? 0;
		},
		get zIndex() {
			return 1;
		},
		get facetData() {
			return setup?.facetData;
		},
		get dataVersion() {
			return setup?.dataVersion || 0;
		},
		get grow() {
			return hasExplicitBounds ? null : ('y' as const);
		},
		get rebinSource() {
			return setup?.rebinSource ?? null;
		},
		// In rowsVersion's units: a param's change can land too (a Shift+scroll scrub).
		get landsFor() {
			return setup?.rowsLandFor ?? 0;
		},
		get rowsVersion() {
			return setup?.rowsVersion || 0;
		}
	};

	let topOutline = $state.raw<LinesDriver | null>(null);
	let bottomOutline = $state.raw<LinesDriver | null>(null);
	// The curve is compiled into the shader: another curve is another driver.
	// An effect per outline, each on its own conditions, so that an outline
	// coming or going leaves the other, and the fill, as they are. A driver is
	// made untracked; its own effects (children of these) track what they read.
	$effect(() => {
		if (!canDraw || !hasOutline) return;
		void effectiveCurve;
		const driver = untrack(() =>
			linesDriver({ chartContext, webGPUContext, gpuCoordinator }, topOutlineInputs)
		);
		topOutline = driver;
		return () => {
			driver.destroy();
			if (topOutline === driver) topOutline = null;
		};
	});
	$effect(() => {
		if (!canDraw || !hasOutline || !showBothBoundaries) return;
		void effectiveCurve;
		const driver = untrack(() =>
			linesDriver({ chartContext, webGPUContext, gpuCoordinator }, bottomOutlineInputs)
		);
		bottomOutline = driver;
		return () => {
			driver.destroy();
			if (bottomOutline === driver) bottomOutline = null;
		};
	});
	// Below the effects that make the drivers: the fill's destroy retains its
	// renderer by mark id, and this releases it, so this runs after that.
	onDestroy(() => {
		lifecycle.destroy();
		// The chart takes back what the mark contributed (extents, requirements).
		chartContext.unregisterMark(markId);
		gpuCoordinator?.releaseRetained(markId);
	});
</script>
