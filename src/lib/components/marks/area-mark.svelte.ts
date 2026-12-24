import { untrack } from 'svelte';
import { inheritSelectBins, takesPartInBins } from '$lib/config/same-chart';
import { distributionFit } from './utils/distribution-fit';
import { pathDimChannels, pathDimTooltipColumns } from './utils/path-dim';
import { READS_RUNS_AND_GRIDS } from './lifecycle/row-layout';
import { outlineColor } from './utils/area-outline';
import type { MarkHost } from './lifecycle/mark-host.svelte';
import { areasDriver, AREA_BINDINGS, type AreasInputs } from '../rendering/AreasDriver.svelte';
import { linesDriver, type LinesInputs } from '../rendering/LinesDriver.svelte';
import { parseColorToRGBA } from '$lib/scales/color-utils';
import { zeroBaselineFor, zeroBaselineFrom } from './utils/zero-baseline';
import { count } from '@uwdata/mosaic-sql';
import { laneProblem } from '$lib/gpu/lane-code';
import type { BandScaleState } from '$lib/scales/BandScaleState.svelte';
import { LANE_COLUMN } from '$lib/transforms/lane-code';
import { spreadUnitIsBins } from './lifecycle/distribution-axis';
import { bandSpreadPlan, noBandProblem, splitGroups } from './utils/band-spread';
import { SPREAD_SIDE, type SpreadPlace } from '$lib/gpu/sub-band';
import { GROUP_CHANNEL, MarkGroup } from './utils/MarkGroup.svelte';
import { BandSpread } from './utils/BandSpread.svelte';
import { reportPropProblem } from './utils/prop-problem';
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
	resolveTip,
	toFloat32
} from './utils';
import { buildReactiveConfig } from './utils/reactive-config';
import { withImplicitStack } from '$lib/transforms';
import { areaOptsOut } from '$lib/transforms/implicit-stack';
import type { CurveType, FieldRef } from '$lib/types';

/** What a violin's width counts when it is given no `spread`. */
const ROWS = count();

/** How wide a violin's outline is when it is given no `strokeWidth`, in pixels. */
const VIOLIN_OUTLINE = 1.5;

/** An area's channels, named for what they are rather than for an axis. */
export interface AreaChannels {
	/** The axis the values run along: 'y' for AreaMarkY, 'x' for AreaMarkX. */
	axis: 'x' | 'y';
	/** The independent dimension, along the other axis. */
	dim: () => FieldRef;
	/** The value shorthand (`y`, `x`): stacked when the area has series. */
	value: () => FieldRef;
	/** The area's floor (`y1`, `x1`); with `hi`, explicit edges instead of a stack. */
	lo: () => number | FieldRef | undefined;
	/** The area's top (`y2`, `x2`). */
	hi: () => FieldRef | undefined;
}

/**
 * An area mark, either way round: AreaMarkY and AreaMarkX are this, with
 * their channels named for their axes. Called in the component's script after
 * its MarkHost: the effects and the drivers are the component's.
 *
 * The value axis V is `axis`, the dimension axis D the other. The query's
 * channels are named for them: D, V (the top, for the tooltip's nearest
 * point), V1 (the floor), V2 (the top); a stack writes V0 and V1.
 *
 * With a category on V it is a VIOLIN: V is the band each curve stands on, and
 * how far it reaches across it is a channel of its own, `spread`, drawn both
 * ways from the middle. Everything an area does for a value axis (a stack, a
 * floor at 0, a fit) is then off.
 */
export function areaMark(host: MarkHost, area: AreaChannels): void {
	const { entry, chartContext, queryEngine, scaleRegistry, presence, markId, gpuCoordinator } =
		host;
	const V = area.axis;
	const D = V === 'y' ? 'x' : 'y';
	const V0 = `${V}0`;
	const V1 = `${V}1`;
	const V2 = `${V}2`;
	const markType = entry.markType;
	const name = V === 'x' ? 'AreaMarkX' : 'AreaMarkY';

	const valueScaleType = $derived.by(() =>
		inferMarkScaleType(
			area.hi() ?? area.value(),
			entry.table,
			V === 'x' ? entry.preferredXScaleType : entry.preferredYScaleType
		)
	);
	/** Whether it is a violin: a category on V, by the column's own type. */
	const spreads = $derived(valueScaleType === 'band');
	const spreadPlan = $derived(
		!spreads
			? null
			: bandSpreadPlan({
					name,
					axis: V,
					dim: area.dim(),
					lo: area.lo(),
					hi: area.hi(),
					mirror: entry.mirror,
					side: entry.side,
					stack: entry.stack,
					order: entry.order,
					transforms: entry.transforms ?? []
				})
	);
	/** Why its props cannot be drawn, or null; a violin's props on no category are said once V is known. */
	const refusal = $derived(
		spreadPlan
			? spreadPlan.problem
			: valueScaleType
				? noBandProblem({
						name,
						axis: V,
						spread: entry.spread,
						mirror: entry.mirror,
						side: entry.side,
						group: entry.group
					})
				: null
	);
	const splits = $derived(spreadPlan?.side === SPREAD_SIDE.split);
	const spreadValue = $derived((entry.spread as FieldRef | null | undefined) ?? ROWS);

	// Observable Plot pattern: the value shorthand → auto-stack, explicit edges → opt-out
	const hasExplicitBounds = $derived(area.lo() !== undefined || area.hi() !== undefined);
	const hasSeriesGrouping = $derived(entry.fill != null || entry.by != null);
	const lo = $derived(area.lo() ?? 0);
	const hi = $derived(area.hi() ?? area.value());
	// Skip implicit stack for single-series areas: no-op that breaks zero-copy
	const effectiveTransforms = $derived(
		spreads
			? (entry.transforms ?? [])
			: withImplicitStack(
					entry.transforms ?? [],
					areaOptsOut({ lo: area.lo(), hi: area.hi(), fill: entry.fill, by: entry.by }),
					V,
					entry.stack
				)
	);
	const hasStackTransform = $derived(effectiveTransforms.some((t) => t.type === 'stack'));
	/**
	 * The 0 overlaid series start from, for a column's own values: a stack
	 * would have brought it, and an aggregate's axis holds 0 (zeroBaselineFor).
	 */
	const overlaidFrom = $derived(
		!spreads &&
			hasSeriesGrouping &&
			!hasExplicitBounds &&
			!hasStackTransform &&
			!zeroBaselineFor(V, hi)
			? 0
			: undefined
	);

	// Map user-facing 'monotone' and 'bump' to the variant along the dimension axis
	const effectiveCurve = $derived.by((): CurveType => {
		const c = (entry.curve ?? 'linear') as CurveType;
		if (c === 'monotone') return D === 'x' ? 'monotone-x' : 'monotone-y';
		if (c === 'bump') return D === 'x' ? 'bump-x' : 'bump-y';
		return c;
	});

	// 0. Scale Type Inference — reads from entry. (The value axis's is above,
	// from the top, V2, not V1, which is the floor.)
	const dimScaleType = $derived.by(() =>
		inferMarkScaleType(
			area.dim(),
			entry.table,
			D === 'x' ? entry.preferredXScaleType : entry.preferredYScaleType
		)
	);
	const effectiveXScaleType = $derived(V === 'y' ? dimScaleType : valueScaleType);
	const effectiveYScaleType = $derived(V === 'y' ? valueScaleType : dimScaleType);

	// Series grouping: `by` overrides fill for grouping
	const seriesChannelKey = entry.by != null ? 'by' : 'fill';
	// A violin's group by a field of its own takes the lifecycle's one series
	// scale; its series is then its fill, which the colour scale has.
	const markSeries = new MarkSeries(
		() => (grouping.ownField ? null : (entry.by ?? entry.fill)),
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

	/** A violin's `group`: its curves side by side in the band, or two of them back to back. */
	const grouping = new MarkGroup({
		markId,
		// Split without a group: by the fill's.
		group: () => entry.group ?? (splits ? true : null),
		axis: () => (spreads ? V : null),
		band: () => area.value(),
		color: markColor,
		colorProp: 'fill',
		name,
		setup: () => setup,
		scaleRegistry,
		chartContext,
		isHidden: () => !presence.mounted,
		standing: () => (splits ? (halves?.ids ?? null) : grouping.categories)
	});
	/** Why it cannot be grouped as asked, or null. */
	const groupRefusal = $derived.by(() => {
		if (!spreads) return null;
		// First: what it says of a group nobody asked for would only puzzle.
		if (splits && !grouping.active && (entry.group == null || !grouping.refusal)) {
			return `${name}: mirror="split" draws two groups back to back, and it has none. Name them: fill="sex", or group="sex".`;
		}
		if (grouping.refusal) return grouping.refusal;
		if (entry.by != null && grouping.ownField) {
			return `${name}: with by, group takes the fill's field, and it is another here. Leave out by: the fill's curves are drawn apart without it.`;
		}
		return null;
	});

	const setup = $derived(host.lifecycle);

	/** The outline's colour, and the fill's activity it dims by (see area-outline.ts). */
	const outline = $derived(outlineColor(entry.stroke, markColor));

	const showBothBoundaries = $derived(typeof area.lo() === 'string' && !hasStackTransform);

	// Config with _orderConfig for automatic ORDER BY (series, dimension) — reads from entry
	// Three steps, so a change elsewhere in the chart stops at the grid's string
	// (inheritSelectBins): the select, its inherited grid, the select with it.
	// V aliases the top, for the tooltip's nearest-point query; x's channels
	// come before y's, as the select always had them.
	const rawSelect = $derived(
		buildSelectFromChannels({
			// A bin() draws at its bins' centres and brings their edges (path-dim.ts).
			...(spreads
				? V === 'y'
					? { ...pathDimChannels('x', area.dim()), y: hi, spread: spreadValue }
					: { x: hi, ...pathDimChannels('y', area.dim()), spread: spreadValue }
				: V === 'y'
					? { ...pathDimChannels('x', area.dim()), y: hi, y1: lo, y2: hi }
					: { x: hi, ...pathDimChannels('y', area.dim()), x1: lo, x2: hi }),
			...(markColor.selectField && { fill: markColor.selectField }),
			...(entry.by != null && markSeries.selectField && { by: markSeries.selectField }),
			...(grouping.ownField && { [GROUP_CHANNEL]: grouping.ownField }),
			...(entry.order != null && { __order: entry.order })
		})
	);
	const binGrid = $derived(
		chartContext.config.binInheritanceFor(entry.table, rawSelect, takesPartInBins(entry.transforms))
	);
	const channelSelect = $derived(inheritSelectBins(rawSelect, binGrid));
	const resolvedTip = $derived(resolveTip(entry.tip, channelSelect));

	// The mark's fit (fitDomain), resolved: its value axis where the prop names none.
	// A violin has no value axis to fit: its width settles by itself (BandSpread).
	const resolvedFit = $derived(
		spreads ? null : distributionFit(entry.fitDomain, channelSelect, effectiveTransforms, V)
	);
	const resolvedFitAxis = $derived(resolvedFit?.axis ?? null);

	const config = $derived({
		markType,
		supportedScaleTypes: {
			x: V === 'x' && spreads ? ['band'] : ['linear', 'time', 'log', 'symlog'],
			y: V === 'y' && spreads ? ['band'] : ['linear', 'time', 'log', 'symlog']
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
		// The value scale reads the top (V2), not the floor (V1).
		inferredScaleColumns: V === 'y' ? { x: area.dim(), y: hi } : { x: hi, y: area.dim() },
		table: entry.table,
		transforms: effectiveTransforms,
		select: { ...channelSelect, ...resolvedTip.extraSelect },
		// A time dimension of the table's rows is drawn from a column derived on
		// the GPU, exact at any zoom. A SQL stack passes the exact values through
		// (it is a window over the row query); a binned or aggregated area's
		// query selects none, and it draws its arrays as before.
		exactTime: true,
		// The fill and its outline read a padded grid as well as runs (PathShaderLib).
		_rowLayouts: READS_RUNS_AND_GRIDS,
		// Ensures SQL ORDER BY series, dimension for consistent stacking and path rendering
		_orderConfig: {
			...(spreads && { bandChannel: V }),
			seriesChannel: grouping.ownField
				? GROUP_CHANNEL
				: markSeries.selectField
					? seriesChannelKey
					: null,
			dimensionChannel: entry.order != null ? '__order' : D
		},
		// Its series scale (MarkSeries) reads the series ids: setup waits for it.
		seriesScale: true,
		// Area charts with aggregates should include zero in the domain
		zeroBaseline: spreads ? undefined : zeroBaselineFrom(V, area.lo(), hi),
		// A constant floor the author gave (not the default 0), or the 0 overlaid
		// series start from: the value axis reaches it (MarkLifecycleV2's constant ends).
		constants: buildConstantsFromChannels({ [V1]: area.lo() ?? overlaidFrom }),
		...(grouping.ownField && { groupChannel: GROUP_CHANNEL }),
		...(spreads && {
			bandSpread: {
				band: V,
				group: !grouping.active ? null : grouping.ownField ? GROUP_CHANNEL : 'fill'
			}
		})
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
			void refusal;
			void groupRefusal;
		},
		create: () => {
			const problem = refusal ?? groupRefusal;
			reportPropProblem(chartContext, markId, problem);
			if (problem) return null;
			// Not until scale type inference has resolved
			return entry.table && effectiveXScaleType && effectiveYScaleType && queryEngine
				? host.createLifecycle(config, reactiveConfig)
				: null;
		}
	});

	const instanceCount = $derived(computeInstanceCount(setup?.data, area.dim(), hi));

	// --- DATA RESOLUTION ---

	// A time bin's exact edges less the origin (MarkLifecycleV2.edgeData);
	// else the result's rows as an array.
	const dimArray = () =>
		resolveChannelData({
			value: area.dim(),
			channel: D,
			dataAccessor: setup?.data,
			instanceCount
		});
	const dimData = $derived.by(() => (setup ? setup.edgeData(D, dimArray) : dimArray()));

	// The top (V2): a stack's V1, else the top prop, else the default column.
	// A violin's: how far it reaches across its band.
	const topData = $derived.by(() =>
		resolveChannelData({
			value: spreads ? spreadValue : hi,
			channel: spreads ? 'spread' : V2,
			dataAccessor: setup?.data,
			instanceCount,
			tryColumns: hasStackTransform ? [V1] : undefined
		})
	);

	// The floor (V1): a stack's V0, else the floor prop, else 0
	const bottomData = $derived.by(() =>
		resolveChannelData({
			value: lo,
			channel: V1,
			dataAccessor: setup?.data,
			instanceCount,
			tryColumns: hasStackTransform ? [V0] : undefined,
			fallback: 0
		})
	);

	// Series data comes from MarkSeries (uses scale infrastructure). A violin's
	// rows say their lane, which holds their series (gpu/lane-code.ts).
	const seriesData = $derived(
		spreads
			? toFloat32(setup?.data?.getColumn(LANE_COLUMN) ?? null, `${markId}:${LANE_COLUMN}`)
			: markSeries.data
	);

	/** The scale a violin's spread is measured on, and the slot its shaders read. */
	const bandSpread = new BandSpread({
		active: () => spreads && presence.mounted && !refusal && !groupRefusal,
		values: () => (spreads ? topData : null),
		// A catch-up result's, not a scrubbed parameter's: that one's width settles.
		lands: () => !!setup && setup.landsFor > 0 && setup.landsFor === setup.dataVersion,
		unit: () => {
			if (!spreadUnitIsBins(spreadValue, effectiveTransforms)) return null;
			const layout = setup?.rebinSource?.layout();
			if (!dimData || layout?.kind !== 'grid' || layout.bins < 2) return null;
			return dimData[layout.series] - dimData[0];
		},
		scaleRegistry,
		gpuCoordinator,
		chartContext
	});

	/** A split violin's two groups, once its field's are known. */
	const halves = $derived.by(() => {
		if (!splits || !grouping.categories) return null;
		return splitGroups({
			name,
			ids: grouping.categories,
			nullId: grouping.scale?.identity?.nullId ?? null,
			dropsNull: entry.nulls === 'drop'
		});
	});
	$effect(() => {
		const problem = halves?.problem;
		if (!problem) return;
		const { config } = chartContext;
		untrack(() =>
			config?.report?.({
				markId,
				kind: 'props:split',
				severity: 'fatal',
				message: `draws nothing: ${problem}`
			})
		);
		return () => config?.resolve?.(markId, 'props:split');
	});

	/** Where its curves stand in their band; null until that is known. */
	const spreadPlace = $derived.by((): SpreadPlace | null => {
		if (!spreadPlan || bandSpread.slot < 0) return null;
		const { subBands } = grouping;
		if (grouping.active && (!subBands || grouping.blocked)) return null;
		if (splits && (!halves || halves.problem)) return null;
		return {
			slot: bandSpread.slot,
			side: spreadPlan.side,
			groupScale: subBands?.scaleIndex ?? -1,
			groupCount: splits ? 0 : (subBands?.count ?? 0),
			startId: halves?.ids[0] ?? 0
		};
	});

	/** Why its categories do not fit a lane, once they are known: such a row is drawn nowhere. */
	const lanesProblem = $derived.by(() => {
		if (!spreads || !setup?.setupComplete) return null;
		const band = (
			V === 'x' ? chartContext.xScaleState : chartContext.yScaleState
		) as BandScaleState | null;
		// Both, on one field too: the series' part of the lane is its own, and smaller.
		return (
			laneProblem('band', band?.idSpan ?? 0) ??
			laneProblem(
				'series',
				(markSeries.scaleState ?? markColor.scaleState)?.identity?.values.length ?? 0
			) ??
			laneProblem('group', grouping.active ? (grouping.scale?.identity?.values.length ?? 0) : 0)
		);
	});
	$effect(() => {
		if (!lanesProblem) return;
		const { config } = chartContext;
		untrack(() =>
			config?.report?.({
				markId,
				kind: 'props:lanes',
				severity: 'fatal',
				message: `draws nothing whole: ${lanesProblem}.`
			})
		);
		return () => config?.resolve?.(markId, 'props:lanes');
	});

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

	// Full data domain span for density calculation: the dimension axis's, in the
	// scale's space, as the view's span is in the shader.
	const fullDomainSpan = $derived.by(() => {
		const dimScale = D === 'x' ? chartContext.xScaleState : chartContext.yScaleState;
		return dimScale && 'extentSpan' in dimScale ? dimScale.extentSpan : 0;
	});

	host.mountTooltip(() =>
		buildTooltipConfig({
			tempTable: setup!.tooltipTableName,
			markType,
			chartContext,
			channelFields: setup!.channelFieldMap,
			offScaleAxes: setup!.offScaleAxes,
			colorColumn: 'fill',
			...(entry.by != null && { seriesColumn: 'by', markSeries }),
			// A lookup knows the band under the pointer, not the curve in it: no
			// tooltip, and a click selects the band.
			...(spreads && { bandAxes: { [V]: true }, wholeBand: true }),
			// Stacked areas: containment-based proximity (V0 ≤ cursor ≤ V1)
			// A bin() on the dimension shows as its range, not as one of its three values.
			columns: {
				...(hasStackTransform && { [V]: V1, [`${V}Low`]: V0, [`${V}High`]: V1 }),
				...pathDimTooltipColumns(D, area.dim())
			},
			markColor,
			proximityAxis: entry.tooltipProximity,
			constantRadius: entry.dotRadius ? Number(entry.dotRadius) : undefined,
			displayFields: resolvedTip.displayFields,
			displayLabels: resolvedTip.displayLabels
		})
	);

	/**
	 * Whether there is something to draw, and whether it has an outline, as
	 * booleans of their own: the drivers depend on THOSE and not on the arrays
	 * or the stroke width. A new result is a new array, and must reach a
	 * driver's effects without remaking the driver.
	 */
	const canDraw = $derived(
		Boolean(
			presence.mounted &&
				(setup?.gpuReady || !entry.table) &&
				markColor.ready &&
				markSeries.ready &&
				dimData &&
				topData &&
				bottomData &&
				(!spreads || (seriesData && spreadPlace))
		)
	);
	/** A violin is outlined unless told not to be: its fill lets the next band's show through. */
	const strokeWidth = $derived(entry.strokeWidth ?? (spreads ? VIOLIN_OUTLINE : 0));
	const hasOutline = $derived(strokeWidth > 0);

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
			return dimData!;
		},
		get topData() {
			return topData!;
		},
		get bottomData() {
			return bottomData!;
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
		// stack) default to half, so each stays readable through the others. So does
		// a violin: a curve may reach into the next band until its width settles.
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
			return showBothBoundaries || !!spreadPlan?.mirrored;
		},
		get orientation() {
			return V === 'y' ? ('vertical' as const) : ('horizontal' as const);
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
		get spreads() {
			return spreads;
		},
		get spreadPlace() {
			return spreadPlace;
		},
		get spreadScale() {
			return bandSpread.scale;
		},
		get bottomMoves() {
			return !spreads && (hasStackTransform || typeof lo !== 'number');
		},
		get stacked() {
			return hasStackTransform;
		},
		get seriesCount() {
			return markSeries.selectField ? (markSeries.scaleState?.domain?.length ?? 0) : 0;
		}
	};

	/** What is compiled into the shaders, as one string: the curve, and whether it is a violin. */
	const compiled = $derived(`${effectiveCurve}${spreads ? '|spread' : ''}`);

	// The curve is compiled into the shader: another curve is another driver.
	const fill = host.mountDriver({
		canDraw: () => canDraw,
		key: () => compiled,
		make: (env) => areasDriver(env, fillInputs)
	});

	/**
	 * What an outline draws from: getters, so its effects track the mark's
	 * state. The fill's own buffers, edge by edge: its `edge` (the top or the
	 * floor) as it stands on the GPU, or as its store has it while a
	 * transition's samples are drawn.
	 */
	const outlineInputs = (edge: 'top' | 'bottom'): LinesInputs => {
		// Both of a violin's outlines are its top, one each way from the middle.
		const top = edge === 'top' || spreads;
		const valueBinding = top ? AREA_BINDINGS.TOP : AREA_BINDINGS.BOTTOM;
		const valueName = top ? 'value' : 'bottom';
		const valueData = () => (top ? topData! : bottomData!);
		return {
			get partOf() {
				return markId;
			},
			spreadEdge: spreads ? edge : null,
			get spreadPlace() {
				return spreadPlace;
			},
			source: {
				get renderer() {
					return fill.current?.renderer ?? null;
				},
				get columns() {
					return fill.current?.columns ?? null;
				},
				names: V === 'y' ? { x: 'dim', y: valueName } : { x: valueName, y: 'dim' },
				x: V === 'y' ? AREA_BINDINGS.DIM : valueBinding,
				y: V === 'y' ? valueBinding : AREA_BINDINGS.DIM,
				series: AREA_BINDINGS.SERIES,
				color: AREA_BINDINGS.COLOR,
				facet: AREA_BINDINGS.FACET
			},
			get xData() {
				return V === 'y' ? dimData! : valueData();
			},
			get yData() {
				return V === 'y' ? valueData() : dimData!;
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
				return strokeWidth;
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
				return hasExplicitBounds ? null : V;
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
				return D;
			}
		};
	};
	// A driver per outline, each on its own conditions, so that an outline
	// coming or going leaves the other, and the fill, as they are.
	host.mountDriver({
		canDraw: () => canDraw && hasOutline,
		key: () => compiled,
		make: (env) => linesDriver(env, outlineInputs('top'))
	});
	host.mountDriver({
		canDraw: () => canDraw && hasOutline && (showBothBoundaries || !!spreadPlan?.mirrored),
		key: () => compiled,
		make: (env) => linesDriver(env, outlineInputs('bottom'))
	});
}
