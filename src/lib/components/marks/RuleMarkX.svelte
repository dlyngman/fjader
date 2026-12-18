<script lang="ts">
	import { resolveFitDomain } from './utils/fit-domain';
	import { ruleHasExtent } from '$lib/components/rendering/activity-reads';
	import { getContext, onDestroy, untrack } from 'svelte';
	import { MarkLifecycleV2 } from './lifecycle/MarkLifecycleV2.svelte';
	import { LifecycleMount, createMarkPresence } from './lifecycle/mount-lifecycle.svelte';
	import { GridLine } from '../rendering';
	import { rulesDriver, type RulesDriver, type RulesInputs } from '../rendering/RulesDriver.svelte';
	import { getGPUContext } from '$lib/gpu';
	import {
		ruleFitAxis,
		rulePositionType,
		ruleScaleRequirements,
		RULE_SCALE_TYPES
	} from './utils/rule-scale';
	import { isColorConstant, DEFAULT_STROKE_COLOR } from '$lib/scales/color-utils';
	import {
		buildSelectFromChannels,
		buildConstantsFromChannels,
		resolveChannelData,
		computeInstanceCount,
		buildTooltipConfig,
		MarkColor,
		generateMarkId,
		resolveTip
	} from './utils';
	import { buildReactiveConfig } from './utils/reactive-config';
	import type {
		FieldRef,
		BaseMarkProps,
		ColorProp,
		ChartContext,
		WebGPUCanvasContext
	} from '$lib/types';
	import type { ScaleRegistry } from '$lib/scales/ScaleRegistry.svelte';
	import type { QueryEngine } from '$lib/query-engine/QueryEngine';
	import type { FilterGroupRegistry } from '$lib/query-engine/FilterGroupRegistry.svelte';

	interface Props extends BaseMarkProps {
		x: FieldRef | number;
		y?: FieldRef;
		y1?: FieldRef | number;
		y2?: FieldRef | number;
		stroke?: ColorProp;
		strokeWidth?: number;
		opacity?: number;
	}

	let {
		table = undefined,
		selection = undefined,
		selectionResponse = undefined,
		nulls = undefined,
		holdsEntrance = undefined,
		x,
		y: yShorthand = undefined,
		y1: y1Prop = undefined,
		y2: y2Prop = undefined,
		stroke = null,
		scheme = undefined,
		strokeWidth = 1,
		opacity = 1,
		limit = undefined,
		transforms = [],
		sort = null,
		domain = null,
		tooltip = true,
		tip = undefined,
		fitDomain = undefined,
		hidden = false,
		_markId = undefined
	}: Props = $props();

	const markId = _markId ?? generateMarkId('rulex');
	const queryEngine = getContext<QueryEngine>('query-engine');
	const chartContext = getContext<ChartContext>('chart');
	const scaleRegistry = getContext<ScaleRegistry>('scale-registry');
	const filterGroups = getContext<FilterGroupRegistry>('filter-groups');
	const gpuCoordinator = getGPUContext();

	// --- Constant-only path ---
	// When no table and x is a number, render directly via GridLine
	const isConstant = $derived(!table && typeof x === 'number');

	const constantPositions = $derived.by(() => {
		if (!isConstant) return null;
		// On a time scale the line is counted from itself: 0 at an origin of
		// `x` (constantOrigin), drawn through the scale's params counted from
		// it, exact at any depth and never written again as the view moves. Not
		// on another scale: a log or symlog scale's params are not shifted by a
		// difference of values.
		return new Float32Array([constantOrigin === null ? (x as number) : 0]);
	});
	/** The constant line's own origin on a time scale (its value), else none. */
	const constantOrigin = $derived(
		isConstant && chartContext.xScaleState && 'queryOriginNow' in chartContext.xScaleState
			? (x as number)
			: null
	);

	/**
	 * The constant path's stroke, when it is a colour: MarkColor's, so a
	 * light-dark() or var() stroke follows theme switches as a data rule's does.
	 */
	const constantStroke = $derived(
		isConstant && typeof stroke === 'string' && isColorConstant(stroke) ? stroke : null
	);

	// A stroke of its own, else the theme's mark colour when a theme sets one
	// (MarkColor's default), else the rule default: unthemed rules stay as they were.
	const constantColor = $derived.by((): [number, number, number, number] => {
		if (isConstant && (constantStroke || scaleRegistry.themeColors?.defaultColor)) {
			return markColor.constantColor;
		}
		return DEFAULT_STROKE_COLOR as [number, number, number, number];
	});

	// --- Data-driven path ---

	// Observable Plot shorthand: y → y1=0, y2=y
	let y1 = $derived.by(() => {
		if (y1Prop !== undefined && y2Prop !== undefined) return y1Prop;
		if (y1Prop !== undefined) return 0; // y1 only → y1=0, y2=original y1
		if (y2Prop !== undefined) return 0; // y2 only → y1=0
		if (yShorthand !== undefined) return 0; // y shorthand → y1=0
		return undefined;
	});

	let y2 = $derived.by(() => {
		if (y1Prop !== undefined && y2Prop !== undefined) return y2Prop;
		if (y1Prop !== undefined && y2Prop === undefined) return y1Prop; // y1 only → original y1 becomes y2
		if (y2Prop !== undefined) return y2Prop;
		if (yShorthand !== undefined) return yShorthand; // y shorthand → y2=y
		return undefined;
	});

	const hasExtent = $derived(ruleHasExtent(y1, y2));

	// --- ChartConfig registration (data-driven only) ---
	// Registered once, at mount, like every other mark. Not in a $derived:
	// registering writes the config's map, and a derived must not write state.
	// A rule without a table draws constants and has no config entry.
	// Ahead of the colour below, which reads the entry as it is constructed.
	const entry = untrack(() => table)
		? chartContext.config.registerMark(markId, 'rulex', {
				table: () => table,
				x: () => x,
				y1: () => y1,
				y2: () => y2,
				stroke: () => stroke,
				scheme: () => scheme,
				opacity: () => opacity,
				transforms: () => transforms,
				selection: () => selection,
				selectionResponse: () => selectionResponse,
				nulls: () => nulls,
				holdsEntrance: () => holdsEntrance,
				limit: () => limit,
				sort: () => sort,
				domain: () => domain,
				tooltip: () => tooltip,
				tip: () => tip,
				fitDomain: () => fitDomain,
				hidden: () => hidden
			})
		: null;

	const isHidden = () => Boolean(entry ? entry.hidden : hidden);
	const presence = createMarkPresence({
		markId,
		chartContext,
		intent: () => !isHidden()
	});

	// Color via MarkColor (stroke channel)
	const markColor = new MarkColor(
		() => (entry ? entry.stroke : constantStroke),
		() => (entry ? entry.scheme : scheme),
		'stroke',
		() => table,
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
			void entry?.selection;
		},
		hidden: () => !presence.mounted,
		create: () =>
			config && entry?.table && queryEngine
				? new MarkLifecycleV2(
						config,
						reactiveConfig,
						queryEngine,
						chartContext,
						markId,
						filterGroups.get(entry?.selection as string | undefined)
					)
				: null
	});
	const setup = $derived(lifecycle.current);

	// Config for MarkLifecycle
	const channelSelect = $derived.by(() => {
		if (!entry) return {};
		return buildSelectFromChannels({
			x: entry.x,
			...(hasExtent && { y1: entry.y1, y2: entry.y2 }),
			...(markColor.selectField && { stroke: markColor.selectField })
		});
	});

	const resolvedTip = $derived(resolveTip(entry?.tip, channelSelect));

	// The position axis takes its column's type (rule-scale.ts); null while
	// the schema loads, and the lifecycle waits for it.
	const positionType = $derived(entry ? rulePositionType(entry.x, entry.table) : null);

	// The mark's fit (fitDomain), resolved: its extent axis (y) where the prop
	// names none and it has one, else its position axis (x).
	const resolvedFit = $derived(resolveFitDomain(entry?.fitDomain, ruleFitAxis('x', hasExtent)));

	const config = $derived.by(() => {
		if (!entry || !positionType) return null;
		return {
			markType: 'rulex',
			supportedScaleTypes: {
				x: RULE_SCALE_TYPES,
				...(hasExtent && { y: RULE_SCALE_TYPES })
			},
			scaleRequirements: ruleScaleRequirements('x', positionType, hasExtent, resolvedFit),
			inferredScaleColumns: {
				x: entry.x,
				...(hasExtent && { y: entry.y2 })
			},
			table: entry.table,
			transforms: entry.transforms ?? [],
			select: { ...channelSelect, ...resolvedTip.extraSelect },
			constants: buildConstantsFromChannels({
				x: entry.x,
				...(hasExtent && { y1: entry.y1, y2: entry.y2 })
			}),
			// When y shorthand is used, include 0 in domain
			zeroBaseline: yShorthand !== undefined ? { y: true } : null,
			// The value the renderer's y0Data is built from: routing must agree.
			ruleExtent: hasExtent,
			// Coloured by stroke: the lifecycle requests that channel's identity.
			colorChannel: 'stroke',
			// A time position or extent counts from an origin near the view,
			// exact at any zoom, and the commit says it.
			exactTime: true
		};
	});

	const reactiveConfig = buildReactiveConfig(entry ?? {}, {
		resolveFitDomain: () => resolvedFit
	});

	// Rebuild only when a scale is replaced, not on its first resolution.
	let scaleGeneration = $derived(chartContext.scaleGeneration);

	let instanceCount = $derived(computeInstanceCount(setup?.data, x));

	// --- DATA RESOLUTION ---

	// A time bin's exact edges less the origin (MarkLifecycleV2.edgeData);
	// else the rows as an array.
	let xData = $derived.by(() => {
		const array = () =>
			resolveChannelData({
				value: entry?.x ?? x,
				channel: 'x',
				dataAccessor: setup?.data,
				instanceCount
			});
		return setup ? setup.edgeData('x', array) : array();
	});

	let y0Data = $derived.by(() => {
		if (!hasExtent) return null;
		const array = () =>
			resolveChannelData({
				value: y1,
				channel: 'y1',
				dataAccessor: setup?.data,
				instanceCount,
				fallback: 0
			});
		return setup ? setup.edgeData('y1', array) : array();
	});

	let y1Data = $derived.by(() => {
		if (!hasExtent) return null;
		const array = () =>
			resolveChannelData({
				value: y2,
				channel: 'y2',
				dataAccessor: setup?.data,
				instanceCount
			});
		return setup ? setup.edgeData('y2', array) : array();
	});

	let opacityData = $derived(
		resolveChannelData({
			value: entry?.opacity ?? opacity,
			channel: 'opacity',
			dataAccessor: setup?.data,
			instanceCount,
			fallback: 1
		})
	);

	// Tooltip registration — guard conditions are tracked; registration body
	// runs in untrack() to avoid reactive deps on scaleTypes/colorScaleState
	// that cause spurious unregister/re-register cycles.
	$effect(() => {
		const tm = chartContext.tooltipManager;
		if (!tm || !entry?.tooltip || !setup?.tooltipEnabled || !presence.interactive) return;
		untrack(() => {
			tm.registerMark(
				markId,
				buildTooltipConfig({
					tempTable: setup!.tooltipTableName,
					markType: 'rulex',
					chartContext,
					columns: {
						x: 'x',
						...(hasExtent && { yLow: typeof y1 === 'number' ? y1 : 'y1', yHigh: 'y2' })
					},
					// A rule across the plot has no y: the nearest one is by x alone
					// (the default, both axes, asked its table for a y column).
					proximityAxis: hasExtent ? 'xy' : 'x',
					channelFields: setup!.channelFieldMap,
					offScaleAxes: setup!.offScaleAxes,
					colorColumn: 'stroke',
					markColor,
					displayFields: resolvedTip.displayFields,
					displayLabels: resolvedTip.displayLabels
				})
			);
		});
		return () => tm.unregisterMark(markId);
	});

	// --- The renderer: a driver, made once the mark has what it draws ---

	const webGPUContext = getContext<WebGPUCanvasContext>('webgpu-canvas');

	/** What the driver draws from: getters, so its effects track the mark's state. */
	const rulesInputs: RulesInputs = {
		markId,
		get hasExtent() {
			return hasExtent;
		},
		get position() {
			return xData;
		},
		get extent0() {
			return y0Data;
		},
		get extent1() {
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
		get strokeWidth() {
			return strokeWidth;
		},
		get facetData() {
			return setup?.facetData;
		},
		get origins() {
			return setup?.gpuOrigins;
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
			!(isConstant && constantPositions) &&
			setup?.gpuReady &&
			markColor.ready &&
			xData
		)
	);

	let rules = $state.raw<RulesDriver | null>(null);
	// Only `canDraw` is read here; the driver is made untracked, and its own
	// effects (this one's children) track what they read. Before onDestroy: the
	// driver retains its renderer by mark id, which onDestroy then releases.
	$effect(() => {
		if (!canDraw) return;
		const driver = untrack(() =>
			rulesDriver({ chartContext, webGPUContext, gpuCoordinator }, rulesInputs, 'x')
		);
		rules = driver;
		return () => {
			driver.destroy();
			if (rules === driver) rules = null;
		};
	});

	onDestroy(() => {
		lifecycle.destroy();
		// The chart takes back what the mark contributed (extents, requirements).
		chartContext.unregisterMark(markId);
		gpuCoordinator?.releaseRetained(markId);
	});
</script>

{#if presence.mounted && isConstant && constantPositions}
	<!-- Constant-only path: render via GridLine -->
	<GridLine
		axis="x"
		positions={constantPositions}
		origin={constantOrigin}
		color={constantColor}
		lineWidth={strokeWidth}
	/>
{/if}
