<script lang="ts">
	import { inheritSelectBins, takesPartInBins } from '$lib/config/same-chart';
	import { reportPropProblem } from './utils/prop-problem';
	import { fitScaleConfig, type FitDomainProp } from './utils/fit-domain';
	import { distributionFit } from './utils/distribution-fit';
	import { getContext, onDestroy, untrack } from 'svelte';
	import { MarkLifecycleV2 } from './lifecycle/MarkLifecycleV2.svelte';
	import { createMarkPresence, LifecycleMount } from './lifecycle/mount-lifecycle.svelte';
	import type { MarkParamSurface } from '$lib/lod/param-types';
	import { rectsDriver, type RectsDriver, type RectsInputs } from '../rendering/RectsDriver.svelte';
	import { zeroBaselineFor } from './utils/zero-baseline';
	import { SCALE_PRIORITIES } from '$lib/scales/ScalePriorities';
	import { getGPUContext } from '$lib/gpu';
	import { isBinExpression } from '$lib/sql/bin';
	import { rectExtent } from './utils/extent-axes';
	import { isCategoricalScale } from '$lib/scales/scale-categories';
	import {
		buildSelectFromChannels,
		buildConstantsFromChannels,
		resolveChannelData,
		computeInstanceCount,
		buildTooltipConfig,
		MarkColor,
		inferMarkScaleType,
		generateMarkId,
		resolveTip
	} from './utils';
	import { buildReactiveConfig } from './utils/reactive-config';
	import { withBinStat, withImplicitStack, type BinStat } from '$lib/transforms';
	import { binStatProblem } from './lifecycle/distribution-axis';
	import type {
		ChannelRef,
		FieldRef,
		ScaleType,
		BaseMarkProps,
		RectOffsetProps,
		ChartContext,
		WebGPUCanvasContext
	} from '$lib/types';
	import type { ScaleRegistry } from '$lib/scales/ScaleRegistry.svelte';
	import type { QueryEngine } from '$lib/query-engine/QueryEngine';
	import type { FilterGroupRegistry } from '$lib/query-engine/FilterGroupRegistry.svelte';

	interface Props extends BaseMarkProps, RectOffsetProps {
		x?: ChannelRef | null;
		x1?: ChannelRef | null;
		x2?: ChannelRef | null;
		y?: FieldRef;
		y1?: number | FieldRef;
		y2?: FieldRef;
		fill?: FieldRef | null;
		opacity?: number;
		preferredXScaleType?: ScaleType | null;
		fitDomain?: FitDomainProp;
		/**
		 * What the bins show: `count` (the value as aggregated, the default),
		 * `rate` (per unit of the binned axis) or `density` (area 1). Needs a
		 * `count()` or `sum()` over bins.
		 */
		stat?: BinStat;
		/** A density's total: the facet's (true, the default) or each series' own. */
		common?: boolean;
		onMarkLOD?: (surface: MarkParamSurface | null) => void;
	}

	let {
		table,
		selection = undefined,
		selectionResponse = undefined,
		nulls = undefined,
		holdsEntrance = undefined,
		x = null,
		x1: x1Prop = null,
		x2: x2Prop = null,
		y,
		y1: y1Prop,
		y2: y2Prop,
		fill = null,
		scheme,
		opacity = 1,
		limit,
		preferredXScaleType = null,
		transforms = [],
		fitDomain = undefined,
		stat = undefined,
		common = undefined,
		inset = 0.5,
		dx = 0,
		dy = 0,
		sort = null,
		domain = null,
		tooltip = true,
		tip = undefined,
		onMarkLOD = undefined,
		hidden = false,
		_markId = undefined
	}: Props = $props();

	const markId = _markId ?? generateMarkId('recty');
	const queryEngine = getContext<QueryEngine>('query-engine');
	const chartContext = getContext<ChartContext>('chart');
	const scaleRegistry = getContext<ScaleRegistry>('scale-registry');
	const filterGroups = getContext<FilterGroupRegistry>('filter-groups');
	const gpuCoordinator = getGPUContext();

	// --- ChartConfig registration ---
	const entry = chartContext.config.registerMark(markId, 'recty', {
		table: () => table,
		x: () => x,
		x1: () => x1Prop,
		x2: () => x2Prop,
		y: () => y,
		y1: () => y1Prop,
		y2: () => y2Prop,
		fill: () => fill,
		scheme: () => scheme,
		opacity: () => opacity,
		transforms: () => transforms,
		selection: () => selection,
		selectionResponse: () => selectionResponse,
		nulls: () => nulls,
		holdsEntrance: () => holdsEntrance,
		limit: () => limit,
		preferredXScaleType: () => preferredXScaleType,
		fitDomain: () => fitDomain,
		stat: () => stat,
		common: () => common,
		inset: () => inset,
		dx: () => dx,
		dy: () => dy,
		sort: () => sort,
		domain: () => domain,
		tooltip: () => tooltip,
		tip: () => tip,
		hidden: () => hidden
	});

	// Observable Plot pattern: y shorthand → auto-stack, explicit y1/y2 → opt-out
	const hasExplicitBounds = $derived(entry.y1 !== undefined || entry.y2 !== undefined);
	let y1 = $derived(entry.y1 ?? 0);
	let y2 = $derived(entry.y2 ?? entry.y);

	// --- INTERNAL BIN EXPANSION --- reads from entry
	const extentX = $derived(rectExtent('RectYMark', 'x', entry.x, { lo: entry.x1, hi: entry.x2 }));
	const x1Expanded = $derived(extentX.lo);
	const x2Expanded = $derived(extentX.hi);

	// --- SCALE TYPE INFERENCE --- reads from entry
	const effectiveXScaleType = $derived.by(() =>
		inferMarkScaleType(x1Expanded, entry.table, entry.preferredXScaleType)
	);

	const presence = createMarkPresence({
		markId,
		chartContext,
		intent: () => !entry.hidden
	});

	// 1. Color Logic — reads from entry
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
			void extentX.error;
			void statProblem;
		},
		hidden: () => !presence.mounted,
		create: () => {
			// A plain x has no extent: said once per config, nothing drawn.
			// A stat over no total (an average) is refused the same way.
			const problem = extentX.error ?? statProblem;
			reportPropProblem(chartContext, markId, problem);
			if (problem) return null;
			// Gate on effectiveXScaleType (blocks while schema loads)
			return entry.table && effectiveXScaleType && queryEngine
				? new MarkLifecycleV2(
						config,
						reactiveConfig,
						queryEngine,
						chartContext,
						markId,
						filterGroups.get(entry.selection as string | undefined),
						{ onMarkLOD }
					)
				: null;
		}
	});
	const setup = $derived(lifecycle.current);

	// 2. Config — reads from entry
	// Three steps, so a change elsewhere in the chart stops at the grid's string
	// (inheritSelectBins): the select, its inherited grid, the select with it.
	const rawSelect = $derived(
		buildSelectFromChannels({
			x1: x1Expanded,
			x2: x2Expanded,
			y1,
			y2,
			...(markColor.selectField && { fill: markColor.selectField })
		})
	);
	const binGrid = $derived(
		chartContext.config.binInheritanceFor(entry.table, rawSelect, takesPartInBins(entry.transforms))
	);
	const channelSelect = $derived(inheritSelectBins(rawSelect, binGrid));
	// A `stat` over the bins (binStat), placed by withBinStat: refused with a
	// message where the value is no total over bins.
	// A stat of its own, else one adopted from a sibling kde() of density or
	// rate over the same field and value (same-chart.ts): a string, so a change
	// elsewhere in the chart stops there. Its `common` is a getter its binStat
	// reads when the query is assembled: the kde()'s palette toggle re-queries
	// the histogram without rebuilding it.
	const adoptedStat = $derived(
		chartContext.config.statAdoptionFor(entry.table, channelSelect, entry.stat)
	);
	const effectiveStat = $derived(entry.stat ?? ((adoptedStat || undefined) as BinStat | undefined));
	const statProblem = $derived(binStatProblem(effectiveStat, channelSelect));
	let effectiveTransforms = $derived(
		withBinStat(
			withImplicitStack(entry.transforms ?? [], hasExplicitBounds, 'y'),
			statProblem ? null : effectiveStat,
			entry.common ??
				(adoptedStat === 'density'
					? () => chartContext.config.adoptedCommonFor(entry.table, channelSelect)
					: undefined),
			'y'
		)
	);
	const resolvedTip = $derived(resolveTip(entry.tip, channelSelect));

	// See distributionFit: a total over bins that follow the view fits its axis by default.
	const resolvedFit = $derived(
		distributionFit(entry.fitDomain, channelSelect, effectiveTransforms, 'y')
	);

	const config = $derived({
		markType: 'recty',
		supportedScaleTypes: {
			x: ['linear', 'band', 'time', 'log', 'symlog'],
			y: ['linear', 'identity']
		},
		scaleRequirements: {
			x: effectiveXScaleType
				? {
						type: effectiveXScaleType,
						priority: SCALE_PRIORITIES.PREFER,
						config: fitScaleConfig(resolvedFit, 'x')
					}
				: null,
			y: {
				type: 'linear',
				priority: SCALE_PRIORITIES.PREFER,
				config: {
					...fitScaleConfig(resolvedFit, 'y')
				}
			}
		},
		inferredScaleColumns: {
			x: x1Expanded ?? undefined,
			y: y2 ?? undefined
		},
		table: entry.table,
		transforms: effectiveTransforms,
		// A time bin's edges are uploaded from their exact values less the
		// scale's GPU origin (edgesOr below), so the mark follows that origin
		// where its time axis is binned. Its other extents are arrays as ever.
		exactTime: 'bins',
		select: { ...channelSelect, ...resolvedTip.extraSelect },
		// Ensures SQL ORDER BY series, dimension for consistent stacking
		...(markColor.selectField && {
			_orderConfig: {
				seriesChannel: 'fill',
				dimensionChannel: 'x1'
			}
		}),
		// Bars of an aggregate start at zero. A total over bins that follow the view
		// is also held (distribution-axis.ts).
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

	let instanceCount = $derived(computeInstanceCount(setup?.data, y2));

	let hasStackTransform = $derived(effectiveTransforms.some((t) => t.type === 'stack'));

	// --- DATA RESOLUTION ---

	// A time bin's edge is uploaded as made from its exact value where the
	// result carries one (MarkLifecycleV2.edgeData); else the channel's rows.
	const edgesOr = <T,>(channel: string, array: () => T) =>
		setup ? setup.edgeData(channel, array) : array();

	// X Data: Extent channels with band/linear branching
	let xData = $derived.by(() => {
		const scaleType = setup?.actualXScaleType || chartContext.scaleTypes?.x;
		if (isCategoricalScale(scaleType)) {
			const arr = resolveChannelData({
				value: x1Expanded,
				channel: 'x1',
				dataAccessor: setup?.data,
				instanceCount,
				scaleState: chartContext.xScaleState,
				scaleType,
				markId
			});
			return arr ? { x0Data: arr, x1Data: arr } : null;
		}
		const lo = edgesOr('x1', () =>
			resolveChannelData({
				value: x1Expanded,
				channel: 'x1',
				dataAccessor: setup?.data,
				instanceCount
			})
		);
		const hi = edgesOr('x2', () =>
			resolveChannelData({
				value: x2Expanded,
				channel: 'x2',
				dataAccessor: setup?.data,
				instanceCount
			})
		);
		return lo && hi ? { x0Data: lo, x1Data: hi } : null;
	});

	let x0Data = $derived(xData?.x0Data);
	let x1Data = $derived(xData?.x1Data);

	// Y0: Stack Output -> y1 prop -> 0
	let y0Data = $derived(
		resolveChannelData({
			value: y1,
			channel: 'y1',
			dataAccessor: setup?.data,
			instanceCount,
			tryColumns: hasStackTransform ? ['y0'] : undefined,
			fallback: 0
		})
	);

	// Y1: Stack Output -> y2 prop
	let y1Data = $derived(
		resolveChannelData({
			value: y2,
			channel: 'y2',
			dataAccessor: setup?.data,
			instanceCount,
			tryColumns: hasStackTransform ? ['y1'] : undefined
		})
	);

	let opacityData = $derived(
		resolveChannelData({
			value: entry.opacity,
			channel: 'opacity',
			dataAccessor: setup?.data,
			instanceCount,
			fallback: 0.8
		})
	);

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
					markType: 'recty',
					chartContext,
					// Must mirror the render channels above (:260, :272): a stack transform
					// emits y0/y1, so hit-testing y1/y2 would target the unstacked extents
					// while the geometry is stacked.
					columns: {
						xLow: 'x1',
						xHigh: 'x2',
						yLow: hasStackTransform ? 'y0' : typeof y1 === 'number' ? y1 : 'y1',
						yHigh: hasStackTransform ? 'y1' : 'y2'
					},
					channelFields: setup!.channelFieldMap,
					offScaleAxes: setup!.offScaleAxes,
					colorColumn: 'fill',
					bandAxes: { x: true },
					markColor,
					displayFields: resolvedTip.displayFields,
					displayLabels: resolvedTip.displayLabels
				})
			);
		});
		return () => tm.unregisterMark(markId);
	});

	// --- The renderer: a rects driver, made once the mark has what it draws ---

	const webGPUContext = getContext<WebGPUCanvasContext>('webgpu-canvas');

	/** What the driver draws from: getters, so its effects track the mark's state. */
	const rectsInputs: RectsInputs = {
		markId,
		// A time-binned band's rows by their exact edges, and each axis's GPU
		// origin: the lifecycle's, for every mark alike.
		get bandIds() {
			return setup?.bandIds ?? null;
		},
		get origins() {
			return setup?.gpuOrigins;
		},
		get x0Data() {
			return x0Data;
		},
		get x1Data() {
			return x1Data;
		},
		get y0Data() {
			return y0Data;
		},
		get y1Data() {
			return y1Data;
		},
		get colorValueData() {
			return markColor.data;
		},
		get alphaData() {
			return opacityData;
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
		get constantColor() {
			return markColor.constantColor;
		},
		get facetData() {
			return setup?.facetData;
		},
		get dataVersion() {
			return setup?.dataVersion || 0;
		},
		get landsFor() {
			return setup?.landsFor ?? 0;
		},
		get rebinSource() {
			return setup?.rebinSource ?? null;
		},
		// Read once, by the driver when it is made: it picks the pipeline.
		get binnedAxis() {
			return isBinExpression(x1Expanded) ? ('x' as const) : null;
		},
		get bandAxis() {
			return setup?.alignedBand ?? null;
		},
		get grow() {
			return hasExplicitBounds ? null : ('y' as const);
		},
		get inset() {
			return entry.inset ?? 0.5;
		},
		get dx() {
			return entry.dx ?? 0;
		},
		get dy() {
			return entry.dy ?? 0;
		}
	};

	/**
	 * Whether there is something to draw. A boolean of its own, so the effect
	 * below depends on THAT and not on the arrays: a new result is a new array,
	 * and must reach the driver's effects without remaking the driver.
	 */
	const canDraw = $derived(
		!!(
			presence.mounted &&
			(setup?.gpuReady || !table) &&
			markColor.ready &&
			x0Data &&
			x1Data &&
			y0Data &&
			y1Data
		)
	);

	let rects = $state.raw<RectsDriver | null>(null);
	// Only `canDraw` is read here; the driver is made untracked, and its own
	// effects (this one's children) track what they read. Before onDestroy: the
	// driver retains its renderer by mark id, which onDestroy then releases.
	$effect(() => {
		if (!canDraw) return;
		const driver = untrack(() =>
			rectsDriver({ chartContext, webGPUContext, gpuCoordinator }, rectsInputs)
		);
		rects = driver;
		return () => {
			driver.destroy();
			if (rects === driver) rects = null;
		};
	});

	onDestroy(() => {
		lifecycle.destroy();
		// The chart takes back what the mark contributed (extents, requirements).
		chartContext.unregisterMark(markId);
		gpuCoordinator?.releaseRetained(markId);
	});
</script>
