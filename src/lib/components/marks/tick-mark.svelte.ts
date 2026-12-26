import { groupedConfig } from './utils/MarkGroup.svelte';
import { MarkHost } from './lifecycle/mark-host.svelte';
import type { MarkEntry } from '$lib/config/ChartConfig.svelte';
import { rulesDriver, type RulesInputs } from '../rendering/RulesDriver.svelte';
import { RULE_SCALE_TYPES } from './utils/rule-scale';
import { resolveFitDomain } from './utils/fit-domain';
import {
	buildSelectFromChannels,
	buildTooltipConfig,
	computeInstanceCount,
	GROUP_CHANNEL,
	inferMarkScaleType,
	MarkColor,
	MarkGroup,
	resolveChannelData,
	resolveTip,
	rowPick,
	LINE_REACH
} from './utils';
import { reportPropProblem } from './utils/prop-problem';
import { buildReactiveConfig } from './utils/reactive-config';
import { SCALE_PRIORITIES } from '$lib/scales/ScalePriorities';
import type { FieldRef } from '$lib/types';

/** One alpha for every tick, read by stride 0. */
const ONE = new Float32Array([1]);

/** A tick's channels, named for what they are rather than for an axis. */
export interface TickChannels {
	/** The axis the ticks are placed along: 'y' for TickMarkY (horizontal), 'x' for TickMarkX. */
	axis: 'x' | 'y';
	/** The component's name, for what the mark says about its props. */
	name: 'TickMarkY' | 'TickMarkX';
	/** Where each tick is: its value. */
	value: () => FieldRef;
	/** The category column, on the band axis it spans. */
	band: () => FieldRef;
	/** The part of its band a tick spans, 0 to 1. */
	width: () => number;
}

/**
 * A tick mark, either way round: TickMarkY and TickMarkX are this, with their
 * channels named for their axes. Called in the component's script after its
 * MarkHost.
 *
 * A tick is a rule at a value (axis V) across one band of the other axis (B):
 * drawn by the rules driver, its extent the band itself. It takes the band
 * axis as a dot does, so beside bars it stands on theirs, padding included,
 * and spans the bar's whole width.
 */
export function tickMark(host: MarkHost<MarkEntry>, tick: TickChannels): void {
	const { entry, chartContext, queryEngine, scaleRegistry, presence, markId } = host;
	const V = tick.axis;
	const B = V === 'y' ? 'x' : 'y';
	const markType = entry.markType;
	/** `{ x, y }` from what the band axis and the value axis each take. */
	const byAxis = <T>(band: T, value: T): { x: T; y: T } =>
		V === 'y' ? { x: band, y: value } : { x: value, y: band };

	const valueType = $derived.by(() => {
		const type = inferMarkScaleType(tick.value(), entry.table, null);
		return type == null ? null : RULE_SCALE_TYPES.includes(type) ? type : 'linear';
	});

	const markColor = new MarkColor(
		() => entry.stroke,
		() => entry.scheme,
		'stroke',
		() => entry.table,
		() => setup,
		scaleRegistry,
		chartContext,
		() => !presence.mounted,
		() => presence.interactive
	);

	const setup = $derived(host.lifecycle);

	// Each in its group's part of the band, as the bars it stands on (`group`).
	const grouping = new MarkGroup({
		markId,
		group: () => entry.group,
		axis: () => B,
		band: tick.band,
		color: markColor,
		colorProp: 'stroke',
		name: tick.name,
		setup: () => setup,
		scaleRegistry,
		chartContext,
		isHidden: () => !presence.mounted
	});

	const channelSelect = $derived(
		buildSelectFromChannels({
			...byAxis(tick.band(), tick.value()),
			...(markColor.selectField && { stroke: markColor.selectField }),
			...(grouping.ownField && { [GROUP_CHANNEL]: grouping.ownField })
		})
	);
	const resolvedTip = $derived(resolveTip(entry.tip, channelSelect));

	// The mark's fit (fitDomain), resolved: its value axis where the prop names none.
	const resolvedFit = $derived(resolveFitDomain(entry.fitDomain, V));
	const fitAxis = $derived(resolvedFit?.axis ?? null);

	const config = $derived({
		markType,
		supportedScaleTypes: byAxis(['band'], RULE_SCALE_TYPES),
		scaleRequirements: byAxis(
			{ type: 'band', priority: SCALE_PRIORITIES.PREFER, config: {} },
			{
				type: valueType ?? 'linear',
				priority: SCALE_PRIORITIES.PREFER,
				config: fitAxis === V ? { __fitDomain: true } : {}
			}
		),
		inferredScaleColumns: byAxis(tick.band(), tick.value()),
		table: entry.table,
		transforms: entry.transforms ?? [],
		select: { ...channelSelect, ...resolvedTip.extraSelect },
		// The renderer reads the band as the rule's extent: routing must agree.
		ruleExtent: true,
		colorChannel: 'stroke',
		...groupedConfig(grouping),
		picked: grouping.active
	});

	const reactiveConfig = buildReactiveConfig(entry, { resolveFitDomain: () => resolvedFit });

	// Rebuild only when a scale is replaced, not on its first resolution.
	const scaleGeneration = $derived(chartContext.scaleGeneration);

	host.mountLifecycle({
		track: () => {
			void config;
			void scaleGeneration;
			void grouping.refusal;
		},
		create: () => {
			reportPropProblem(chartContext, markId, grouping.refusal);
			if (grouping.refusal) return null;
			return entry.table && valueType && queryEngine
				? host.createLifecycle(config, reactiveConfig)
				: null;
		}
	});

	const instanceCount = $derived(computeInstanceCount(setup?.data, tick.value(), tick.band()));

	const valueData = $derived(
		resolveChannelData({
			value: tick.value(),
			channel: V,
			dataAccessor: setup?.data,
			instanceCount
		})
	);

	/** Each row's category id: both ends of its extent, the scale giving the band's edges. */
	const bandData = $derived.by(() => {
		const scaleType =
			(B === 'x' ? setup?.actualXScaleType : setup?.actualYScaleType) ||
			chartContext.scaleTypes?.[B] ||
			'band';
		if (scaleType !== 'band') return null;
		return resolveChannelData({
			value: tick.band(),
			channel: B,
			dataAccessor: setup?.data,
			instanceCount,
			scaleState: B === 'x' ? chartContext.xScaleState : chartContext.yScaleState,
			scaleType,
			markId
		});
	});

	host.mountTooltip(
		() =>
			buildTooltipConfig({
				tempTable: setup!.tooltipTableName,
				markType,
				chartContext,
				channelFields: setup!.channelFieldMap,
				offScaleAxes: setup!.offScaleAxes,
				colorColumn: 'stroke',
				bandAxes: { [B]: true },
				// Which line of its band is under the pointer, only the GPU knows.
				...(grouping.active && {
					pick: rowPick(
						LINE_REACH,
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
				displayFields: resolvedTip.displayFields,
				displayLabels: resolvedTip.displayLabels
			}),
		() => entry.tooltip && grouping.ready
	);

	/** What the driver draws from: getters, so its effects track the mark's state. */
	const rulesInputs: RulesInputs = {
		markId,
		hasExtent: true,
		extentIsBand: true,
		get grouped() {
			return grouping.active;
		},
		get subBands() {
			return grouping.subBands;
		},
		get rows() {
			return setup?.drawnRows ?? null;
		},
		get position() {
			return valueData!;
		},
		get extent0() {
			return bandData;
		},
		get extent1() {
			return bandData;
		},
		get extentSpan() {
			return Math.min(1, Math.max(0, tick.width()));
		},
		get bandAxis() {
			return setup?.alignedBand === B ? B : null;
		},
		get dataVersion() {
			return setup?.dataVersion || 0;
		},
		get landsFor() {
			return setup?.landsFor ?? 0;
		},
		get colorValueData() {
			return markColor.data;
		},
		get alphaData() {
			return ONE;
		},
		get opacity() {
			return entry.opacity ?? 1;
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
			return entry.strokeWidth ?? 2;
		},
		get facetData() {
			return setup?.facetData;
		},
		get origins() {
			return setup?.gpuOrigins;
		}
	};

	/** Whether there is something to draw, as a boolean of its own (see bar-mark). */
	const canDraw = $derived(
		!!(
			presence.mounted &&
			setup?.gpuReady &&
			markColor.ready &&
			grouping.ready &&
			valueData &&
			bandData
		)
	);

	const driver = host.mountDriver({
		canDraw: () => canDraw,
		// Compiled into the shader.
		key: () => grouping.active,
		make: (env) => rulesDriver(env, rulesInputs, V)
	});
}
