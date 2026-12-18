<script lang="ts">
	import { inheritSelectBins, takesPartInBins } from '$lib/config/same-chart';
	import { reportPropProblem } from './utils/prop-problem';
	import { resolveFitDomain, fitScaleConfig } from './utils/fit-domain';
	import type { FitDomainProp } from './utils/fit-domain';
	import { getContext, onDestroy, untrack } from 'svelte';
	import { MarkLifecycleV2 } from './lifecycle/MarkLifecycleV2.svelte';
	import { createMarkPresence, LifecycleMount } from './lifecycle/mount-lifecycle.svelte';
	import { createOpacityParam } from '$lib/lod/recipe-params';
	import type { MarkParamSurface, ParamDescriptor } from '$lib/lod/param-types';
	import { rectsDriver, type RectsDriver, type RectsInputs } from '../rendering/RectsDriver.svelte';
	import { getGPUContext } from '$lib/gpu';
	import { SCALE_PRIORITIES } from '$lib/scales/ScalePriorities';
	import { rectExtent } from './utils/extent-axes';
	import { isCategoricalScale } from '$lib/scales/scale-categories';
	import {
		buildSelectFromChannels,
		resolveChannelData,
		computeInstanceCount,
		buildTooltipConfig,
		MarkColor,
		inferMarkScaleType,
		generateMarkId,
		resolveTip
	} from './utils';
	import { buildReactiveConfig } from './utils/reactive-config';
	import type {
		ChannelRef,
		FieldRef,
		ScaleType,
		BaseMarkProps,
		BandScaleProps,
		ContinuousScaleTypeProps,
		RectOffsetProps,
		ChartContext,
		WebGPUCanvasContext
	} from '$lib/types';
	import type { ScaleRegistry } from '$lib/scales/ScaleRegistry.svelte';
	import type { QueryEngine } from '$lib/query-engine/QueryEngine';
	import type { FilterGroupRegistry } from '$lib/query-engine/FilterGroupRegistry.svelte';

	interface Props extends BaseMarkProps, BandScaleProps, ContinuousScaleTypeProps, RectOffsetProps {
		x?: ChannelRef | null;
		x1?: ChannelRef | null;
		x2?: ChannelRef | null;
		y?: ChannelRef | null;
		y1?: ChannelRef | null;
		y2?: ChannelRef | null;
		fill?: FieldRef | null;
		opacity?: number;
		fitDomain?: FitDomainProp;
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
		y = null,
		y1: y1Prop = null,
		y2: y2Prop = null,
		fill = null,
		scheme,
		opacity = 1,
		limit,
		preferredXScaleType = null,
		preferredYScaleType = null,
		transforms = [],
		padding,
		paddingInner,
		paddingOuter,
		inset = 0.5,
		dx = 0,
		dy = 0,
		sort = null,
		domain = null,
		tooltip = true,
		tip = undefined,
		fitDomain = undefined,
		onMarkLOD = undefined,
		hidden = false,
		_markId = undefined
	}: Props = $props();

	const markId = _markId ?? generateMarkId('rect');
	const queryEngine = getContext<QueryEngine>('query-engine');
	const chartContext = getContext<ChartContext>('chart');
	const scaleRegistry = getContext<ScaleRegistry>('scale-registry');
	const filterGroups = getContext<FilterGroupRegistry>('filter-groups');
	const gpuCoordinator = getGPUContext();

	// --- ChartConfig registration ---
	const entry = chartContext.config.registerMark(markId, 'rect', {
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
		preferredYScaleType: () => preferredYScaleType,
		fitDomain: () => fitDomain,
		padding: () => padding,
		paddingInner: () => paddingInner,
		paddingOuter: () => paddingOuter,
		inset: () => inset,
		dx: () => dx,
		dy: () => dy,
		sort: () => sort,
		domain: () => domain,
		tooltip: () => tooltip,
		tip: () => tip,
		hidden: () => hidden
	});

	// --- EXTENTS --- reads from entry: bin() or explicit edges on each axis
	const extentX = $derived(rectExtent('RectMark', 'x', entry.x, { lo: entry.x1, hi: entry.x2 }));
	const ex1 = $derived(extentX.lo);
	const ex2 = $derived(extentX.hi);

	const extentY = $derived(rectExtent('RectMark', 'y', entry.y, { lo: entry.y1, hi: entry.y2 }));
	const ey1 = $derived(extentY.lo);
	const ey2 = $derived(extentY.hi);
	const extentError = $derived(extentX.error ?? extentY.error);

	// --- SCALE TYPE INFERENCE --- reads from entry
	const effectiveXScaleType = $derived.by(() =>
		inferMarkScaleType(ex1, entry.table, entry.preferredXScaleType)
	);
	const effectiveYScaleType = $derived.by(() =>
		inferMarkScaleType(ey1, entry.table, entry.preferredYScaleType)
	);

	const presence = createMarkPresence({
		markId,
		chartContext,
		intent: () => !entry.hidden,
		// Read when a crossfade's wait runs out, after `setup` is declared below.
		reading: () => setup?.reading ?? false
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

	// A constant opacity is a param (palette, and dimming under a layer of
	// dots), not a Shift+scroll one: a rect's scroll is its bins'.
	const opacityParams: readonly ParamDescriptor[] = [
		createOpacityParam({
			getBase: () => (typeof entry.opacity === 'number' ? entry.opacity : 1),
			getParam: (id, base) => chartContext.config.getParam(markId, id, base),
			setParam: (id, value, base) => chartContext.config.setParam(markId, id, value, base),
			scrub: false
		})
	];
	const NO_PARAMS: readonly ParamDescriptor[] = [];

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
			void extentError;
		},
		hidden: () => !presence.mounted,
		create: () => {
			// A plain channel on an extent axis: said once per config, nothing drawn.
			reportPropProblem(chartContext, markId, extentError);
			if (extentError) return null;
			// Gate on BOTH scale types being resolved
			return entry.table && effectiveXScaleType && effectiveYScaleType && queryEngine
				? new MarkLifecycleV2(
						config,
						reactiveConfig,
						queryEngine,
						chartContext,
						markId,
						filterGroups.get(entry.selection as string | undefined),
						{
							onMarkLOD,
							params: () => (typeof entry.opacity === 'number' ? opacityParams : NO_PARAMS)
						}
					)
				: null;
		}
	});
	const setup = $derived(lifecycle.current);

	// Band scale config (applies only when axis resolves to band) — reads from entry
	const bandScaleConfig = $derived.by(() => {
		const config: Record<string, unknown> = {};
		if (entry.padding != null) config.padding = entry.padding;
		if (entry.paddingInner != null) config.paddingInner = entry.paddingInner;
		if (entry.paddingOuter != null) config.paddingOuter = entry.paddingOuter;
		return config;
	});

	// 2. Config — reads from entry
	// Three steps, so a change elsewhere in the chart stops at the grid's string
	// (inheritSelectBins): the select, its inherited grid, the select with it.
	const rawSelect = $derived(
		buildSelectFromChannels({
			x1: ex1,
			x2: ex2,
			y1: ey1,
			y2: ey2,
			...(markColor.selectField && { fill: markColor.selectField })
		})
	);
	const binGrid = $derived(
		chartContext.config.binInheritanceFor(entry.table, rawSelect, takesPartInBins(entry.transforms))
	);
	const channelSelect = $derived(inheritSelectBins(rawSelect, binGrid));
	const resolvedTip = $derived(resolveTip(entry.tip, channelSelect));

	// The mark's fit (fitDomain), resolved: y where the prop names no axis.
	const resolvedFit = $derived(resolveFitDomain(entry.fitDomain, 'y'));

	const config = $derived({
		markType: 'rect',
		supportedScaleTypes: {
			x: ['linear', 'band', 'point', 'time', 'log', 'symlog'],
			y: ['linear', 'band', 'point', 'time', 'log', 'symlog']
		},
		scaleRequirements: {
			x: effectiveXScaleType
				? {
						type: effectiveXScaleType,
						priority: SCALE_PRIORITIES.PREFER,
						config:
							effectiveXScaleType === 'band' ? bandScaleConfig : fitScaleConfig(resolvedFit, 'x')
					}
				: null,
			y: effectiveYScaleType
				? {
						type: effectiveYScaleType,
						priority: SCALE_PRIORITIES.PREFER,
						config:
							effectiveYScaleType === 'band' ? bandScaleConfig : fitScaleConfig(resolvedFit, 'y')
					}
				: null
		},
		inferredScaleColumns: {
			x: ex1,
			y: ey1
		},
		table: entry.table,
		transforms: entry.transforms ?? [],
		// A time bin's edges are uploaded from their exact values less the
		// scale's GPU origin (edgesOr below), so the mark follows that origin
		// where its time axis is binned. Its other extents are arrays as ever.
		exactTime: 'bins',
		select: { ...channelSelect, ...resolvedTip.extraSelect }
	});

	const reactiveConfig = buildReactiveConfig(entry, {
		resolveFitDomain: () => resolvedFit
	});

	// Rebuild only when a scale is replaced, not on its first resolution.
	let scaleGeneration = $derived(chartContext.scaleGeneration);

	let instanceCount = $derived(computeInstanceCount(setup?.data));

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
				value: ex1,
				channel: 'x1',
				dataAccessor: setup?.data,
				instanceCount,
				scaleState: chartContext.xScaleState,
				scaleType,
				markId
			});
			return arr ? { x0Data: arr, x1Data: arr } : null;
		}
		const x0 = edgesOr('x1', () =>
			resolveChannelData({ value: ex1, channel: 'x1', dataAccessor: setup?.data, instanceCount })
		);
		const x1 = edgesOr('x2', () =>
			resolveChannelData({ value: ex2, channel: 'x2', dataAccessor: setup?.data, instanceCount })
		);
		return x0 && x1 ? { x0Data: x0, x1Data: x1 } : null;
	});

	let x0Data = $derived(xData?.x0Data);
	let x1Data = $derived(xData?.x1Data);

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

	// A constant opacity is the renderer's (eased, as a dimming morphs): the
	// rows' own alpha is then 1. The override when one is set, as every
	// param's is.
	const opacityConstant = $derived(
		typeof entry.opacity === 'number'
			? chartContext.config.getParam(markId, 'opacity', entry.opacity)
			: null
	);
	let opacityData = $derived(
		resolveChannelData({
			value: opacityConstant !== null ? 1 : entry.opacity,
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
					markType: 'rect',
					chartContext,
					columns: { xLow: 'x1', xHigh: 'x2', yLow: 'y1', yHigh: 'y2' },
					channelFields: setup!.channelFieldMap,
					offScaleAxes: setup!.offScaleAxes,
					colorColumn: 'fill',
					bandAxes: { x: true, y: true },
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
		get opacity() {
			return opacityConstant ?? 1;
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
		// A rect binned on both axes (a heatmap) is not padded: its rebins have
		// no map, and the renderer crossfades them (RebinDecision `fade`).
		get rebinSource() {
			return setup?.rebinSource ?? null;
		},
		get bandAxis() {
			return null;
		},
		get inset() {
			return entry.inset ?? 0.5;
		},
		get dx() {
			return entry.dx ?? 0;
		},
		get dy() {
			return entry.dy ?? 0;
		},
		get onRest() {
			return chartContext.config.hasRestListener(markId) ? reportRest : null;
		}
	};

	function reportRest(): void {
		untrack(() => {
			if (setup?.resultIsCurrent) chartContext.config.notifyRest(markId);
		});
	}

	// An empty result (`instanceCount === 0`) leaves `canDraw` false so no driver
	// commits; still report rest once `resultIsCurrent` so handoffs never stall.
	$effect(() => {
		if (
			!presence.mounted ||
			!setup ||
			setup.dataVersion <= 0 ||
			instanceCount !== 0 ||
			!chartContext.config.hasRestListener(markId)
		) {
			return;
		}
		untrack(() => {
			if (setup.resultIsCurrent) chartContext.config.notifyRest(markId);
		});
	});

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
