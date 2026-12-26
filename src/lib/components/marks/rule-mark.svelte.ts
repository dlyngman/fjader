import { resolveFitDomain, type FitDomainProp } from './utils/fit-domain';
import { ruleHasExtent } from '$lib/components/rendering/activity-reads';
import { untrack } from 'svelte';
import { MarkHost } from './lifecycle/mark-host.svelte';
import type { MarkEntry } from '$lib/config/ChartConfig.svelte';
import { rulesDriver, type RulesInputs } from '../rendering/RulesDriver.svelte';
import {
	ruleFitAxis,
	rulePositionType,
	ruleScaleRequirements,
	RULE_POSITION_TYPES,
	RULE_SCALE_TYPES
} from './utils/rule-scale';
import { isColorConstant, DEFAULT_STROKE_COLOR } from '$lib/scales/color-utils';
import {
	buildSelectFromChannels,
	buildConstantsFromChannels,
	resolveChannelData,
	computeInstanceCount,
	buildTooltipConfig,
	GROUP_CHANNEL,
	MarkColor,
	MarkGroup,
	resolveTip,
	rowPick,
	LINE_REACH
} from './utils';
import { groupedConfig } from './utils/MarkGroup.svelte';
import { reportPropProblem } from './utils/prop-problem';
import { buildReactiveConfig } from './utils/reactive-config';
import type { GroupProp } from './utils/group-plan';
import type { MarkSpec } from '$lib/spec/types';
import type { ColorProp, FieldRef } from '$lib/types';

/** One alpha for every rule, read by stride 0: the same array for every commit, never uploaded again. */
const ONE = new Float32Array([1]);

/** A rule's channels, named for what they are rather than for an axis. */
export interface RuleChannels {
	markId: string;
	/** The axis the rules stand on: 'y' for RuleMarkY (horizontal lines), 'x' for RuleMarkX. */
	axis: 'x' | 'y';
	/** Where each rule stands: a column, or a number for one constant rule. */
	position: () => FieldRef | number;
	/** The extent shorthand on the other axis (`x` on RuleMarkY): from 0 to it. */
	extent: () => FieldRef | undefined;
	/** The extent's ends (`x1`/`x2` on RuleMarkY). */
	extentLo: () => FieldRef | number | undefined;
	extentHi: () => FieldRef | number | undefined;
}

/** The props every rule shares, as the component's getters. */
export interface RuleProps {
	table: () => string | undefined;
	stroke: () => ColorProp;
	scheme: () => string | undefined;
	strokeWidth: () => number;
	group: () => GroupProp;
	opacity: () => number;
	transforms: () => unknown;
	selection: () => unknown;
	selectionResponse: () => unknown;
	nulls: () => unknown;
	holdsEntrance: () => unknown;
	limit: () => unknown;
	sort: () => unknown;
	domain: () => unknown;
	tooltip: () => unknown;
	tip: () => unknown;
	fitDomain: () => FitDomainProp | undefined;
	hidden: () => boolean;
}

/** What the component renders itself: a rule of constants, drawn by GridLine. */
export interface RuleView {
	/** Whether the constant rule is drawn (no table, a number for the position). */
	readonly showConstant: boolean;
	readonly positions: Float32Array | null;
	readonly origin: number | null;
	readonly color: [number, number, number, number];
	readonly strokeWidth: number;
}

/**
 * A rule mark, either way round: RuleMarkY (horizontal lines at y) and
 * RuleMarkX are this, with their channels named for their axes. Called in the
 * component's script: it makes the mark's MarkHost, registering the rule on
 * ChartConfig only when it has a table (a rule of constants registers
 * nothing). The component renders the constant rule from the view returned.
 *
 * The position axis P is `axis`, the extent axis X the other. The query's
 * channels are named for them: P, X1 and X2.
 */
export function ruleMark(rule: RuleChannels, props: RuleProps): RuleView {
	const P = rule.axis;
	const X = P === 'y' ? 'x' : 'y';
	const X1 = `${X}1`;
	const X2 = `${X}2`;
	const markType = P === 'y' ? 'ruley' : 'rulex';

	// --- Data-driven path ---

	// Observable Plot shorthand: an extent channel → X1=0, X2=it
	const lo = $derived.by(() => {
		const a = rule.extentLo();
		const b = rule.extentHi();
		if (a !== undefined && b !== undefined) return a;
		if (a !== undefined) return 0; // X1 only → X1=0, X2=the original X1
		if (b !== undefined) return 0; // X2 only → X1=0
		if (rule.extent() !== undefined) return 0; // the shorthand → X1=0
		return undefined;
	});

	const hi = $derived.by(() => {
		const a = rule.extentLo();
		const b = rule.extentHi();
		if (a !== undefined && b !== undefined) return b;
		if (a !== undefined && b === undefined) return a; // X1 only → the original X1 becomes X2
		if (b !== undefined) return b;
		const shorthand = rule.extent();
		if (shorthand !== undefined) return shorthand; // the shorthand → X2=it
		return undefined;
	});

	const hasExtent = $derived(ruleHasExtent(lo, hi));

	// --- ChartConfig registration (data-driven only) ---
	// Registered once, at mount, like every other mark. Not in a $derived:
	// registering writes the config's map, and a derived must not write state.
	// A rule without a table draws constants and has no config entry.
	// Ahead of the colour below, which reads the entry as it is constructed.
	const host = new MarkHost<MarkEntry | null>({
		markId: rule.markId,
		markType,
		props: untrack(props.table)
			? {
					table: props.table,
					[P]: rule.position,
					[X1]: () => lo,
					[X2]: () => hi,
					stroke: props.stroke,
					scheme: props.scheme,
					strokeWidth: props.strokeWidth,
					group: props.group,
					opacity: props.opacity,
					transforms: props.transforms,
					selection: props.selection,
					selectionResponse: props.selectionResponse,
					nulls: props.nulls,
					holdsEntrance: props.holdsEntrance,
					limit: props.limit,
					sort: props.sort,
					domain: props.domain,
					tooltip: props.tooltip,
					tip: props.tip,
					fitDomain: props.fitDomain,
					hidden: props.hidden
				}
			: null,
		hidden: props.hidden
	});
	const { entry, chartContext, queryEngine, scaleRegistry, presence, markId } = host;
	// A rule of constants has no entry, and export would not know it was there.
	if (!entry) {
		host.onTeardown(
			chartContext.config.registerStaticMark(() => {
				const position = rule.position();
				if (typeof position !== 'number' || props.hidden()) return null;
				const stroke = props.stroke();
				return {
					mark: P === 'y' ? 'ruleY' : 'ruleX',
					[P]: position,
					...(typeof stroke === 'string' && { stroke }),
					strokeWidth: props.strokeWidth()
				} as MarkSpec;
			})
		);
	}
	/** The entry's channel, by its axis's name. */
	const channel = (name: string) => (entry as Record<string, unknown> | null)?.[name];

	// --- Constant-only path ---
	const isConstant = $derived(!props.table() && typeof rule.position() === 'number');

	const constantPositions = $derived.by(() => {
		if (!isConstant) return null;
		// On a time scale the line is counted from itself: 0 at an origin of
		// the position (constantOrigin), drawn through the scale's params
		// counted from it, exact at any depth and never written again as the
		// view moves. Not on another scale: a log or symlog scale's params are
		// not shifted by a difference of values.
		return new Float32Array([constantOrigin === null ? (rule.position() as number) : 0]);
	});
	/** The constant line's own origin on a time scale (its value), else none. */
	const constantOrigin = $derived.by(() => {
		const state = P === 'y' ? chartContext.yScaleState : chartContext.xScaleState;
		return isConstant && state && 'queryOriginNow' in state ? (rule.position() as number) : null;
	});

	/**
	 * The constant path's stroke, when it is a colour: MarkColor's, so a
	 * light-dark() or var() stroke follows theme switches as a data rule's does.
	 */
	const constantStroke = $derived.by(() => {
		const stroke = props.stroke();
		return isConstant && typeof stroke === 'string' && isColorConstant(stroke) ? stroke : null;
	});

	// A stroke of its own, else the theme's mark colour when a theme sets one
	// (MarkColor's default), else the rule default: unthemed rules stay as they were.
	const constantColor = $derived.by((): [number, number, number, number] => {
		if (isConstant && (constantStroke || scaleRegistry.themeColors?.defaultColor)) {
			return markColor.constantColor;
		}
		return DEFAULT_STROKE_COLOR as [number, number, number, number];
	});

	const markColor = new MarkColor(
		() => (entry ? entry.stroke : constantStroke),
		() => (entry ? entry.scheme : props.scheme()),
		'stroke',
		// The entry's table, as the other marks read it; a rule of constants has none.
		() => (entry ? entry.table : props.table()),
		() => setup,
		scaleRegistry,
		chartContext,
		() => !presence.mounted,
		() => presence.interactive
	);

	const setup = $derived(host.lifecycle);

	// Whiskers each in its group's part of the band, as the box they belong to.
	const grouping = new MarkGroup({
		markId,
		group: () => (entry ? (entry.group as GroupProp) : null),
		axis: () => P,
		band: rule.position,
		color: markColor,
		colorProp: 'stroke',
		name: P === 'y' ? 'RuleMarkY' : 'RuleMarkX',
		setup: () => setup,
		scaleRegistry,
		chartContext,
		isHidden: () => !presence.mounted
	});

	const channelSelect = $derived.by(() => {
		if (!entry) return {};
		return buildSelectFromChannels({
			[P]: channel(P),
			...(hasExtent && { [X1]: channel(X1), [X2]: channel(X2) }),
			...(markColor.selectField && { stroke: markColor.selectField }),
			...(grouping.ownField && { [GROUP_CHANNEL]: grouping.ownField })
		});
	});

	const resolvedTip = $derived(resolveTip(entry?.tip, channelSelect));

	// The position axis takes its column's type (rule-scale.ts); null while
	// the schema loads, and the lifecycle waits for it.
	const positionType = $derived(
		entry ? rulePositionType(channel(P) as FieldRef | number, entry.table) : null
	);

	// The mark's fit (fitDomain), resolved: its extent axis where the prop names
	// none and it has one, else its position axis.
	const resolvedFit = $derived(resolveFitDomain(entry?.fitDomain, ruleFitAxis(P, hasExtent)));
	// The fitted axis alone reaches the config: a change of mode is the
	// lifecycle's (reactiveConfig.fitDomain), not a rebuild.
	const fitAxis = $derived(resolvedFit?.axis ?? null);

	const config = $derived.by(() => {
		if (!entry || !positionType) return null;
		return {
			markType,
			supportedScaleTypes: {
				[P]: RULE_POSITION_TYPES,
				...(hasExtent && { [X]: RULE_SCALE_TYPES })
			} as { x: string[]; y: string[] },
			scaleRequirements: ruleScaleRequirements(P, positionType, hasExtent, fitAxis),
			inferredScaleColumns: {
				[P]: channel(P),
				...(hasExtent && { [X]: channel(X2) })
			} as { x?: FieldRef; y?: FieldRef },
			table: entry.table,
			transforms: entry.transforms ?? [],
			select: { ...channelSelect, ...resolvedTip.extraSelect },
			constants: buildConstantsFromChannels({
				[P]: channel(P),
				...(hasExtent && { [X1]: channel(X1), [X2]: channel(X2) })
			}),
			// With the extent shorthand, 0 is in its domain
			zeroBaseline: rule.extent() !== undefined ? { [X]: true } : null,
			// The value the renderer's extent is built from: routing must agree.
			ruleExtent: hasExtent,
			// Coloured by stroke: the lifecycle requests that channel's identity.
			colorChannel: 'stroke',
			// A time position or extent counts from an origin near the view,
			// exact at any zoom, and the commit says it. Not on a band axis: the
			// rules then travel between results, and a morph across two origins
			// would mix them.
			exactTime: positionType !== 'band',
			...groupedConfig(grouping),
			picked: grouping.active
		};
	});

	const reactiveConfig = buildReactiveConfig(entry ?? {}, {
		resolveFitDomain: () => resolvedFit
	});

	// Rebuild only when a scale is replaced, not on its first resolution.
	const scaleGeneration = $derived(chartContext.scaleGeneration);

	/** Why the rule cannot be grouped as asked: it needs a band to split. */
	const refusal = $derived(
		grouping.refusal ??
			(grouping.active && positionType !== null && positionType !== 'band'
				? `${P === 'y' ? 'RuleMarkY' : 'RuleMarkX'}: group splits a category's band, and ${P} is no category.`
				: null)
	);

	// --- SETUP LIFECYCLE ---
	host.mountLifecycle({
		track: () => {
			void config;
			void scaleGeneration;
			void refusal;
		},
		create: () => {
			if (entry) reportPropProblem(chartContext, markId, refusal);
			if (refusal) return null;
			return config && entry?.table && queryEngine
				? host.createLifecycle(config, reactiveConfig)
				: null;
		}
	});

	const instanceCount = $derived(computeInstanceCount(setup?.data, rule.position()));

	// --- DATA RESOLUTION ---

	/** The type of the axis the rules stand on, as the chart resolved it. */
	const positionScaleType = $derived(
		(P === 'x' ? setup?.actualXScaleType : setup?.actualYScaleType) || chartContext.scaleTypes?.[P]
	);

	// A time bin's exact edges less the origin (MarkLifecycleV2.edgeData);
	// else the rows as an array.
	const positionData = $derived.by(() => {
		const array = () =>
			resolveChannelData({
				value: (channel(P) as FieldRef | number | undefined) ?? rule.position(),
				channel: P,
				dataAccessor: setup?.data,
				instanceCount,
				scaleState: P === 'x' ? chartContext.xScaleState : chartContext.yScaleState,
				scaleType: positionScaleType,
				markId
			});
		return setup ? setup.edgeData(P, array) : array();
	});

	const extentStart = $derived.by(() => {
		if (!hasExtent) return null;
		const array = () =>
			resolveChannelData({
				value: lo,
				channel: X1,
				dataAccessor: setup?.data,
				instanceCount,
				fallback: 0
			});
		return setup ? setup.edgeData(X1, array) : array();
	});

	const extentEnd = $derived.by(() => {
		if (!hasExtent) return null;
		const array = () =>
			resolveChannelData({
				value: hi,
				channel: X2,
				dataAccessor: setup?.data,
				instanceCount
			});
		return setup ? setup.edgeData(X2, array) : array();
	});

	// A rule's opacity is a constant: the renderer's uniform, eased when it
	// changes (RendererHost `opacity`), over one alpha read by stride 0.
	const opacity = $derived(entry?.opacity ?? props.opacity());

	host.mountTooltip(
		() =>
			buildTooltipConfig({
				tempTable: setup!.tooltipTableName,
				markType,
				chartContext,
				columns: {
					[P]: P,
					...(hasExtent && {
						[`${X}Low`]: typeof lo === 'number' ? lo : X1,
						[`${X}High`]: X2
					})
				},
				// A rule across the plot has no extent: the nearest one is by its
				// position alone (the default, both axes, asked its table for the
				// other axis's column).
				proximityAxis: hasExtent ? 'xy' : P,
				channelFields: setup!.channelFieldMap,
				offScaleAxes: setup!.offScaleAxes,
				colorColumn: 'stroke',
				bandAxes: { [P]: true },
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
				displayFields: resolvedTip.displayFields,
				displayLabels: resolvedTip.displayLabels
			}),
		() => entry?.tooltip && grouping.ready
	);

	// --- The renderer: a driver, made once the mark has what it draws ---

	/** What the driver draws from: getters, so its effects track the mark's state. */
	const rulesInputs: RulesInputs = {
		markId,
		get hasExtent() {
			return hasExtent;
		},
		get position() {
			return positionData;
		},
		get extent0() {
			return extentStart;
		},
		get extent1() {
			return extentEnd;
		},
		get colorValueData() {
			return markColor.data;
		},
		get alphaData() {
			return ONE;
		},
		get opacity() {
			return opacity;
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
			return props.strokeWidth();
		},
		get facetData() {
			return setup?.facetData;
		},
		get origins() {
			return setup?.gpuOrigins;
		},
		// Only categories: a rule at its bin has the next grid's bin in its row.
		get bandAxis() {
			return positionScaleType === 'band' && setup?.alignedBand === P ? P : null;
		},
		get grouped() {
			return grouping.active;
		},
		get subBands() {
			return grouping.subBands;
		},
		get rows() {
			return setup?.drawnRows ?? null;
		},
		get dataVersion() {
			return setup?.dataVersion || 0;
		},
		get landsFor() {
			return setup?.landsFor ?? 0;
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
			!(isConstant && constantPositions) &&
			setup?.gpuReady &&
			markColor.ready &&
			grouping.ready &&
			positionData
		)
	);

	const driver = host.mountDriver({
		canDraw: () => canDraw,
		// Compiled into the shader.
		key: () => grouping.active,
		make: (env) => rulesDriver(env, rulesInputs, P)
	});

	return {
		get showConstant() {
			return presence.mounted && isConstant && !!constantPositions;
		},
		get positions() {
			return constantPositions;
		},
		get origin() {
			return constantOrigin;
		},
		get color() {
			return constantColor;
		},
		get strokeWidth() {
			return props.strokeWidth();
		}
	};
}
