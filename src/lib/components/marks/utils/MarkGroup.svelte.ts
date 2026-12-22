import { untrack } from 'svelte';
import type { ScaleRegistry } from '$lib/scales/ScaleRegistry.svelte';
import type { ChartContext } from '$lib/types';
import type { BandGroup } from '$lib/components/axes/group-row';
import { identityKeyFor } from '$lib/query-engine/identity-key';
import type { SubBands } from '$lib/gpu/sub-band';
import type { MarkSetupState } from './mark-types';
import type { MarkColor } from './MarkColor.svelte';
import { MarkSeries } from './MarkSeries.svelte';
import { groupPlan, subBandProblem, subBandSlots, type GroupProp } from './sub-band-slots';

/** The channel a grouping field of its own is selected on. */
export const GROUP_CHANNEL = 'group';

export interface MarkGroupOptions {
	markId: string;
	group: () => GroupProp;
	/** The band axis and its field. */
	axis: 'x' | 'y';
	band: () => unknown;
	color: MarkColor;
	colorProp: 'fill' | 'stroke';
	/** The component's name, for what it says. */
	name: string;
	setup: () => MarkSetupState;
	scaleRegistry: ScaleRegistry;
	chartContext: ChartContext;
	isHidden: () => boolean;
}

/**
 * A mark's `group`: the sub-band of its band each row is drawn in.
 *
 * The slots are the categories of the grouping field's colour scale, in legend
 * order. That scale is shared by every mark on the field, and holds the whole
 * table's categories: so marks grouped by one field line up, and a filter
 * neither moves a sub-band nor closes it. A mark that colours by the field has
 * the scale and the rows' ids; one that does not (a black median) attaches it
 * as a line does its `by` (MarkSeries), on a channel of its own.
 *
 * The chart holds it (ChartConfig.addGroup) for the band axis to name the
 * sub-bands from (groupToName).
 */
export class MarkGroup implements BandGroup {
	#options: MarkGroupOptions;
	#series: MarkSeries;

	readonly axis: 'x' | 'y';

	constructor(options: MarkGroupOptions) {
		this.#options = options;
		this.axis = options.axis;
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
		$effect(() => {
			const message = this.#tooMany;
			if (message === null) return;
			untrack(() =>
				config?.report?.({
					markId,
					kind: 'group',
					severity: 'fatal',
					message: `draws nothing: ${message}`
				})
			);
			return () => config?.resolve?.(markId, 'group');
		});
	}

	#plan = $derived.by(() => {
		const { group, color, colorProp, band, name } = this.#options;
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

	/** The grouping categories' ids in legend order; null until the scale has them. */
	#ids: readonly number[] | null = $derived(this.active ? (this.scale?.categoryIds ?? null) : null);

	/** Why the props cannot be grouped by, or null: the mark builds nothing (reportPropProblem). */
	refusal: string | null = $derived(this.#plan.problem);

	/**
	 * Too many categories for a band. Known only once they are, so apart from
	 * `refusal`: the mark is built, and draws nothing.
	 */
	#tooMany: string | null = $derived.by(() =>
		this.#ids ? subBandProblem(this.#options.name, this.#ids.length) : null
	);

	/** Whether the mark is on the chart and its groups can be drawn. */
	drawn: boolean = $derived.by(
		() => this.active && !this.#options.isHidden() && this.#tooMany === null
	);

	/** The last slots made: kept while they say the same. */
	#last: Float32Array | null = null;

	/** Where each row goes, or null for a mark not grouped, and until it is known. */
	subBands: SubBands | null = $derived.by(() => {
		const ids = this.#ids;
		const rows = this.#carried ? this.#options.color.data : this.#series.data;
		if (!ids || !rows || ids.length === 0) return null;
		this.#last = subBandSlots(rows, ids, this.#last);
		return { axis: this.#options.axis, count: ids.length, slots: this.#last };
	});

	/** Whether the mark may draw: not grouped, or its rows' slots are known. */
	ready: boolean = $derived(!this.active || (this.subBands !== null && !this.#tooMany));
}

/**
 * What a grouping field of its own adds to a mark's lifecycle config: its rows
 * carry the field's ids, read through a scale, as a line's `by` is. Nothing for
 * a mark that is not grouped, or by its colour.
 */
export function groupedConfig(grouping: MarkGroup, band: 'x' | 'y') {
	if (!grouping.ownField) return {};
	return {
		_orderConfig: { seriesChannel: GROUP_CHANNEL, dimensionChannel: band },
		seriesScale: true,
		groupChannel: GROUP_CHANNEL
	};
}
