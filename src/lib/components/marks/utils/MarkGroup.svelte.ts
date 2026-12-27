import { untrack } from 'svelte';
import type { ScaleRegistry } from '$lib/scales/ScaleRegistry.svelte';
import type { ChartContext } from '$lib/types';
import type { BandGroup } from '$lib/components/axes/group-row';
import { identityKeyFor } from '$lib/query-engine/identity-key';
import type { SubBands } from '$lib/gpu/sub-band';
import type { MarkSetupState } from './mark-types';
import type { MarkColor } from './MarkColor.svelte';
import { MarkSeries } from './MarkSeries.svelte';
import { rowPick } from './tooltip-helpers';
import { groupPlan, subBandProblem, type GroupProp } from './group-plan';

/** The channel a grouping field of its own is selected on. */
export const GROUP_CHANNEL = 'group';

/** What too many categories are reported as. */
const TOO_MANY = 'props:sub-bands';

export interface MarkGroupOptions {
	markId: string;
	group: () => GroupProp;
	/** The band axis and its field. The axis null: the mark is on none, and is not grouped. */
	axis: () => 'x' | 'y' | null;
	band: () => unknown;
	color: MarkColor;
	colorProp: 'fill' | 'stroke';
	/** The component's name, for what it says. */
	name: string;
	setup: () => MarkSetupState;
	scaleRegistry: ScaleRegistry;
	chartContext: ChartContext;
	isHidden: () => boolean;
	/**
	 * Its groups in the order they stand, where that is not every category in a
	 * sub-band of its own (a split violin's two halves); null until known. Absent:
	 * it is.
	 */
	standing?: () => readonly number[] | null;
}

/**
 * A mark's `group`: the sub-band of its band each row is drawn in.
 *
 * The sub-bands are the categories of the grouping field's colour scale, in legend
 * order. That scale is shared by every mark on the field, and holds the whole
 * table's categories: so marks grouped by one field line up, and a filter
 * neither moves a sub-band nor closes it. A mark that colours by the field has
 * the scale and the rows' ids; one that does not (a black median) attaches it
 * as a line does its `by` (MarkSeries), on a channel of its own.
 *
 * The rows carry their category's id, and the GPU finds its sub-band in the
 * slots the scale packs while it is grouped by (gpu/sub-band.ts, groupedBand).
 *
 * The chart holds it (ChartConfig.addGroup) for the band axis to name the
 * sub-bands from (groupToName).
 */
export class MarkGroup implements BandGroup {
	#options: MarkGroupOptions;
	#series: MarkSeries;

	constructor(options: MarkGroupOptions) {
		this.#options = options;
		this.#series = new MarkSeries(
			() => this.ownField,
			GROUP_CHANNEL,
			options.setup,
			options.scaleRegistry,
			options.chartContext,
			() => null,
			options.isHidden
		);
		const { config } = options.chartContext;
		const { markId } = options;
		$effect(() => untrack(() => config?.addGroup?.(markId, this)));
		// The scale packs its sub-band slots while a mark on the page is grouped by it.
		$effect(() => {
			const scale = this.active ? this.scale : null;
			if (scale) return untrack(() => scale.holdGroupSlots());
		});
		$effect(() => {
			const message = this.#tooMany;
			if (message === null) return;
			untrack(() =>
				config?.report?.({
					markId,
					// The component's own (props:), which a lifecycle's setup leaves standing.
					kind: TOO_MANY,
					severity: 'fatal',
					message: `draws nothing: ${message}`
				})
			);
			return () => config?.resolve?.(markId, TOO_MANY);
		});
	}

	/** The band axis it splits, or null: on none. */
	axis: 'x' | 'y' | null = $derived.by(() => this.#options.axis());

	#plan = $derived.by(() => {
		const { group, color, colorProp, band, name } = this.#options;
		if (this.axis === null)
			return groupPlan({ group: null, color: null, colorProp, band: null, name });
		return groupPlan({ group: group(), color: color.selectField, colorProp, band: band(), name });
	});

	/** Whether the mark's bands are split. */
	active: boolean = $derived.by(() => this.#plan.field !== null);

	/**
	 * Whether the colour's series is what splits the band: each has a slot of
	 * its own, and nothing is left to stack.
	 */
	splitsSeries: boolean = $derived.by(() => this.#plan.onColor);

	/**
	 * Whether the rows carry the grouping ids as their colour. Not on a
	 * continuous one (a year on a ramp), whose rows carry the numbers: the field
	 * is then selected again, as categories.
	 */
	#carried: boolean = $derived.by(
		() => this.#plan.onColor && (this.#options.color.scaleState?.isOrdinal ?? true)
	);

	/** The field to select on GROUP_CHANNEL, when the rows do not carry it as their colour. */
	ownField: string | object | null = $derived.by(() => (this.#carried ? null : this.#plan.field));

	/** The scale its categories are read from. */
	scale = $derived.by(() =>
		this.#carried ? this.#options.color.scaleState : this.#series.scaleState
	);

	/** The grouping field, or null. */
	field: string | object | null = $derived.by(() => this.#plan.field);

	/** The grouping field's identity key; null for a mark not grouped. */
	key: string | null = $derived.by(() => identityKeyFor(this.#plan.field)?.key ?? null);

	/** The grouping categories' ids in legend order, the whole table's; null until the scale has them. */
	categories: readonly number[] | null = $derived(
		this.active ? (this.scale?.categoryIds ?? null) : null
	);

	/** The groups the axis names, in the order they stand in a band. */
	ids: readonly number[] | null = $derived.by(() =>
		this.#options.standing && this.active ? this.#options.standing() : this.categories
	);

	/** Why the props cannot be grouped by, or null: the mark builds nothing (reportPropProblem). */
	refusal: string | null = $derived(this.#plan.problem);

	/**
	 * Too many categories for a band. Known only once they are, so apart from
	 * `refusal`: the mark is built, and draws nothing.
	 */
	#tooMany: string | null = $derived.by(() =>
		this.categories ? subBandProblem(this.#options.name, this.categories.length) : null
	);

	/** Whether it draws nothing as it is grouped: refused, or too many categories. */
	blocked: boolean = $derived.by(() => this.refusal !== null || this.#tooMany !== null);

	/** Whether the mark is on the chart and its groups can be drawn. */
	drawn: boolean = $derived.by(
		() => this.active && !this.#options.isHidden() && this.#tooMany === null
	);

	/** The rows' ids: a table's column where the mark draws from one, else its result's. */
	#rows = $derived.by(() => {
		const columns = this.#options.setup()?.resident?.columns;
		return this.#carried
			? (columns?.fill ?? this.#options.color.data)
			: (columns?.group ?? this.#series.data);
	});

	/**
	 * Where each row goes, or null for a mark not grouped, and until it is
	 * known: the scale's config slot too, which the shader finds the slots by.
	 */
	subBands: SubBands | null = $derived.by(() => {
		const order = this.categories;
		const ids = this.#rows;
		const scaleIndex = this.scale?.gpuIndex ?? -1;
		const axis = this.axis;
		if (!axis || !order || !ids || order.length === 0 || scaleIndex < 0) return null;
		return { axis, count: order.length, scaleIndex, ids };
	});

	/** Whether the mark may draw: not grouped, or its rows' ids and their scale are there. */
	ready: boolean = $derived(!this.active || (this.subBands !== null && !this.#tooMany));
}

/**
 * What a grouped mark's tooltip takes: its row picked, since which of a band's
 * sub-bands is under the pointer only the GPU knows, and a grouping field of its
 * own named from its scale. `picked`: whether it is, where more than a group
 * decides that (dots).
 */
export function groupedTooltip(
	grouping: MarkGroup,
	reach: number,
	driver: Parameters<typeof rowPick>[1],
	lifecycle: Parameters<typeof rowPick>[2],
	picked = grouping.active
) {
	return {
		...(picked && { pick: rowPick(reach, driver, lifecycle) }),
		...groupSeries(grouping)
	};
}

/** A grouping field of its own, as a tooltip decodes a series. */
export function groupSeries(grouping: MarkGroup) {
	if (!grouping.ownField) return {};
	return { seriesColumn: GROUP_CHANNEL, markSeries: { scaleState: grouping.scale } };
}

/**
 * What a grouping field of its own adds to a mark's lifecycle config: its rows
 * carry the field's ids, read through a scale, as a line's `by` is. Nothing for
 * a mark that is not grouped, or by its colour.
 */
export function groupedConfig(grouping: MarkGroup) {
	const { ownField, axis } = grouping;
	if (!ownField || !axis) return {};
	return {
		_orderConfig: { seriesChannel: GROUP_CHANNEL, dimensionChannel: axis },
		seriesScale: true,
		groupChannel: GROUP_CHANNEL
	};
}
