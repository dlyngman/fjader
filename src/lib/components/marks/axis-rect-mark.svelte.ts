import { inheritSelectBins, takesPartInBins } from '$lib/config/same-chart';
import { reportPropProblem } from './utils/prop-problem';
import { distributionFit } from './utils/distribution-fit';
import type { MarkHost } from './lifecycle/mark-host.svelte';
import type { MarkParamSurface } from '$lib/lod/param-types';
import { rectsDriver, type RectsInputs } from '../rendering/RectsDriver.svelte';
import { zeroBaselineFrom } from './utils/zero-baseline';
import { SCALE_PRIORITIES } from '$lib/scales/ScalePriorities';
import { isBinExpression } from '$lib/sql/bin';
import { rectExtent } from './utils/extent-axes';
import { isCategoricalScale } from '$lib/scales/scale-categories';
import { identityKeyFor } from '$lib/query-engine/identity-key';
import { GROUP_CHANNEL } from './utils/MarkGroup.svelte';
import { Violin } from './utils/Violin.svelte';
import {
	buildSelectFromChannels,
	buildConstantsFromChannels,
	resolveChannelData,
	computeInstanceCount,
	BOX_REACH,
	rowPick,
	buildTooltipConfig,
	MarkColor,
	inferMarkScaleType,
	resolveTip
} from './utils';
import { buildReactiveConfig } from './utils/reactive-config';
import { withBinStat, withImplicitStack, type BinStat } from '$lib/transforms';
import { binStatProblem } from './lifecycle/distribution-axis';
import type { ChannelRef, FieldRef } from '$lib/types';

/** A rect's channels, named for what they are rather than for an axis. */
export interface AxisRectChannels {
	/** The axis the values run along: 'y' for RectYMark, 'x' for RectXMark. */
	axis: 'x' | 'y';
	/** The component's name, for what the mark says about its props. */
	name: 'RectYMark' | 'RectXMark';
	/** The extent on the other axis: a bin() shorthand (`x`, `y`)… */
	extent: () => ChannelRef | null | undefined;
	/** …or its explicit ends (`x1`/`x2`, `y1`/`y2`). */
	extentLo: () => ChannelRef | null | undefined;
	extentHi: () => ChannelRef | null | undefined;
	/** The value shorthand (`y`, `x`): a length from zero, stacked. */
	value: () => FieldRef | undefined;
	/** The rect's start on the value axis; with `hi`, explicit ends instead of a length. */
	lo: () => number | FieldRef | undefined;
	/** Its end on the value axis. */
	hi: () => FieldRef | undefined;
	/** Called with the mark's LOD surface (Shift+scroll params), read when the lifecycle is built. */
	onMarkLOD: () => ((surface: MarkParamSurface | null) => void) | undefined;
}

/**
 * Rects over an extent, either way round: RectYMark (a histogram: bins on x,
 * values up y) and RectXMark are this, with their channels named for their
 * axes. Called in the component's script after its MarkHost: the effects and
 * the driver are the component's.
 *
 * The value axis V is `axis`, the extent axis E the other. The query's
 * channels are named for them: E1 and E2 (the extent, a bin's edges), V1 (the
 * start) and V2 (the end); a stack writes V0 and V1.
 *
 * With a category on V it is a HISTOGRAM-VIOLIN: V is the band each shape stands
 * on, and a bar reaches across it as far as its `spread` says (Violin, which
 * areas are with a category there too). What a rect does for a value axis (a
 * stack, a 0 baseline, a fit) is then off.
 */
export function axisRectMark(host: MarkHost, rect: AxisRectChannels): void {
	const { entry, chartContext, queryEngine, scaleRegistry, presence, markId } = host;
	const V = rect.axis;
	const E = V === 'y' ? 'x' : 'y';
	const V0 = `${V}0`;
	const V1 = `${V}1`;
	const V2 = `${V}2`;
	const E1 = `${E}1`;
	const E2 = `${E}2`;
	const markType = entry.markType;
	/** `{ x, y }` from what the extent axis and the value axis each take. */
	const byAxis = <T>(extent: T, value: T): { x: T; y: T } =>
		V === 'y' ? { x: extent, y: value } : { x: value, y: extent };

	// Observable Plot pattern: the value shorthand → auto-stack, explicit ends → opt-out
	const hasExplicitBounds = $derived(rect.lo() !== undefined || rect.hi() !== undefined);
	const lo = $derived(rect.lo() ?? 0);
	const hi = $derived(rect.hi() ?? rect.value());

	// --- INTERNAL BIN EXPANSION --- reads from entry
	const extent = $derived(
		rectExtent(rect.name, E, rect.extent(), { lo: rect.extentLo(), hi: rect.extentHi() })
	);
	const extentLo = $derived(extent.lo);
	const extentHi = $derived(extent.hi);

	// --- SCALE TYPE INFERENCE --- reads from entry
	// The value axis's: a category's band, else linear whatever the column (a
	// value is a length), known at once where it is no plain column.
	const valueColumnType = $derived.by(() => inferMarkScaleType(hi, entry.table, null));
	const spreads = $derived(valueColumnType === 'band');
	const extentScaleType = $derived.by(() =>
		inferMarkScaleType(
			extentLo,
			entry.table,
			E === 'x' ? entry.preferredXScaleType : entry.preferredYScaleType
		)
	);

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

	const setup = $derived(host.lifecycle);

	/** What it is with a category on V, and inert without one. */
	const violin = new Violin({
		host,
		name: rect.name,
		axis: V,
		valueType: () => valueColumnType,
		value: () => rect.value(),
		lo: () => rect.lo(),
		hi: () => rect.hi(),
		dim: () => rect.extent() ?? rect.extentLo(),
		color: markColor,
		seriesSize: () => markColor.scaleState?.identity?.values.length ?? 0,
		transforms: () => effectiveTransforms,
		values: () => spreadData,
		binWidth: () => {
			const lower = extentStart?.[0];
			const upper = extentEnd?.[0];
			return lower === undefined || upper === undefined ? null : upper - lower;
		}
	});

	// 2. Config — reads from entry
	// Three steps, so a change elsewhere in the chart stops at the grid's string
	// (inheritSelectBins): the select, its inherited grid, the select with it.
	// x's channels before y's, as the select always had them.
	const rawSelect = $derived(
		buildSelectFromChannels({
			...(V === 'y'
				? { x1: extentLo, x2: extentHi, ...(spreads ? { y: hi } : { y1: lo, y2: hi }) }
				: { ...(spreads ? { x: hi } : { x1: lo, x2: hi }), y1: extentLo, y2: extentHi }),
			...violin.select,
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
	const stackedTransforms = $derived(
		spreads
			? (entry.transforms ?? [])
			: withImplicitStack(entry.transforms ?? [], hasExplicitBounds, V, entry.stack)
	);
	const hasStackTransform = $derived(stackedTransforms.some((t) => t.type === 'stack'));
	const effectiveTransforms = $derived(
		withBinStat(
			stackedTransforms,
			statProblem ? null : effectiveStat,
			entry.common ??
				(adoptedStat === 'density'
					? () =>
							chartContext.config.adoptedCommonFor(entry.table, channelSelect, hasStackTransform)
					: // Each shape of a violin has area 1, as a kde()'s curves do.
						spreads
						? false
						: undefined),
			V
		)
	);
	const resolvedTip = $derived(resolveTip(entry.tip, channelSelect));

	// See distributionFit: a total over bins that follow the view fits its axis by default.
	const resolvedFit = $derived(
		spreads ? null : distributionFit(entry.fitDomain, channelSelect, effectiveTransforms, V)
	);
	// The fitted axis alone reaches the config: a change of mode is the
	// lifecycle's (reactiveConfig.fitDomain), not a rebuild.
	const fitAxis = $derived(resolvedFit?.axis ?? null);
	const fitConfig = (axis: 'x' | 'y') => (fitAxis === axis ? { __fitDomain: true } : {});

	const config = $derived({
		markType,
		supportedScaleTypes: byAxis(
			['linear', 'band', 'time', 'log', 'symlog'],
			spreads ? ['band'] : ['linear', 'identity']
		),
		scaleRequirements: byAxis(
			extentScaleType
				? { type: extentScaleType, priority: SCALE_PRIORITIES.PREFER, config: fitConfig(E) }
				: null,
			{
				type: spreads ? 'band' : 'linear',
				priority: SCALE_PRIORITIES.PREFER,
				config: fitConfig(V)
			}
		),
		// The extent scale reads its start (a bin's lower edge); the value scale
		// the end (not the start, which is the baseline).
		inferredScaleColumns: byAxis(extentLo ?? undefined, hi ?? undefined),
		table: entry.table,
		transforms: effectiveTransforms,
		// A time bin's edges are uploaded from their exact values less the
		// scale's GPU origin (edgesOr below), so the mark follows that origin
		// where its time axis is binned. Its other extents are arrays as ever.
		exactTime: 'bins' as const,
		select: { ...channelSelect, ...resolvedTip.extraSelect },
		// Ensures SQL ORDER BY series, dimension for consistent stacking
		...((markColor.selectField || violin.grouping.ownField) && {
			_orderConfig: {
				...(spreads && { bandChannel: V }),
				seriesChannel: violin.grouping.ownField ? GROUP_CHANNEL : 'fill',
				dimensionChannel: E1
			}
		}),
		// A group of its own is read through a scale of its own (groupedConfig).
		...(violin.grouping.ownField && { seriesScale: true }),
		// Bars of an aggregate start at zero. A total over bins that follow the view
		// is also held (distribution-axis.ts).
		zeroBaseline: spreads ? undefined : zeroBaselineFrom(V, rect.lo(), hi),
		// A constant start the author gave, or the 0 of an unstacked length (a
		// stack brings its own): the value axis reaches it (MarkLifecycleV2's
		// constant ends).
		constants: buildConstantsFromChannels({
			[V1]: rect.lo() ?? (spreads || hasExplicitBounds || hasStackTransform ? undefined : 0)
		}),
		...violin.config,
		picked: spreads
	});

	const reactiveConfig = buildReactiveConfig(entry, {
		resolveFitDomain: () => resolvedFit
	});

	// Rebuild only when a scale is replaced, not on its first resolution.
	const scaleGeneration = $derived(chartContext.scaleGeneration);

	// --- SETUP LIFECYCLE ---
	host.mountLifecycle({
		track: () => {
			void config;
			void scaleGeneration;
			void extent.error;
			void statProblem;
			void violin.problem;
		},
		create: () => {
			// A plain extent channel has no extent: said once per config, nothing
			// drawn. A stat over no total (an average) is refused the same way.
			// A violin's own message first: it says what the bins are for.
			const problem =
				(spreads ? violin.problem : null) ?? extent.error ?? violin.problem ?? statProblem;
			reportPropProblem(chartContext, markId, problem);
			if (problem) return null;
			// Gate on the extent's scale type (blocks while schema loads)
			return entry.table && extentScaleType && valueColumnType && queryEngine
				? host.createLifecycle(config, reactiveConfig, { onMarkLOD: rect.onMarkLOD() })
				: null;
		}
	});

	const instanceCount = $derived(computeInstanceCount(setup?.data, hi));

	// --- DATA RESOLUTION ---

	// A time bin's edge is uploaded as made from its exact value where the
	// result carries one (MarkLifecycleV2.edgeData); else the channel's rows.
	const edgesOr = <T>(channel: string, array: () => T) =>
		setup ? setup.edgeData(channel, array) : array();

	// The extent: band or continuous (a bin's edges)
	const extentData = $derived.by(() => {
		const scaleType =
			(E === 'x' ? setup?.actualXScaleType : setup?.actualYScaleType) ||
			chartContext.scaleTypes?.[E];
		if (isCategoricalScale(scaleType)) {
			const arr = resolveChannelData({
				value: extentLo,
				channel: E1,
				dataAccessor: setup?.data,
				instanceCount,
				scaleState: E === 'x' ? chartContext.xScaleState : chartContext.yScaleState,
				scaleType,
				markId
			});
			return arr ? { start: arr, end: arr } : null;
		}
		const start = edgesOr(E1, () =>
			resolveChannelData({
				value: extentLo,
				channel: E1,
				dataAccessor: setup?.data,
				instanceCount
			})
		);
		const end = edgesOr(E2, () =>
			resolveChannelData({
				value: extentHi,
				channel: E2,
				dataAccessor: setup?.data,
				instanceCount
			})
		);
		return start && end ? { start, end } : null;
	});
	const extentStart = $derived(extentData?.start);
	const extentEnd = $derived(extentData?.end);

	/** A violin's: how far each bar reaches across its band. */
	const spreadData = $derived.by(() =>
		spreads
			? resolveChannelData({
					value: violin.value as FieldRef,
					channel: 'spread',
					dataAccessor: setup?.data,
					instanceCount
				})
			: null
	);

	// The start on the value axis: a stack's V0, else the start prop, else 0
	const loData = $derived(
		resolveChannelData({
			value: lo,
			channel: V1,
			dataAccessor: setup?.data,
			instanceCount,
			tryColumns: hasStackTransform ? [V0] : undefined,
			fallback: 0
		})
	);

	// The end: a stack's V1, else the end prop
	const hiData = $derived(
		resolveChannelData({
			value: hi,
			channel: V2,
			dataAccessor: setup?.data,
			instanceCount,
			tryColumns: hasStackTransform ? [V1] : undefined
		})
	);

	/**
	 * Solid, unless a violin's series overlap in one place: a colour by another
	 * field than its bands', which no group sets side by side.
	 */
	const opacity = $derived.by(() => {
		if (entry.opacity != null) return entry.opacity;
		const { grouping } = violin;
		const key = identityKeyFor(markColor.selectField)?.key ?? null;
		const apart = key === null || key === identityKeyFor(hi)?.key || key === grouping.key;
		return spreads && !apart ? 0.5 : 1;
	});
	const opacityData = $derived(
		resolveChannelData({
			value: opacity,
			channel: 'opacity',
			dataAccessor: setup?.data,
			instanceCount,
			fallback: 0.8
		})
	);

	host.mountTooltip(
		() => {
			// Must mirror the render channels: a stack transform emits V0/V1, so
			// hit-testing V1/V2 would target the unstacked extents while the
			// geometry is stacked.
			const low = hasStackTransform ? V0 : typeof lo === 'number' ? lo : V1;
			const high = hasStackTransform ? V1 : V2;
			// A violin's value axis is its band, and has no ends to show.
			const ends = spreads ? {} : { [`${V}Low`]: low, [`${V}High`]: high };
			return buildTooltipConfig({
				tempTable: setup!.tooltipTableName,
				markType,
				chartContext,
				columns: { [`${E}Low`]: E1, [`${E}High`]: E2, ...ends },
				channelFields: setup!.channelFieldMap,
				offScaleAxes: setup!.offScaleAxes,
				colorColumn: 'fill',
				bandAxes: spreads ? { [V]: true } : { [E]: true },
				// A violin's bar: where it is in its band, only the GPU knows.
				...(spreads && {
					pick: rowPick(
						BOX_REACH,
						() => driver.current,
						() => setup
					)
				}),
				...(violin.grouping.ownField && {
					seriesColumn: GROUP_CHANNEL,
					markSeries: { scaleState: violin.grouping.scale }
				}),
				markColor,
				displayFields: resolvedTip.displayFields,
				displayLabels: resolvedTip.displayLabels
			});
		},
		() => entry.tooltip && violin.ready
	);

	// --- The renderer: a rects driver, made once the mark has what it draws ---

	/** The value axis's two channels: a length's ends, or a violin's lane and spread (rect-columns.ts). */
	const valueStart = $derived(spreads ? violin.lanes : loData);
	const valueEnd = $derived(spreads ? spreadData : hiData);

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
			return V === 'y' ? extentStart : valueStart;
		},
		get x1Data() {
			return V === 'y' ? extentEnd : valueEnd;
		},
		get y0Data() {
			return V === 'y' ? valueStart : extentStart;
		},
		get y1Data() {
			return V === 'y' ? valueEnd : extentEnd;
		},
		// Read once, with the pipeline.
		get spreadBand() {
			return spreads ? V : null;
		},
		get spreadPlace() {
			return violin.place;
		},
		get spreadScale() {
			return violin.scale;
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
		get rows() {
			return setup?.drawnRows ?? null;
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
			return isBinExpression(extentLo) ? E : null;
		},
		get bandAxis() {
			return setup?.alignedBand ?? null;
		},
		get grow() {
			return hasExplicitBounds ? null : V;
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
	 * Whether there is something to draw. A boolean of its own, so the driver
	 * depends on THAT and not on the arrays: a new result is a new array, and
	 * must reach the driver's effects without remaking the driver.
	 */
	const canDraw = $derived(
		!!(
			presence.mounted &&
			(setup?.gpuReady || !entry.table) &&
			markColor.ready &&
			extentStart &&
			extentEnd &&
			valueStart &&
			valueEnd &&
			violin.ready
		)
	);

	const driver = host.mountDriver({
		canDraw: () => canDraw,
		// Compiled into its shaders: another driver when it becomes a violin.
		key: () => spreads,
		make: (env) => rectsDriver(env, rectsInputs)
	});
}
