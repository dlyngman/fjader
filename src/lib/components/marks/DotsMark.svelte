<script lang="ts">
	import { untrack } from 'svelte';
	import { inheritSelectBins, takesPartInBins } from '$lib/config/same-chart';
	import { distributionFit } from './utils/distribution-fit';
	import { MarkHost } from './lifecycle/mark-host.svelte';
	import { createOpacityParam } from '$lib/lod/recipe-params';
	import type { ParamDescriptor } from '$lib/lod/param-types';
	import { dotsDriver, type DotsInputs } from '../rendering/DotsDriver.svelte';
	import { cullCell, cullK, cullSaturation } from '../rendering/dots-cull';
	import { SCALE_PRIORITIES } from '$lib/scales/ScalePriorities';
	import {
		buildSelectFromChannels,
		toFloat32,
		resolveChannelData,
		resolveConstantChannel,
		computeInstanceCount,
		GROUP_CHANNEL,
		MarkGroup,
		rowPick,
		DOT_REACH,
		buildTooltipConfig,
		MarkColor,
		MarkSize,
		inferMarkScaleType,
		generateMarkId,
		resolveTip
	} from './utils';
	import { jitterPart } from './utils/jitter';
	import { groupedConfig } from './utils/MarkGroup.svelte';
	import { reportPropProblem } from './utils/prop-problem';
	import { buildReactiveConfig } from './utils/reactive-config';
	import { ENTITY_CHANNEL } from '$lib/query-engine/query-builder';
	import { resultColumns, type EntityInput, type EntityResult } from '../rendering/entity-morph';
	import type { FieldRef, ColorProp, BaseMarkProps, ContinuousScaleTypeProps } from '$lib/types';

	interface Props extends BaseMarkProps, ContinuousScaleTypeProps {
		x: FieldRef;
		y: FieldRef;
		fill?: ColorProp;
		opacity?: number;
		r?: number | string | ((point: { x: number; y: number }) => number);
		radiusRange?: [number, number];
		/**
		 * The column whose values are the dots: one dot a country, for a table
		 * with a row a country and a year filtered to one year. Dots then travel
		 * when the year changes, and fade where one comes or goes. Where more
		 * than one row a value is left, every row is drawn, and the chart says so.
		 * A hover shows its value first, unless `tip` lists what to show.
		 */
		by?: string;
		/**
		 * Spread the dots over their band, so those of one category do not lie on a
		 * line: `true` over 0.6 of it, or the part given (0 to 1). On a category
		 * axis only. Where a dot goes is its row's, so it does not move under a
		 * pan, a zoom or a brush; of dots drawn from a query's result (`r` a
		 * function, a `sort`, a transform), a filter can renumber the rows, and they do. No
		 * tooltip, and a click selects the band.
		 */
		jitter?: boolean | number;
		/**
		 * Each dot in its group's part of the band, where grouped bars, rules and
		 * ticks have theirs: `true` by the field of `fill`, or a field. On a
		 * category axis only; with categories on both, x is the one split.
		 * `jitter` then spreads within that part. No tooltip, and a click selects
		 * the band.
		 */
		group?: boolean | FieldRef;
	}

	let {
		table,
		selection = undefined,
		selectionResponse = undefined,
		nulls = undefined,
		holdsEntrance = undefined,
		x,
		y,
		fill = null,
		scheme,
		opacity = 0.5,
		r = 3,
		radiusRange = [2, 12],
		by = undefined,
		jitter = undefined,
		group = undefined,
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

	const markId = _markId ?? generateMarkId('dot');
	// Contexts, the ChartConfig entry, presence, and teardown (MarkHost).
	const host = new MarkHost({
		markId,
		markType: 'dot',
		props: {
			table: () => table,
			x: () => x,
			y: () => y,
			fill: () => fill,
			scheme: () => scheme,
			opacity: () => opacity,
			r: () => r,
			radiusRange: () => radiusRange,
			by: () => by,
			jitter: () => jitter,
			group: () => group,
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
		},
		// Read when a crossfade's wait runs out, after `setup` is declared below.
		reading: () => setup?.reading ?? false
	});
	const { entry, chartContext, queryEngine, scaleRegistry, presence, gpuCoordinator } = host;

	// 0. Scale Type Inference — reads from entry
	const effectiveXScaleType = $derived.by(() =>
		inferMarkScaleType(entry.x, entry.table, entry.preferredXScaleType)
	);
	const effectiveYScaleType = $derived.by(() =>
		inferMarkScaleType(entry.y, entry.table, entry.preferredYScaleType)
	);

	/** Whether either axis is a band axis, as the mark infers it or the chart resolved it. */
	const BAND_AXES = new Set(['band']);
	const onBandX = $derived(
		BAND_AXES.has(effectiveXScaleType ?? '') || BAND_AXES.has(chartContext.scaleTypes?.x ?? '')
	);
	const onBandY = $derived(
		BAND_AXES.has(effectiveYScaleType ?? '') || BAND_AXES.has(chartContext.scaleTypes?.y ?? '')
	);
	const onBandAxis = $derived(onBandX || onBandY);
	/** The band axis a grouped mark splits: x where both are, its parts side by side in each cell. */
	const splitAxis = $derived(onBandX ? 'x' : onBandY ? 'y' : null);

	/** The part of its band a dot is spread over: 0 on axes with none. */
	const jittered = $derived(onBandAxis ? jitterPart(entry.jitter) : 0);
	// Asked for on axes with no bands: drawn as without it, and said. Once the
	// chart knows its axes, which it does not while a table's schema loads.
	const noBands = $derived(!onBandAxis && !!effectiveXScaleType && !!effectiveYScaleType);
	const jitterProblem = $derived(noBands && jitterPart(entry.jitter) > 0);
	const groupProblem = $derived(noBands && !!entry.group);
	/** A warning of the component's own (props:), which a lifecycle's setup leaves standing. */
	const warn = (kind: string, message: string) => {
		const { config } = chartContext;
		untrack(() => config?.report?.({ markId, kind, severity: 'warning', message }));
		return () => config?.resolve?.(markId, kind);
	};
	$effect(() => {
		if (!jitterProblem) return;
		return warn(
			'props:jitter',
			'jitter spreads dots over a band, and neither axis is of categories: not applied.'
		);
	});
	$effect(() => {
		if (!groupProblem) return;
		return warn(
			'props:group',
			'group splits the bands of a category axis, and neither axis is of categories: not applied.'
		);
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

	// 1b. Size Logic — reads from entry
	const markSize = new MarkSize(
		() => entry.r,
		() => entry.radiusRange,
		() => setup,
		scaleRegistry,
		chartContext,
		() => !presence.mounted
	);

	// --- SETUP LIFECYCLE ---
	// Shift+scroll over dots thins their overplotting (opacity), the param a
	// constant opacity is; a cached array, as the lifecycle's params ask.
	const opacityParams: readonly ParamDescriptor[] = [
		createOpacityParam({
			getBase: () => (typeof entry.opacity === 'number' ? entry.opacity : 0.5),
			getParam: (id, base) => chartContext.config.getParam(markId, id, base),
			setParam: (id, value, base) => chartContext.config.setParam(markId, id, value, base)
		})
	];
	const NO_PARAMS: readonly ParamDescriptor[] = [];
	/** A constant opacity's alpha column: one 1, the opacity itself being the renderer's. */
	const ONE = Float32Array.of(1);

	const setup = $derived(host.lifecycle);

	// Each in its group's part of the band, as the bars it stands on (`group`).
	const grouping = new MarkGroup({
		markId,
		group: () => entry.group,
		axis: () => splitAxis,
		band: () => (splitAxis === 'y' ? entry.y : entry.x),
		color: markColor,
		colorProp: 'fill',
		name: 'DotsMark',
		setup: () => setup,
		scaleRegistry,
		chartContext,
		isHidden: () => !presence.mounted
	});

	/** Whether a dot stands elsewhere than its band's middle. */
	const spreadOut = $derived(jittered > 0 || grouping.active);

	// 2. Config — reads from entry
	// Three steps, so a change elsewhere in the chart stops at the grid's string
	// (inheritSelectBins): the select, its inherited grid, the select with it.
	const rawSelect = $derived(
		buildSelectFromChannels({
			x: entry.x,
			y: entry.y,
			...(markColor.selectField && { fill: markColor.selectField }),
			...(markSize.selectField && { r: markSize.selectField }),
			...(grouping.ownField && { [GROUP_CHANNEL]: grouping.ownField })
		})
	);
	const binGrid = $derived(
		chartContext.config.binInheritanceFor(entry.table, rawSelect, takesPartInBins(entry.transforms))
	);
	const channelSelect = $derived(inheritSelectBins(rawSelect, binGrid));
	/** The column a dot an entity is of: `by` on dots is a column (an expression is a line's). */
	const byColumn = $derived(typeof entry.by === 'string' ? entry.by : null);
	// One dot an entity: a hover says which, first, unless the author lists what it says.
	const resolvedTip = $derived(
		resolveTip(entry.tip ?? (byColumn ? [byColumn, '*'] : undefined), channelSelect)
	);

	// The mark's fit (fitDomain), resolved: y where the prop names no axis.
	const resolvedFit = $derived(
		distributionFit(entry.fitDomain, channelSelect, entry.transforms ?? [], 'y')
	);
	const resolvedFitAxis = $derived(resolvedFit?.axis ?? null);

	const config = $derived({
		markType: 'dot',
		supportedScaleTypes: {
			x: ['linear', 'identity', 'band', 'time', 'log', 'symlog'],
			y: ['linear', 'identity', 'band', 'time', 'log', 'symlog']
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
			y: entry.y
		},
		table: entry.table,
		transforms: entry.transforms ?? [],
		select: { ...channelSelect, ...resolvedTip.extraSelect },
		// A time x or y counts from an origin near the view (exact at any
		// zoom), and the commit says it. Not beside a band axis: the dots then
		// travel between categories, and a morph across two origins would
		// mix them.
		exactTime: !onBandAxis,
		by: byColumn,
		...groupedConfig(grouping),
		// Spread over its band, only the GPU knows where a dot is; of a table's
		// many rows, a lookup is a scan. Not one that asks for the nearest along
		// one axis, nor one dot an entity, whose dots are no rows.
		picked:
			spreadOut ||
			(!byColumn && (entry.tooltipProximity ?? 'xy') === 'xy' ? ('culled' as const) : false)
	});

	const reactiveConfig = buildReactiveConfig(entry, {
		resolveFitDomain: () => resolvedFit
	});

	// Rebuild only when a scale is replaced, not on its first resolution.
	let scaleGeneration = $derived(chartContext.scaleGeneration);

	// --- SETUP LIFECYCLE ---
	host.mountLifecycle({
		track: () => {
			void config;
			void scaleGeneration;
			void grouping.refusal;
		},
		create: () => {
			reportPropProblem(chartContext, markId, grouping.refusal);
			if (grouping.refusal) return null;
			return entry.table && effectiveXScaleType && effectiveYScaleType && queryEngine
				? host.createLifecycle(config, reactiveConfig, {
						// A radius computed by a function needs the rows in JS.
						residentRows: () => typeof entry.r !== 'function',
						params: () => (typeof entry.opacity === 'number' ? opacityParams : NO_PARAMS)
					})
				: null;
		}
	});

	// The table's resident columns, when the mark draws from them and not from
	// a query result (MarkLifecycleV2.resident): each channel below is then
	// the table's column, bound where it is.
	const resident = $derived(setup?.resident ?? null);

	let instanceCount = $derived(
		resident ? resident.rows : computeInstanceCount(setup?.data, entry.x, entry.y)
	);

	// --- DATA RESOLUTION --- reads from entry

	// x and y: the table's resident column; else a time bin's exact edges
	// less the origin (MarkLifecycleV2.edgeData); else the result's rows as an
	// array.
	const xArray = () =>
		resolveChannelData({
			value: entry.x,
			channel: 'x',
			dataAccessor: setup?.data,
			instanceCount,
			scaleState: chartContext.xScaleState,
			scaleType: setup?.actualXScaleType || chartContext.scaleTypes?.x,
			markId
		});
	const yArray = () =>
		resolveChannelData({
			value: entry.y,
			channel: 'y',
			dataAccessor: setup?.data,
			instanceCount,
			scaleState: chartContext.yScaleState,
			scaleType: setup?.actualYScaleType || chartContext.scaleTypes?.y,
			markId
		});
	let xData = $derived.by(
		() => resident?.columns.x ?? (setup ? setup.edgeData('x', xArray) : xArray())
	);
	let yData = $derived.by(
		() => resident?.columns.y ?? (setup ? setup.edgeData('y', yArray) : yArray())
	);

	// A constant radius or opacity is ONE element, read by stride 0 (DotsDriver):
	// no array a row, and the same array from result to result, so a new
	// result uploads neither.
	const radiusConstant = $derived(
		markSize.sizeMode === 1 || typeof entry.r === 'function'
			? null
			: resolveConstantChannel({
					value: entry.r,
					channel: 'r',
					dataAccessor: setup?.data,
					fallback: 3
				})
	);
	const radiusOne = $derived(radiusConstant === null ? null : Float32Array.of(radiusConstant));
	// A constant opacity is a Shift+scroll param (createOpacityParam): the
	// override when one is set, through ChartConfig as every param's is.
	const opacityValue = $derived(
		typeof entry.opacity === 'number'
			? chartContext.config.getParam(markId, 'opacity', entry.opacity)
			: entry.opacity
	);
	const opacityConstant = $derived(
		resolveConstantChannel({
			value: opacityValue,
			channel: 'opacity',
			dataAccessor: setup?.data,
			fallback: 0.5
		})
	);

	let radiusData = $derived.by(() => {
		// A constant is there with no rows too: entities leaving are drawn with it.
		if (!instanceCount) return radiusOne;
		// The table's column first: with no result, a radius by a field would
		// otherwise resolve to its fallback constant.
		if (resident) return resident.columns.r ?? radiusOne;
		if (radiusOne) return radiusOne;
		// Field mode: data comes from MarkSize (raw values, shader does scaling)
		if (markSize.sizeMode === 1) return markSize.data;
		// Function mode
		if (typeof entry.r === 'function') {
			const xArr = setup?.data?.getColumn('x');
			const yArr = setup?.data?.getColumn('y');
			if (!xArr || !yArr) return null;
			const rFn = entry.r;
			// As the scale's own values: a time channel counted from its query's
			// origin has it added back, so what the callback sees does not move
			// with the view.
			const ox = setup?.timeOriginOf('x') ?? 0;
			const oy = setup?.timeOriginOf('y') ?? 0;
			const radii = new Float32Array(instanceCount);
			for (let i = 0; i < instanceCount; i++)
				radii[i] = rFn({ x: (xArr[i] as number) + ox, y: (yArr[i] as number) + oy });
			return radii;
		}
		// Constant or column name
		return resolveChannelData({
			value: entry.r,
			channel: 'r',
			dataAccessor: setup?.data,
			instanceCount,
			fallback: 3
		});
	});

	// Culled, a scatter keeps a cell's top rows: more under a lower opacity,
	// larger cells for a larger dot (dots-cull.ts). A value a row takes the
	// safe end of each.
	// A test page may fix either, to measure the rules (GPUCoordinator.cullK, .cullCell).
	const cullKept = $derived(gpuCoordinator?.cullK ?? cullK(opacityConstant));
	const cullCellPx = $derived(
		gpuCoordinator?.cullCell ?? cullCell(resident?.columns.r ? null : radiusConstant)
	);
	// And counts the rows under them, up to where a stack stops showing: its
	// bottom kept row stands for them.
	const cullSaturate = $derived(gpuCoordinator?.cullSaturate ?? cullSaturation(cullKept));

	// A value a row; a constant is the renderer's opacity (scrubbed, eased),
	// over a column of one 1 read at stride 0: the same array for the mark's
	// life, never uploaded again.
	let opacityData = $derived(
		opacityConstant !== null
			? ONE
			: resolveChannelData({
					value: opacityValue,
					channel: 'opacity',
					dataAccessor: setup?.data,
					instanceCount,
					fallback: 0.5
				})
	);

	// One dot an entity (`by`): the table's columns and which rows are in, or a
	// result's rows, grouped by the entity. null: every row is a dot.
	const entities = $derived.by((): EntityInput | EntityResult | null => {
		const draw = setup?.entities;
		if (!draw) return null;
		const origins = setup!.gpuOrigins;
		const { key, count, rows, test } = draw;
		if (draw.slots) {
			if (!resident) return null;
			const { x, y, r, fill } = resident.columns;
			const columns = { x, y, ...(r && { r }), ...(fill && { fill }) };
			return { key, count, rows, slots: draw.slots, columns, test, origins };
		}
		const result = resultColumns(rows, {
			slots: toFloat32(
				setup!.data?.getColumn(ENTITY_CHANNEL) ?? null,
				`${markId}:${ENTITY_CHANNEL}`
			),
			x: xData,
			y: yData,
			// A constant radius is one element, and no channel of an entity's.
			...(!radiusOne && { r: radiusData }),
			...(markColor.colorMode === 1 && { fill: markColor.data })
		});
		if (!result) return null;
		const { slots, ...columns } = result;
		return { key, count, slots, columns, origins, lands: setup!.landsFor > 0 };
	});

	/** How a hover finds its row: another registration when it changes, as a table grows or a filter makes the mark a result. */
	const found = $derived(setup?.picksRows ? 'picked' : 'looked up');
	const tooltipConfig = () => ({
		// Drawn from its table's resident rows, a hover reads the table itself.
		source: setup!.tooltipSource,
		...buildTooltipConfig({
			tempTable: setup!.tooltipTableName,
			markType: 'dot',
			chartContext,
			channelFields: setup!.channelFieldMap,
			offScaleAxes: setup!.offScaleAxes,
			colorColumn: 'fill',
			bandAxes: { x: true, y: true },
			...(found === 'picked' && {
				pick: rowPick(
					DOT_REACH,
					() => driver.current,
					() => setup
				)
			}),
			...(grouping.ownField && {
				seriesColumn: GROUP_CHANNEL,
				markSeries: { scaleState: grouping.scale }
			}),
			markColor,
			proximityAxis: entry.tooltipProximity,
			constantRadius: typeof entry.r === 'number' ? entry.r : undefined,
			sizeScaleState: markSize.scaleState,
			displayFields: resolvedTip.displayFields,
			displayLabels: resolvedTip.displayLabels
		})
	});
	host.mountTooltip(tooltipConfig, () => entry.tooltip && grouping.ready && found);

	// --- The renderer: a dots driver, made once the mark has what it draws ---

	/**
	 * Whether there is something to draw. A boolean of its own, so the effect
	 * below depends on THAT and not on the arrays: a new result is a new array,
	 * and must reach the driver's effects without remaking the driver.
	 */
	const canDraw = $derived(
		!!(
			presence.mounted &&
			(setup?.gpuReady || !entry.table) &&
			markColor.ready &&
			markSize.ready &&
			grouping.ready &&
			xData &&
			yData
		)
	);

	/**
	 * Whether the scales the mark draws with are ready: the driver commits only
	 * then, and keeps drawing what it last committed meanwhile.
	 */
	const scalesReady = $derived(
		(setup?.gpuReady || !entry.table) && markColor.ready && markSize.ready && grouping.ready
	);

	/** What the driver draws from: getters, so its effects track the mark's state. */
	const dotInputs: DotsInputs = {
		markId,
		get ready() {
			return scalesReady;
		},
		get xData() {
			return xData ?? null;
		},
		get yData() {
			return yData ?? null;
		},
		get radiusData() {
			return radiusData ?? null;
		},
		get alphaData() {
			return opacityData ?? null;
		},
		get opacity() {
			return opacityConstant ?? 1;
		},
		get jitter() {
			return jittered;
		},
		get subBands() {
			return grouping.subBands;
		},
		get groupScale() {
			return grouping.scale;
		},
		get colorValueData() {
			return resident?.columns.fill ?? markColor.data;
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
		get sizeMode() {
			return markSize.sizeMode;
		},
		get sizeScaleIndex() {
			return markSize.sizeScaleIndex;
		},
		get facetData() {
			return resident?.columns.facet ?? setup?.facetData ?? null;
		},
		get mask() {
			return setup?.residentMask ?? null;
		},
		get empty() {
			// A result is there and has no rows. No result yet (data null) is a
			// gap, through which what was drawn stays. Nor does it where the props
			// cannot be grouped by: the chart says the mark draws nothing.
			if (grouping.blocked) return true;
			return !resident && !!setup?.data && instanceCount === 0;
		},
		get entities() {
			return entities;
		},
		get entitiesPending() {
			// Or its result's channels are not all there.
			return (
				entry.by != null && (!setup || setup.entitiesPending || (!!setup.entities && !entities))
			);
		},
		get culled() {
			// By the dots there are: the entities, not their rows.
			if (entities) return !!gpuCoordinator && entities.count >= gpuCoordinator.cullFrom;
			return setup?.culled ?? false;
		},
		get cullK() {
			return cullKept;
		},
		get cullCell() {
			return cullCellPx;
		},
		get cullSaturate() {
			return cullSaturate;
		},
		get rows() {
			return setup?.drawnRows ?? null;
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
		// A time-binned band's rows by their exact edges, and each axis's GPU
		// origin: the lifecycle's, for every mark alike.
		get bandIds() {
			return setup?.bandIds ?? null;
		},
		get origins() {
			return setup?.gpuOrigins;
		},
		get onRest() {
			return host.onRest;
		}
	};

	// An empty result leaves `canDraw` false so no driver commits; the host still
	// reports rest once the result is current, so handoffs never stall.
	host.reportRestWhenEmpty(() => instanceCount);

	/**
	 * The driver: from when the mark can first draw until it is unmounted or
	 * hidden, NOT whenever `canDraw` dips (keep). A column switch replaces the
	 * mark's lifecycle, and for a few frames its inputs are missing; the driver
	 * sees both sides of it (a switch travels: ColumnSwitches) and keeps drawing
	 * what it last committed through any other gap. Faceting is compiled into
	 * the driver, and a chart cell's `fx` is fixed for its life, so it never
	 * asks for another driver.
	 */
	const driver = host.mountDriver({
		canDraw: () => canDraw,
		keep: true,
		make: (env) => dotsDriver(env, dotInputs)
	});
</script>
