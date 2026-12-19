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
		y: FieldRef;
		x: FieldRef;
		x1?: number | FieldRef;
		x2?: FieldRef;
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
		y,
		x,
		x1: x1Prop,
		x2: x2Prop,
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

	const markId = _markId ?? generateMarkId('areax');
	const queryEngine = getContext<QueryEngine>('query-engine');
	const chartContext = getContext<ChartContext>('chart');
	const scaleRegistry = getContext<ScaleRegistry>('scale-registry');
	const filterGroups = getContext<FilterGroupRegistry>('filter-groups');
	const gpuCoordinator = getGPUContext();

	// --- ChartConfig registration ---
	const entry = chartContext.config.registerMark(markId, 'areax', {
		table: () => table,
		y: () => y,
		x: () => x,
		x1: () => x1Prop,
		x2: () => x2Prop,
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

	// Observable Plot pattern: x shorthand → auto-stack, explicit x1/x2 → opt-out
	const hasExplicitBounds = $derived(entry.x1 !== undefined || entry.x2 !== undefined);
	const hasSeriesGrouping = $derived(entry.fill != null || entry.by != null);
	let x1 = $derived(entry.x1 ?? 0);
	let x2 = $derived(entry.x2 ?? entry.x);
	// Skip implicit stack for single-series areas: no-op that breaks zero-copy
	let effectiveTransforms = $derived(
		withImplicitStack(entry.transforms ?? [], hasExplicitBounds || !hasSeriesGrouping, 'x')
	);

	// Map user-facing 'monotone' to the correct axis-specific variant (y is dim for AreaX)
	const effectiveCurve = $derived.by(() => {
		const c = entry.curve ?? 'linear';
		return c === 'monotone' ? 'monotone-y' : c === 'bump' ? 'bump-y' : c;
	});

	// 0. Scale Type Inference — reads from entry
	// x2 is the value column for X scale inference (x1 is baseline)
	const effectiveXScaleType = $derived.by(() =>
		inferMarkScaleType(x2 ?? entry.x, entry.table, entry.preferredXScaleType)
	);
	const effectiveYScaleType = $derived.by(() =>
		inferMarkScaleType(entry.y, entry.table, entry.preferredYScaleType)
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
	let showBothBoundaries = $derived(typeof entry.x1 === 'string' && !hasStackTransform);

	// Config with _orderConfig for automatic ORDER BY (series, dimension) — reads from entry
	// Three steps, so a change elsewhere in the chart stops at the grid's string
	// (inheritSelectBins): the select, its inherited grid, the select with it.
	const rawSelect = $derived(
		buildSelectFromChannels({
			x: x2, // Alias for tooltip nearest-point query (expects 'x' column)
			// A bin() draws at its bins' centres and brings their edges (path-dim.ts).
			...pathDimChannels('y', entry.y),
			x1,
			x2,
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

	// The mark's fit (fitDomain), resolved: x, its value axis, where the prop
	// names no axis.
	const resolvedFit = $derived(
		distributionFit(entry.fitDomain, channelSelect, effectiveTransforms, 'x')
	);
	const resolvedFitAxis = $derived(resolvedFit?.axis ?? null);

	const config = $derived({
		markType: 'areax',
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
			x: x2, // X scale uses the value column
			y: entry.y
		},
		table: entry.table,
		transforms: effectiveTransforms,
		select: { ...channelSelect, ...resolvedTip.extraSelect },
		// A time y of the table's rows is drawn from a column derived on the
		// GPU, exact at any zoom. A SQL stack passes the exact values through (it
		// is a window over the row query); a binned or aggregated area's query
		// selects none, and it draws its arrays as before.
		exactTime: true,
		// The fill and its outline read a padded grid as well as runs (PathShaderLib).
		_rowLayouts: READS_RUNS_AND_GRIDS,
		// Connected topology - ordered by dimension (y)
		_orderConfig: {
			seriesChannel: markSeries.selectField ? seriesChannelKey : null,
			dimensionChannel: entry.order != null ? '__order' : 'y'
		},
		// Its series scale (MarkSeries) reads the series ids: setup waits for it.
		seriesScale: true,
		// Area charts with aggregates should include zero in the domain
		zeroBaseline: zeroBaselineFor('x', x2),
		// A constant start the author gave (not the default 0): the value axis
		// reaches it (MarkLifecycleV2's constant ends).
		constants: buildConstantsFromChannels({ x1: entry.x1 })
	});

	const reactiveConfig = buildReactiveConfig(entry, {
		resolveFitDomain: () => resolvedFit
	});

	// Rebuild only when a scale is replaced, not on its first resolution.
	let scaleGeneration = $derived(chartContext.scaleGeneration);

	let instanceCount = $derived(computeInstanceCount(setup?.data, entry.y, x2));

	// --- DATA RESOLUTION ---

	// Y data: the independent dimension
	// A time bin's exact edges less the origin (MarkLifecycleV2.edgeData);
	// else the result's rows as an array.
	const yArray = () =>
		resolveChannelData({
			value: entry.y,
			channel: 'y',
			dataAccessor: setup?.data,
			instanceCount
		});
	let yData = $derived.by(() => (setup ? setup.edgeData('y', yArray) : yArray()));

	// X right (x2): Stack output 'x1' -> x2 prop -> default column
	let xRightData = $derived.by(() =>
		resolveChannelData({
			value: x2,
			channel: 'x2',
			dataAccessor: setup?.data,
			instanceCount,
			tryColumns: hasStackTransform ? ['x1'] : undefined
		})
	);

	// X left (x1): Stack output 'x0' -> x1 prop -> 0
	let xLeftData = $derived.by(() =>
		resolveChannelData({
			value: x1,
			channel: 'x1',
			dataAccessor: setup?.data,
			instanceCount,
			tryColumns: hasStackTransform ? ['x0'] : undefined,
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

	// Full data domain span for density calculation (y-axis for horizontal areas)
	const fullDomainSpan = $derived.by(() => {
		const yScale = chartContext.yScaleState;
		if (!yScale || !('effectiveExtent' in yScale)) return 0;
		const [min, max] = yScale.effectiveExtent;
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
					markType: 'areax',
					chartContext,
					channelFields: setup!.channelFieldMap,
					offScaleAxes: setup!.offScaleAxes,
					colorColumn: 'fill',
					...(entry.by != null && { seriesColumn: 'by', markSeries }),
					// Stacked areas: containment-based proximity (x0 ≤ cursor ≤ x1)
					// A bin() on y shows as its range, not as one of its three values.
					columns: {
						...(hasStackTransform && { x: 'x1', xLow: 'x0', xHigh: 'x1' }),
						...pathDimTooltipColumns('y', entry.y)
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
				yData &&
				xRightData &&
				xLeftData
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
			return yData!;
		},
		get topData() {
			return xRightData!;
		},
		get bottomData() {
			return xLeftData!;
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
			return 'horizontal' as const;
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
			return hasStackTransform || typeof x1 !== 'number';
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
			names: { x: 'value', y: 'dim' },
			x: AREA_BINDINGS.TOP,
			y: AREA_BINDINGS.DIM,
			series: AREA_BINDINGS.SERIES,
			color: AREA_BINDINGS.COLOR,
			facet: AREA_BINDINGS.FACET
		},
		get xData() {
			return xRightData!;
		},
		get yData() {
			return yData!;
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
			return hasExplicitBounds ? null : ('x' as const);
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
		get dimAxis() {
			return 'y' as const;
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
			names: { x: 'bottom', y: 'dim' },
			x: AREA_BINDINGS.BOTTOM,
			y: AREA_BINDINGS.DIM,
			series: AREA_BINDINGS.SERIES,
			color: AREA_BINDINGS.COLOR,
			facet: AREA_BINDINGS.FACET
		},
		get xData() {
			return xLeftData!;
		},
		get yData() {
			return yData!;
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
			return hasExplicitBounds ? null : ('x' as const);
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
		get dimAxis() {
			return 'y' as const;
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
