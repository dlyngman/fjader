<script lang="ts">
	import { reportPropProblem } from './utils/prop-problem';
	import { withFacetKeys } from '$lib/gpu/text/TextSlots';
	import { getContext, setContext, onDestroy, untrack, type Snippet } from 'svelte';
	import { LABEL_MARK_HOST, LABEL_RENDERER_HOST, type LabelMarkHost } from '../labels/label-host';
	import { LabelRendererHolder } from '../labels/LabelRendererHolder.svelte';
	import { BOX_RECORD_WGSL } from '$lib/gpu/placement';
	import { MarkLifecycleV2 } from './lifecycle/MarkLifecycleV2.svelte';
	import { createMarkPresence, LifecycleMount } from './lifecycle/mount-lifecycle.svelte';
	import { rectsDriver, type RectsDriver, type RectsInputs } from '../rendering/RectsDriver.svelte';
	import { getGPUContext } from '$lib/gpu';
	import { SCALE_PRIORITIES } from '$lib/scales/ScalePriorities';
	import {
		buildSelectFromChannels,
		buildConstantsFromChannels,
		resolveChannelData,
		computeInstanceCount,
		buildTooltipConfig,
		MarkColor,
		normalizeSortConfig,
		generateMarkId,
		resolveTip,
		inferMarkScaleType
	} from './utils';
	import { barValueAxis } from './utils/extent-axes';
	import { buildReactiveConfig } from './utils/reactive-config';
	import { resolveFitDomain } from './utils/fit-domain';
	import { withImplicitStack } from '$lib/transforms';
	import type {
		FieldRef,
		BaseMarkProps,
		BandScaleProps,
		RectOffsetProps,
		ChartContext,
		WebGPUCanvasContext
	} from '$lib/types';
	import type { ScaleRegistry } from '$lib/scales/ScaleRegistry.svelte';
	import type { QueryEngine } from '$lib/query-engine/QueryEngine';
	import type { FilterGroupRegistry } from '$lib/query-engine/FilterGroupRegistry.svelte';

	interface Props extends BaseMarkProps, BandScaleProps, RectOffsetProps {
		x: FieldRef;
		/**
		 * The bar's start; with x2, explicit ends instead of a length from zero.
		 * Both date columns draw a timeline on a time axis; a date at one end only
		 * is refused. An expression end is linear, dates or not.
		 */
		x1?: number | FieldRef;
		/** The bar's end; see `x1`. */
		x2?: FieldRef;
		y: FieldRef;
		fill?: FieldRef | null;
		opacity?: number;
		/** What attaches to the bars: `<Labels>`. */
		children?: Snippet;
	}

	let {
		table,
		selection = undefined,
		selectionResponse = undefined,
		nulls = undefined,
		holdsEntrance = undefined,
		contributeDomain = undefined,
		children,
		x,
		x1: x1Prop,
		x2: x2Prop,
		y,
		fill = null,
		scheme,
		opacity = 1,
		limit,
		transforms = [],
		padding,
		paddingInner,
		paddingOuter,
		inset = 0,
		dx = 0,
		dy = 0,
		sort = null,
		domain = null,
		tooltip = true,
		tip = undefined,
		fitDomain = undefined,
		hidden = false,
		_markId = undefined
	}: Props = $props();

	const markId = _markId ?? generateMarkId('barx');
	const queryEngine = getContext<QueryEngine>('query-engine');
	const chartContext = getContext<ChartContext>('chart');
	const scaleRegistry = getContext<ScaleRegistry>('scale-registry');
	const filterGroups = getContext<FilterGroupRegistry>('filter-groups');
	const gpuCoordinator = getGPUContext();

	// --- ChartConfig registration ---
	const entry = chartContext.config.registerMark(markId, 'barx', {
		table: () => table,
		x: () => x,
		x1: () => x1Prop,
		x2: () => x2Prop,
		y: () => y,
		fill: () => fill,
		scheme: () => scheme,
		opacity: () => opacity,
		transforms: () => transforms,
		selection: () => selection,
		selectionResponse: () => selectionResponse,
		nulls: () => nulls,
		holdsEntrance: () => holdsEntrance,
		contributeDomain: () => contributeDomain,
		limit: () => limit,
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
		fitDomain: () => fitDomain,
		hidden: () => hidden
	});

	// Observable Plot pattern: x shorthand → auto-stack, explicit x1/x2 → opt-out
	const hasExplicitBounds = $derived(entry.x1 !== undefined || entry.x2 !== undefined);
	let x1 = $derived(entry.x1 ?? 0);
	let x2 = $derived(entry.x2 ?? entry.x);
	// The value axis: a timeline when both ends are date columns (barValueAxis).
	const valueAxis = $derived.by(() => {
		const lo = entry.x1;
		const typeOf = (end: unknown) =>
			end == null ? undefined : inferMarkScaleType(end as FieldRef, entry.table, null);
		return barValueAxis('BarMarkX', 'x', { lo, hi: x2 }, hasExplicitBounds, {
			lo: typeOf(lo),
			hi: typeOf(x2)
		});
	});
	// Primitives: the schema version reruns the above for any table, and only a
	// changed type or error may rebuild the lifecycle.
	const valueType = $derived(valueAxis.type);
	const valueError = $derived(valueAxis.error);
	let effectiveTransforms = $derived(
		withImplicitStack(entry.transforms ?? [], hasExplicitBounds, 'x')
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
			void valueError;
		},
		hidden: () => !presence.mounted,
		create: () => {
			// A date length: said once per config, nothing drawn. A type not known
			// yet (explicit ends while the schema loads): wait for it.
			reportPropProblem(chartContext, markId, valueError);
			if (valueError) return null;
			return entry.table && valueType && queryEngine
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

	const yScaleConfig = $derived.by(() => {
		const config: Record<string, unknown> = {};
		if (entry.padding != null) config.padding = entry.padding;
		if (entry.paddingInner != null) config.paddingInner = entry.paddingInner;
		if (entry.paddingOuter != null) config.paddingOuter = entry.paddingOuter;
		return config;
	});

	// Detect if x2 is an aggregate expression (count, sum, mean, etc.)
	const hasAggregateX = $derived.by(() => {
		return (
			typeof x2 === 'object' &&
			x2 != null &&
			('aggregate' in x2 || x2.constructor?.name === '_AggregateNode')
		);
	});

	// 2. Config — reads from entry
	const channelSelect = $derived(
		buildSelectFromChannels({
			x1,
			x2,
			y: entry.y,
			...(markColor.selectField && { fill: markColor.selectField })
		})
	);
	const resolvedTip = $derived(resolveTip(entry.tip, channelSelect));

	/** Columns attached labels read that the bars do not select (LabelMarkHost.addSelect). */
	let labelFields = $state<Record<string, FieldRef>>({});
	const labelSelect = $derived(buildSelectFromChannels(labelFields));

	// The mark's fit (fitDomain), resolved: its value axis where the prop names none.
	// A chart whose categories the data decides (a topN, a sort) refits once the
	// data settles unless told otherwise: its bars race on the band axis during a
	// brush on another chart, and the value axis follows when the brush rests.
	const dataDecidesBand = $derived(
		!!normalizeSortConfig(entry.sort ?? null) ||
			(entry.transforms ?? []).some((t) => t.type === 'topN')
	);
	const resolvedFit = $derived(
		resolveFitDomain(entry.fitDomain ?? (dataDecidesBand ? 'settle' : undefined), 'x')
	);

	const config = $derived({
		markType: 'barx',
		supportedScaleTypes: { x: ['linear', 'identity', 'time'], y: ['band'] },
		scaleRequirements: {
			x: {
				type: valueType ?? 'linear',
				priority: SCALE_PRIORITIES.PREFER,
				// A fitted value axis is this chart's own: its fit moves no other chart.
				config: resolvedFit?.axis === 'x' ? { __fitDomain: true } : {}
			},
			y: { type: 'band', priority: SCALE_PRIORITIES.MANDATE, config: yScaleConfig }
		},
		inferredScaleColumns: {
			x: x2, // X scale uses the value column (x2, not x1 which is baseline)
			y: entry.y // Y scale uses categorical column
		},
		table: entry.table,
		transforms: effectiveTransforms,
		select: { ...channelSelect, ...resolvedTip.extraSelect, ...labelSelect },
		constants: buildConstantsFromChannels({ x1, x2, y: entry.y }),
		// Ensures SQL ORDER BY series, dimension for consistent stacking
		...(markColor.selectField && {
			_orderConfig: {
				seriesChannel: 'fill',
				dimensionChannel: 'y'
			}
		}),
		// Bar charts with aggregates should start at zero baseline
		zeroBaseline: hasAggregateX ? { x: true } : null
	});

	const reactiveConfig = buildReactiveConfig(entry, { resolveFitDomain: () => resolvedFit });

	// Rebuild only when a scale is replaced, not on its first resolution.
	let scaleGeneration = $derived(chartContext.scaleGeneration);

	let instanceCount = $derived(computeInstanceCount(setup?.data, x2, entry.y));

	let hasStackTransform = $derived(effectiveTransforms.some((t) => t.type === 'stack'));

	// --- DATA RESOLUTION ---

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

	// Y: Categorical Resolution — both y0/y1 share same band indices
	let yData = $derived.by(() => {
		const scaleType = setup?.actualYScaleType || chartContext.scaleTypes?.y || 'band';
		if (scaleType !== 'band') return null;
		const arr = resolveChannelData({
			value: entry.y,
			channel: 'y',
			dataAccessor: setup?.data,
			instanceCount,
			scaleState: chartContext.yScaleState,
			scaleType,
			markId
		});
		return arr ? { y0Data: arr, y1Data: arr } : null;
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
					markType: 'barx',
					chartContext,
					columns: {
						xLow: hasStackTransform ? 'x0' : typeof x1 === 'number' ? x1 : 'x1',
						xHigh: hasStackTransform ? 'x1' : 'x2',
						y: 'y'
					},
					channelFields: setup!.channelFieldMap,
					offScaleAxes: setup!.offScaleAxes,
					colorColumn: 'fill',
					bandAxes: { y: true },
					markColor,
					displayFields: resolvedTip.displayFields,
					displayLabels: resolvedTip.displayLabels,
					otherStats: (point) => {
						const id = point.__bandIdY;
						const facet = point.__facetId;
						return typeof id === 'number'
							? setup!.otherRows.statsAt(id, typeof facet === 'number' ? facet : null)
							: null;
					}
				})
			);
		});
		return () => tm.unregisterMark(markId);
	});

	// The renderer half, filled in by Rects while it is mounted (see the holder).
	const labelRendererHost = new LabelRendererHolder('box', BOX_RECORD_WGSL);
	setContext(LABEL_RENDERER_HOST, labelRendererHost);

	setContext<LabelMarkHost>(LABEL_MARK_HOST, {
		rows: () => setup?.data ?? null,
		dataVersion: () => setup?.dataVersion ?? 0,
		measureAxis: 'x',
		measure: () => ({ base: x0Data ?? null, end: x1Data ?? null }),
		share: () => {
			const split = setup?.otherRows.split;
			return split ? { split: split.data, flat: split.flat } : null;
		},
		channel(name) {
			if (['x', 'x1', 'x2'].includes(name)) return { kind: 'measure' };
			if (name === 'y') return { kind: 'field', field: entry.y };
			if (name === 'fill' && typeof entry.fill === 'string')
				return { kind: 'field', field: entry.fill };
			return null;
		},
		// The bar's category id, and in a facet grid its facet too (withFacetKeys).
		rowKeys: () => withFacetKeys(y0Data ?? null, setup?.facetData),
		addSelect(alias, field) {
			labelFields = { ...labelFields, [alias]: field };
			return () => {
				const { [alias]: _removed, ...rest } = labelFields;
				labelFields = rest;
			};
		}
	});

	// --- The renderer: a rects driver, made once the mark has what it draws ---

	const webGPUContext = getContext<WebGPUCanvasContext>('webgpu-canvas');

	/** What the driver draws from: getters, so its effects track the mark's state. */
	const rectsInputs: RectsInputs = {
		markId,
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
		get share() {
			return setup?.otherRows.split ?? null;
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
		get bandAxis() {
			return setup?.alignedBand ?? null;
		},
		get grow() {
			return hasExplicitBounds ? null : ('x' as const);
		},
		get inset() {
			return entry.inset ?? 0;
		},
		get dx() {
			return entry.dx ?? 0;
		},
		get dy() {
			return entry.dy ?? 0;
		},
		labelHost: labelRendererHost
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

<!-- Outside the data gate: a label's own column changes the query, which
     remounts the renderer above; labels must not unmount with it. -->
{@render children?.()}
