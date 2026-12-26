import { untrack } from 'svelte';
import { count, type ExprNode } from '@uwdata/mosaic-sql';
import { laneProblem } from '$lib/gpu/lane-code';
import { SPREAD_SIDE, subBandShare, type SpreadPlace } from '$lib/gpu/sub-band';
import type { BandScaleState } from '$lib/scales/BandScaleState.svelte';
import type { SpreadScaleState } from '$lib/scales/SpreadScaleState.svelte';
import { LANE_COLUMN } from '$lib/transforms/lane-code';
import type { FieldRef, Transform } from '$lib/types';
import { spreadUnitIsBins, spreadUnitOf } from '../lifecycle/distribution-axis';
import type { MarkHost } from '../lifecycle/mark-host.svelte';
import { bandSpreadPlan, noBandProblem, splitGroups } from './band-spread';
import { BandSpread } from './BandSpread.svelte';
import { toFloat32 } from './channel-resolution';
import type { MarkColor } from './MarkColor.svelte';
import { GROUP_CHANNEL, MarkGroup } from './MarkGroup.svelte';
import type { PickSource } from '$lib/gpu/Picks';
import { resolveTip, type ResolvedTip } from './channel-field-map';
import { BOX_REACH, rowPick } from './tooltip-helpers';
import {
	curveTipNames,
	shareBelow,
	violinTip,
	violinTipNames,
	withViolinShare
} from './distribution-tip';

/** What a violin's width counts when it is given no `spread`. */
const ROWS = count();

export interface ViolinOptions {
	host: MarkHost;
	/** The component's name, for what it says. */
	name: string;
	/** The mark's value axis: with a category on it, the axis of the bands. */
	axis: 'x' | 'y';
	/** That axis's scale type, by its column; null while the schema loads. */
	valueType: () => string | null;
	/** What is on it, and its explicit edges, which a violin has none of. */
	value: () => unknown;
	lo: () => unknown;
	hi: () => unknown;
	/** The other axis: a violin's bins. */
	dim: () => unknown;
	color: MarkColor;
	/** How many categories its series has. */
	seriesSize: () => number;
	/** The transforms it runs with, its `stat` among them. */
	transforms: () => readonly Transform[];
	/** Its spread, a value a row. */
	values: () => Float32Array | null;
	/** How wide its bins are now, in the binned axis's units. */
	binWidth: () => number | null;
}

/**
 * What a mark with a category on its value axis is: a VIOLIN, a shape for each
 * category across its band, as wide at each bin as `spread` says. Everything
 * such a mark needs beside its geometry, for curves (AreaMarkX/Y) and bars
 * (RectXMark/Y) alike: what its props mean and why they may not be drawn, its
 * groups, its rows' lanes, the scale its width is measured on, and where in the
 * band it stands.
 *
 * On a mark with no category there it is inert: `spreads` is false, and it adds
 * nothing to the select or the lifecycle.
 */
export class Violin {
	#o: ViolinOptions;
	readonly grouping: MarkGroup;
	readonly #width: BandSpread;

	constructor(options: ViolinOptions) {
		this.#o = options;
		const { host, name, axis, color, value } = options;
		const { markId, chartContext, scaleRegistry, presence, entry } = host;
		this.grouping = new MarkGroup({
			markId,
			// Split without a group: by the fill's.
			group: () => entry.group ?? (this.splits ? true : null),
			axis: () => (this.spreads ? axis : null),
			band: value,
			color,
			colorProp: 'fill',
			name,
			setup: () => host.lifecycle,
			scaleRegistry,
			chartContext,
			isHidden: () => !presence.mounted,
			standing: () => (this.splits ? (this.#halves?.ids ?? null) : this.grouping.categories)
		});
		this.#width = new BandSpread({
			markId,
			active: () => this.spreads && presence.mounted && !this.problem,
			key: () => this.#widthKey,
			values: () => (this.spreads ? options.values() : null),
			// A catch-up result's, not a scrubbed parameter's: that one's width settles.
			lands: () => {
				const setup = host.lifecycle;
				return !!setup && setup.landsFor > 0 && setup.landsFor === setup.dataVersion;
			},
			unit: () => (spreadUnitIsBins(this.value, options.transforms()) ? options.binWidth() : null),
			chartContext
		});
		this.#report('props:split', () => {
			const problem = this.#halves?.problem;
			return problem ? `draws nothing: ${problem}` : null;
		});
		this.#report('props:lanes', () =>
			this.#lanesProblem ? `draws nothing whole: ${this.#lanesProblem}.` : null
		);
	}

	/** What is known only once its categories are: said on the chart while it is so. */
	#report(kind: string, message: () => string | null): void {
		const { chartContext, markId } = this.#o.host;
		const said = $derived(message());
		$effect(() => {
			const text = said;
			if (text === null) return;
			const { config } = chartContext;
			untrack(() => config?.report?.({ markId, kind, severity: 'fatal', message: text }));
			return () => config?.resolve?.(markId, kind);
		});
	}

	/** Whether the mark is one: a category on its value axis, by the column's own type. */
	spreads: boolean = $derived.by(() => this.#o.valueType() === 'band');

	#plan = $derived.by(() => {
		if (!this.spreads) return null;
		const { name, axis, dim, lo, hi, host } = this.#o;
		const { mirror, side, stack, order, transforms } = host.entry;
		return bandSpreadPlan({
			name,
			axis,
			dim: dim(),
			lo: lo(),
			hi: hi(),
			mirror,
			side,
			stack,
			order,
			transforms: transforms ?? []
		});
	});

	/** Both edges are its outline: mirrored, not one side of it or a half a group. */
	mirrored: boolean = $derived.by(() => !!this.#plan?.mirrored);

	splits: boolean = $derived.by(() => this.#plan?.side === SPREAD_SIDE.split);

	/** Why it cannot be grouped as asked, or null. */
	#groupProblem = $derived.by((): string | null => {
		if (!this.spreads) return null;
		const { grouping } = this;
		const { name, host } = this.#o;
		const { group, by } = host.entry;
		// First: what it says of a group nobody asked for would only puzzle.
		if (this.splits && !grouping.active && (group == null || !grouping.refusal)) {
			return `${name}: mirror="split" draws two groups back to back, and it has none. Name them: fill="sex", or group="sex".`;
		}
		if (grouping.refusal) return grouping.refusal;
		if (by != null && grouping.ownField) {
			return `${name}: with by, group takes the fill's field, and it is another here. Leave out by: the fill's curves are drawn apart without it.`;
		}
		return null;
	});

	/**
	 * Why its props cannot be drawn, for reportPropProblem, or null. A violin's
	 * props on a mark with no category are said once the axis's type is known.
	 */
	problem: string | null = $derived.by(() => {
		if (this.#plan) return this.#plan.problem ?? this.#groupProblem;
		const { name, axis, valueType, host } = this.#o;
		const { spread, mirror, side, group } = host.entry;
		return valueType() ? noBandProblem({ name, axis, spread, mirror, side, group }) : null;
	});

	/** How wide it is at each bin, as given or by default. */
	value: FieldRef | ExprNode = $derived.by(
		() => (this.#o.host.entry.spread as FieldRef | null | undefined) ?? ROWS
	);

	/** Its channels for the mark's select: the spread, and a group of its own field. */
	select: Record<string, unknown> = $derived.by(() => {
		if (!this.spreads) return {};
		const { ownField } = this.grouping;
		return { spread: this.value, ...(ownField && { [GROUP_CHANNEL]: ownField }) };
	});

	/** What it adds to the mark's lifecycle config. */
	config = $derived.by(() => {
		if (!this.spreads) return {};
		const { active, ownField } = this.grouping;
		return {
			...(ownField && { groupChannel: GROUP_CHANNEL }),
			bandSpread: {
				band: this.#o.axis,
				group: !active ? null : ownField ? GROUP_CHANNEL : 'fill'
			}
		};
	});

	/** What its tooltip says of a bin beside its band and its range (distribution-tip.ts). */
	#tip = $derived.by(() => violinTip(this.value, this.#o.transforms()));

	/** The mark's `tip`, resolved against its `select` and the names a distribution has of its own. */
	resolveTip(select: Record<string, unknown>): ResolvedTip {
		return resolveTip(
			this.#o.host.entry.tip,
			select,
			this.spreads ? violinTipNames(this.#tip) : curveTipNames(select, this.#o.transforms())
		);
	}

	/**
	 * Its part of the mark's tooltip config, over the mark's own; nothing for a
	 * mark that is none. Where a shape is in its band, only the GPU knows.
	 */
	tooltip(driver: () => { pickSource(): PickSource | null } | null, asked: ResolvedTip) {
		if (!this.spreads) return {};
		const { axis, host } = this.#o;
		const { grouping } = this;
		const bin = axis === 'x' ? 'y' : 'x';
		return {
			bandAxes: { [axis]: true },
			channelFields: { ...host.lifecycle?.channelFieldMap, spread: this.#tip.spread },
			pick: rowPick(
				BOX_REACH,
				driver,
				() => host.lifecycle,
				(rows, row, found) => {
					const tip = this.#tip;
					const { perWidth } = tip;
					const columns = { value: 'spread', bin, series: LANE_COLUMN, perWidth } as const;
					const share = tip.share && 'data' in rows ? shareBelow(rows, row, columns) : null;
					return withViolinShare(found, share, tip, asked.displayFields);
				}
			),
			...(grouping.ownField && {
				seriesColumn: GROUP_CHANNEL,
				markSeries: { scaleState: grouping.scale }
			})
		};
	}

	/** Each row's lane: its band, series and group (gpu/lane-code.ts); null until a result. */
	lanes: Float32Array | null = $derived.by(() => {
		if (!this.spreads) return null;
		const { lifecycle, markId } = this.#o.host;
		return toFloat32(lifecycle?.data?.getColumn(LANE_COLUMN) ?? null, `${markId}:${LANE_COLUMN}`);
	});

	/** A split violin's two groups, once its field's are known. */
	#halves = $derived.by(() => {
		const { grouping } = this;
		if (!this.splits || !grouping.categories) return null;
		const { name, host } = this.#o;
		return splitGroups({
			name,
			ids: grouping.categories,
			nullId: grouping.scale?.identity?.nullId ?? null,
			dropsNull: host.entry.nulls === 'drop'
		});
	});

	/** How many sub-bands its groups stand in: 0 for whole bands, or halves. */
	#subBandCount: number = $derived.by(() =>
		this.splits ? 0 : (this.grouping.subBands?.count ?? 0)
	);

	/**
	 * What its width means, shared by the chart's violins that mean the same: a
	 * density or a rate, on this axis, over as much of a band. Null for a total a
	 * bin, whose unit is the mark's own bins.
	 */
	#widthKey: string | null = $derived.by(() => {
		const unit = spreadUnitOf(this.value, this.#o.transforms());
		return unit && `${this.#o.axis}|${unit}|${subBandShare(this.#subBandCount)}`;
	});

	/** The scale its spread is measured on. */
	get scale(): SpreadScaleState | null {
		return this.#width.scale;
	}

	/** Where it stands in its band; null until that is known, and nothing is drawn. */
	place: SpreadPlace | null = $derived.by(() => {
		const plan = this.#plan;
		const { slot } = this.#width;
		const { grouping, splits } = this;
		if (!plan || slot < 0) return null;
		const { subBands } = grouping;
		if (grouping.active && (!subBands || grouping.blocked)) return null;
		const halves = this.#halves;
		if (splits && (!halves || halves.problem)) return null;
		return {
			slot,
			side: plan.side,
			groupScale: subBands?.scaleIndex ?? -1,
			groupCount: this.#subBandCount,
			startId: halves?.ids[0] ?? 0
		};
	});

	/** Whether its rows and their place are there; true for a mark that is none. */
	ready: boolean = $derived.by(() => !this.spreads || (!!this.lanes && !!this.place));

	/** Why its categories do not fit a lane, once they are known: such a row is drawn nowhere. */
	#lanesProblem: string | null = $derived.by(() => {
		const { host, axis, seriesSize } = this.#o;
		if (!this.spreads || !host.lifecycle?.setupComplete) return null;
		const { xScaleState, yScaleState } = host.chartContext;
		const band = (axis === 'x' ? xScaleState : yScaleState) as BandScaleState | null;
		const { grouping } = this;
		// Each, on one field too: its part of the lane is its own, and smaller.
		return (
			laneProblem('band', band?.idSpan ?? 0) ??
			laneProblem('series', seriesSize()) ??
			laneProblem('group', grouping.active ? (grouping.scale?.identity?.values.length ?? 0) : 0)
		);
	});
}
