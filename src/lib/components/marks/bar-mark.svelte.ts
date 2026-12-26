import { setContext } from 'svelte';
import { reportPropProblem } from './utils/prop-problem';
import { withFacetKeys } from '$lib/gpu/text/TextSlots';
import { LABEL_MARK_HOST, LABEL_RENDERER_HOST, type LabelMarkHost } from '../labels/label-host';
import { LabelRendererHolder } from '../labels/LabelRendererHolder.svelte';
import { BOX_RECORD_WGSL } from '$lib/gpu/placement';
import type { MarkHost } from './lifecycle/mark-host.svelte';
import { rectsDriver, type RectsInputs } from '../rendering/RectsDriver.svelte';
import { zeroBaselineFrom } from './utils/zero-baseline';
import { SCALE_PRIORITIES } from '$lib/scales/ScalePriorities';
import {
	buildSelectFromChannels,
	buildConstantsFromChannels,
	resolveChannelData,
	computeInstanceCount,
	BOX_REACH,
	rowPick,
	buildTooltipConfig,
	GROUP_CHANNEL,
	MarkColor,
	MarkGroup,
	normalizeSortConfig,
	resolveTip,
	inferMarkScaleType
} from './utils';
import { barValueAxis } from './utils/extent-axes';
import { buildReactiveConfig } from './utils/reactive-config';
import { resolveFitDomain } from './utils/fit-domain';
import { groupedConfig } from './utils/MarkGroup.svelte';
import { withImplicitStack } from '$lib/transforms';
import type { FieldRef } from '$lib/types';

/** A bar's channels, named for what they are rather than for an axis. */
export interface BarChannels {
	/** The axis the bars' lengths run along: 'y' for BarMarkY, 'x' for BarMarkX. */
	axis: 'x' | 'y';
	/** The component's name, for what the mark says about its props. */
	name: 'BarMarkY' | 'BarMarkX';
	/** The category column, on the band axis. */
	band: () => FieldRef;
	/** The value shorthand (`y`, `x`): a length from zero, stacked. */
	value: () => FieldRef;
	/** The bar's start (`y1`, `x1`); with `hi`, explicit ends instead of a length. */
	lo: () => number | FieldRef | undefined;
	/** The bar's end (`y2`, `x2`). */
	hi: () => FieldRef | undefined;
}

/**
 * A bar mark, either way round: BarMarkY and BarMarkX are this, with their
 * channels named for their axes. Called in the component's script after its
 * MarkHost: the effects, the label contexts and the driver are the
 * component's. The component renders its children (attached labels).
 *
 * The value axis V is `axis`, the band axis B the other. The query's channels
 * are named for them: B, V1 (the start), V2 (the end); a stack writes V0 and
 * V1, the stacked start and end.
 */
export function barMark(host: MarkHost, bar: BarChannels): void {
	const { entry, chartContext, queryEngine, scaleRegistry, presence, markId } = host;
	const V = bar.axis;
	const B = V === 'y' ? 'x' : 'y';
	const V0 = `${V}0`;
	const V1 = `${V}1`;
	const V2 = `${V}2`;
	const markType = entry.markType;
	/** `{ x, y }` from what the band axis and the value axis each take. */
	const byAxis = <T>(band: T, value: T): { x: T; y: T } =>
		V === 'y' ? { x: band, y: value } : { x: value, y: band };

	// Observable Plot pattern: the value shorthand → auto-stack, explicit ends → opt-out
	const hasExplicitBounds = $derived(bar.lo() !== undefined || bar.hi() !== undefined);
	const lo = $derived(bar.lo() ?? 0);
	const hi = $derived(bar.hi() ?? bar.value());
	// The value axis: a timeline when both ends are date columns (barValueAxis).
	const valueAxis = $derived.by(() => {
		const start = bar.lo();
		const typeOf = (end: unknown) =>
			end == null ? undefined : inferMarkScaleType(end as FieldRef, entry.table, null);
		return barValueAxis(bar.name, V, { lo: start, hi }, hasExplicitBounds, {
			lo: typeOf(start),
			hi: typeOf(hi)
		});
	});
	// Primitives: the schema version reruns the above for any table, and only a
	// changed type or error may rebuild the lifecycle.
	const valueType = $derived(valueAxis.type);
	const valueError = $derived(valueAxis.error);
	const effectiveTransforms = $derived.by(() =>
		// Bars side by side by their colour have nothing left to stack.
		withImplicitStack(
			entry.transforms ?? [],
			hasExplicitBounds || grouping.splitsSeries,
			V,
			entry.stack
		)
	);
	const hasStackTransform = $derived(effectiveTransforms.some((t) => t.type === 'stack'));
	/** The start: the author's, or the 0 an unstacked length is drawn from. */
	const constantLo = $derived(bar.lo() ?? (hasExplicitBounds || hasStackTransform ? undefined : 0));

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

	// Side by side in their band (`group`).
	const grouping = new MarkGroup({
		markId,
		group: () => entry.group,
		axis: () => B,
		band: bar.band,
		color: markColor,
		colorProp: 'fill',
		name: bar.name,
		setup: () => setup,
		scaleRegistry,
		chartContext,
		isHidden: () => !presence.mounted
	});

	const bandScaleConfig = $derived.by(() => {
		const config: Record<string, unknown> = {};
		if (entry.padding != null) config.padding = entry.padding;
		if (entry.paddingInner != null) config.paddingInner = entry.paddingInner;
		if (entry.paddingOuter != null) config.paddingOuter = entry.paddingOuter;
		return config;
	});

	/** The bar's channels by name, x's before y's (the select's order). */
	const ends = $derived(
		V === 'y' ? { x: bar.band(), y1: lo, y2: hi } : { x1: lo, x2: hi, y: bar.band() }
	);

	// 2. Config — reads from entry
	const channelSelect = $derived(
		buildSelectFromChannels({
			...ends,
			...(markColor.selectField && { fill: markColor.selectField }),
			...(grouping.ownField && { [GROUP_CHANNEL]: grouping.ownField })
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
		resolveFitDomain(entry.fitDomain ?? (dataDecidesBand ? 'settle' : undefined), V)
	);
	// The fitted axis alone reaches the config: a change of mode is the
	// lifecycle's (reactiveConfig.fitDomain), not a rebuild.
	const fitAxis = $derived(resolvedFit?.axis ?? null);

	const config = $derived({
		markType,
		supportedScaleTypes: byAxis(['band'], ['linear', 'identity', 'time']),
		scaleRequirements: byAxis(
			{ type: 'band', priority: SCALE_PRIORITIES.MANDATE, config: bandScaleConfig },
			{
				type: valueType ?? 'linear',
				priority: SCALE_PRIORITIES.PREFER,
				// A fitted value axis is this chart's own: its fit moves no other chart.
				config: fitAxis === V ? { __fitDomain: true } : {}
			}
		),
		// The band scale reads the categories; the value scale the end (not the
		// start, which is the baseline).
		inferredScaleColumns: byAxis<FieldRef>(bar.band(), hi),
		table: entry.table,
		transforms: effectiveTransforms,
		select: { ...channelSelect, ...resolvedTip.extraSelect, ...labelSelect },
		// A constant end the author gave, or the 0 of an unstacked length (a
		// stack brings its own): the value axis reaches it, and JS transforms
		// read it as a column.
		constants: buildConstantsFromChannels(
			V === 'y' ? { y1: constantLo, y2: bar.hi() } : { x1: constantLo, x2: bar.hi() }
		),
		// Ensures SQL ORDER BY series, dimension for consistent stacking
		...(markColor.selectField &&
			!grouping.ownField && {
				_orderConfig: {
					seriesChannel: 'fill',
					dimensionChannel: B
				}
			}),
		...groupedConfig(grouping),
		picked: grouping.active,
		// A bar of an aggregate drawn from 0 has 0 on its axis
		zeroBaseline: zeroBaselineFrom(V, bar.lo(), hi)
	});

	const reactiveConfig = buildReactiveConfig(entry, { resolveFitDomain: () => resolvedFit });

	// Rebuild only when a scale is replaced, not on its first resolution.
	const scaleGeneration = $derived(chartContext.scaleGeneration);

	// --- SETUP LIFECYCLE ---
	host.mountLifecycle({
		track: () => {
			void config;
			void scaleGeneration;
			void valueError;
			void grouping.refusal;
		},
		create: () => {
			// A date length: said once per config, nothing drawn. A type not known
			// yet (explicit ends while the schema loads): wait for it.
			const problem = valueError ?? grouping.refusal;
			reportPropProblem(chartContext, markId, problem);
			if (problem) return null;
			return entry.table && valueType && queryEngine
				? host.createLifecycle(config, reactiveConfig)
				: null;
		}
	});

	const instanceCount = $derived(computeInstanceCount(setup?.data, hi, bar.band()));

	// --- DATA RESOLUTION ---

	// The band: categorical, both edges of a bar at the same band index.
	const bandData = $derived.by(() => {
		const scaleType =
			(V === 'y' ? setup?.actualXScaleType : setup?.actualYScaleType) ||
			chartContext.scaleTypes?.[B] ||
			'band';
		if (scaleType !== 'band') return null;
		return resolveChannelData({
			value: bar.band(),
			channel: B,
			dataAccessor: setup?.data,
			instanceCount,
			scaleState: V === 'y' ? chartContext.xScaleState : chartContext.yScaleState,
			scaleType,
			markId
		});
	});

	// The start: a stack's V0, else the start prop, else 0.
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

	// The end: a stack's V1, else the end prop.
	const hiData = $derived(
		resolveChannelData({
			value: hi,
			channel: V2,
			dataAccessor: setup?.data,
			instanceCount,
			tryColumns: hasStackTransform ? [V1] : undefined
		})
	);

	const opacityData = $derived(
		resolveChannelData({
			value: entry.opacity,
			channel: 'opacity',
			dataAccessor: setup?.data,
			instanceCount,
			fallback: 0.8
		})
	);

	host.mountTooltip(
		() => {
			const low = hasStackTransform ? V0 : typeof lo === 'number' ? lo : V1;
			const high = hasStackTransform ? V1 : V2;
			return buildTooltipConfig({
				tempTable: setup!.tooltipTableName,
				markType,
				chartContext,
				columns:
					V === 'y' ? { x: 'x', yLow: low, yHigh: high } : { xLow: low, xHigh: high, y: 'y' },
				channelFields: setup!.channelFieldMap,
				offScaleAxes: setup!.offScaleAxes,
				colorColumn: 'fill',
				bandAxes: { [B]: true },
				// Which bar of its band is under the pointer, only the GPU knows.
				...(grouping.active && {
					pick: rowPick(
						BOX_REACH,
						() => driver.current,
						() => setup
					)
				}),
				...(grouping.ownField && {
					seriesColumn: GROUP_CHANNEL,
					markSeries: { scaleState: grouping.scale }
				}),
				markColor,
				displayFields: resolvedTip.displayFields,
				displayLabels: resolvedTip.displayLabels,
				otherStats: (point) => {
					const id = V === 'y' ? point.__bandIdX : point.__bandIdY;
					const facet = point.__facetId;
					return typeof id === 'number'
						? setup!.otherRows.statsAt(id, typeof facet === 'number' ? facet : null)
						: null;
				}
			});
		},
		() => entry.tooltip && grouping.ready
	);

	// The renderer half, filled in by Rects while it is mounted (see the holder).
	const labelRendererHost = new LabelRendererHolder('box', BOX_RECORD_WGSL);
	setContext(LABEL_RENDERER_HOST, labelRendererHost);

	setContext<LabelMarkHost>(LABEL_MARK_HOST, {
		rows: () => setup?.data ?? null,
		dataVersion: () => setup?.dataVersion ?? 0,
		measureAxis: V,
		measure: () => ({ base: loData ?? null, end: hiData ?? null }),
		share: () => {
			const split = setup?.otherRows.split;
			return split ? { split: split.data, flat: split.flat } : null;
		},
		channel(name) {
			if ([V, V1, V2].includes(name)) return { kind: 'measure' };
			if (name === B) return { kind: 'field', field: bar.band() };
			if (name === 'fill' && typeof entry.fill === 'string')
				return { kind: 'field', field: entry.fill };
			return null;
		},
		// The bar's category id, and in a facet grid its facet too (withFacetKeys).
		rowKeys: () => withFacetKeys(bandData ?? null, setup?.facetData),
		addSelect(alias, field) {
			labelFields = { ...labelFields, [alias]: field };
			return () => {
				const { [alias]: _removed, ...rest } = labelFields;
				labelFields = rest;
			};
		}
	});

	// --- The renderer: a rects driver, made once the mark has what it draws ---

	/** What the driver draws from: getters, so its effects track the mark's state. */
	const rectsInputs: RectsInputs = {
		markId,
		get x0Data() {
			return V === 'y' ? bandData : loData;
		},
		get x1Data() {
			return V === 'y' ? bandData : hiData;
		},
		get y0Data() {
			return V === 'y' ? loData : bandData;
		},
		get y1Data() {
			return V === 'y' ? hiData : bandData;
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
		get subBands() {
			return grouping.subBands;
		},
		get grow() {
			return hasExplicitBounds ? null : V;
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
	 * Whether there is something to draw. A boolean of its own, so the driver
	 * depends on THAT and not on the arrays: a new result is a new array, and
	 * must reach the driver's effects without remaking the driver.
	 */
	const canDraw = $derived(
		!!(
			presence.mounted &&
			(setup?.gpuReady || !entry.table) &&
			markColor.ready &&
			grouping.ready &&
			bandData &&
			loData &&
			hiData
		)
	);

	const driver = host.mountDriver({
		canDraw: () => canDraw,
		make: (env) => rectsDriver(env, rectsInputs)
	});
}
