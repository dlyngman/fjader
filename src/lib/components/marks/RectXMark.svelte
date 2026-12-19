<script lang="ts">
	import { inheritSelectBins, takesPartInBins } from '$lib/config/same-chart';
	import { reportPropProblem } from './utils/prop-problem';
	import { fitScaleConfig, type FitDomainProp } from './utils/fit-domain';
	import { distributionFit } from './utils/distribution-fit';
	import { getContext, onDestroy, untrack } from 'svelte';
	import { MarkLifecycleV2 } from './lifecycle/MarkLifecycleV2.svelte';
	import { createMarkPresence, LifecycleMount } from './lifecycle/mount-lifecycle.svelte';
	import { rectsDriver, type RectsDriver, type RectsInputs } from '../rendering/RectsDriver.svelte';
	import { getGPUContext } from '$lib/gpu';
	import { zeroBaselineFor } from './utils/zero-baseline';
	import { SCALE_PRIORITIES } from '$lib/scales/ScalePriorities';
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
		x?: FieldRef;
		x1?: number | FieldRef;
		x2?: FieldRef;
		y?: ChannelRef | null;
		y1?: ChannelRef | null;
		y2?: ChannelRef | null;
		fill?: FieldRef | null;
		opacity?: number;
		preferredYScaleType?: ScaleType | null;
		fitDomain?: FitDomainProp;
		/**
		 * What the bins show: `count` (the value as aggregated, the default),
		 * `rate` (per unit of the binned axis) or `density` (area 1). Needs a
		 * `count()` or `sum()` over bins.
		 */
		stat?: BinStat;
		/** A density's total: the facet's (true, the default) or each series' own. */
		common?: boolean;
	}

	let {
		table,
		selection = undefined,
		selectionResponse = undefined,
		nulls = undefined,
		holdsEntrance = undefined,
		x,
		x1: x1Prop,
		x2: x2Prop,
		y = null,
		y1: y1Prop = null,
		y2: y2Prop = null,
		fill = null,
		scheme,
		opacity = 1,
		limit,
		preferredYScaleType = null,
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
		hidden = false,
		_markId = undefined
	}: Props = $props();

	const markId = _markId ?? generateMarkId('rectx');
	const queryEngine = getContext<QueryEngine>('query-engine');
	const chartContext = getContext<ChartContext>('chart');
	const scaleRegistry = getContext<ScaleRegistry>('scale-registry');
	const filterGroups = getContext<FilterGroupRegistry>('filter-groups');
	const gpuCoordinator = getGPUContext();

	// --- ChartConfig registration ---
	const entry = chartContext.config.registerMark(markId, 'rectx', {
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
		preferredYScaleType: () => preferredYScaleType,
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

	// Observable Plot pattern: x shorthand → auto-stack, explicit x1/x2 → opt-out
	const hasExplicitBounds = $derived(entry.x1 !== undefined || entry.x2 !== undefined);
	let x1 = $derived(entry.x1 ?? 0);
	let x2 = $derived(entry.x2 ?? entry.x);

	// --- INTERNAL BIN EXPANSION --- reads from entry
	const extentY = $derived(rectExtent('RectXMark', 'y', entry.y, { lo: entry.y1, hi: entry.y2 }));
	const ey1 = $derived(extentY.lo);
	const ey2 = $derived(extentY.hi);

	// --- SCALE TYPE INFERENCE --- reads from entry
	const effectiveYScaleType = $derived.by(() =>
		inferMarkScaleType(ey1, entry.table, entry.preferredYScaleType)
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
			void extentY.error;
			void statProblem;
		},
		hidden: () => !presence.mounted,
		create: () => {
			// A plain y has no extent: said once per config, nothing drawn.
			// A stat over no total (an average) is refused the same way.
			const problem = extentY.error ?? statProblem;
			reportPropProblem(chartContext, markId, problem);
			if (problem) return null;
			// Gate on effectiveYScaleType (blocks while schema loads)
			return entry.table && effectiveYScaleType && queryEngine
				? new MarkLifecycleV2(
						config,
						reactiveConfig,
						queryEngine,
						chartContext,
						markId,
						filterGroups.get(entry.selection as string | undefined)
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
			x1,
			x2,
			y1: ey1,
			y2: ey2,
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
			withImplicitStack(entry.transforms ?? [], hasExplicitBounds, 'x'),
			statProblem ? null : effectiveStat,
			entry.common ??
				(adoptedStat === 'density'
					? () => chartContext.config.adoptedCommonFor(entry.table, channelSelect)
					: undefined),
			'x'
		)
	);
	const resolvedTip = $derived(resolveTip(entry.tip, channelSelect));

	// See distributionFit: a total over bins that follow the view fits its axis by default.
	const resolvedFit = $derived(
		distributionFit(entry.fitDomain, channelSelect, effectiveTransforms, 'y')
	);

	const config = $derived({
		markType: 'rectx',
		supportedScaleTypes: {
			x: ['linear', 'identity'],
			y: ['linear', 'band', 'time', 'log', 'symlog']
		},
		scaleRequirements: {
			x: {
				type: 'linear',
				priority: SCALE_PRIORITIES.PREFER,
				config: {
					...fitScaleConfig(resolvedFit, 'x')
				}
			},
			y: effectiveYScaleType
				? {
						type: effectiveYScaleType,
						priority: SCALE_PRIORITIES.PREFER,
						config: fitScaleConfig(resolvedFit, 'y')
					}
				: null
		},
		inferredScaleColumns: {
			x: x2,
			y: ey1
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
				dimensionChannel: 'y1'
			}
		}),
		// Bars of an aggregate start at zero. A total over bins that follow the view
		// is also held (distribution-axis.ts).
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

	let instanceCount = $derived(computeInstanceCount(setup?.data, x2));

	let hasStackTransform = $derived(effectiveTransforms.some((t) => t.type === 'stack'));

	// --- DATA RESOLUTION ---

	// A time bin's edge is uploaded as made from its exact value where the
	// result carries one (MarkLifecycleV2.edgeData); else the channel's rows.
	const edgesOr = <T,>(channel: string, array: () => T) =>
		setup ? setup.edgeData(channel, array) : array();

	// X0: Stack Output -> x1 prop -> 0
	let x0Data = $derived(
		resolveChannelData({
			value: x1,
			channel: 'x1',
			dataAccessor: setup?.data,
			instanceCount,
			tryColumns: hasStackTransform ? ['x0', 'x1'] : ['x1'],
			fallback: 0
		})
	);

	// X1: Stack Output -> x2 prop
	let x1Data = $derived(
		resolveChannelData({
			value: x2,
			channel: 'x2',
			dataAccessor: setup?.data,
			instanceCount,
			tryColumns: hasStackTransform ? ['x1', 'x2'] : ['x2']
		})
	);

	// Y Data: Extent channels with band/linear branching
	let yData = $derived.by(() => {
		const scaleType = setup?.actualYScaleType || chartContext.scaleTypes?.y;
		if (isCategoricalScale(scaleType)) {
			const arr = resolveChannelData({
				value: ey1,
				channel: 'y1',
				dataAccessor: setup?.data,
				instanceCount,
				scaleState: chartContext.yScaleState,
				scaleType,
				markId
			});
			return arr ? { y0Data: arr, y1Data: arr } : null;
		}
		const y0 = edgesOr('y1', () =>
			resolveChannelData({ value: ey1, channel: 'y1', dataAccessor: setup?.data, instanceCount })
		);
		const y1 = edgesOr('y2', () =>
			resolveChannelData({ value: ey2, channel: 'y2', dataAccessor: setup?.data, instanceCount })
		);
		return y0 && y1 ? { y0Data: y0, y1Data: y1 } : null;
	});

	let y0Data = $derived(yData?.y0Data);
	let y1Data = $derived(yData?.y1Data);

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
					markType: 'rectx',
					chartContext,
					// Must mirror the render channels above (:221, :233): a stack transform
					// emits x0/x1, so hit-testing x1/x2 would target the unstacked extents
					// while the geometry is stacked.
					columns: {
						xLow: hasStackTransform ? 'x0' : typeof x1 === 'number' ? x1 : 'x1',
						xHigh: hasStackTransform ? 'x1' : 'x2',
						yLow: 'y1',
						yHigh: 'y2'
					},
					channelFields: setup!.channelFieldMap,
					offScaleAxes: setup!.offScaleAxes,
					colorColumn: 'fill',
					bandAxes: { y: true },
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
			return isBinExpression(ey1) ? ('y' as const) : null;
		},
		get bandAxis() {
			return setup?.alignedBand ?? null;
		},
		get grow() {
			return hasExplicitBounds ? null : ('x' as const);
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
