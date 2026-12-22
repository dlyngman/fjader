<script lang="ts">
	import { MarkHost } from './lifecycle/mark-host.svelte';
	import { axisRectMark } from './axis-rect-mark.svelte';
	import { generateMarkId } from './utils';
	import type { FitDomainProp } from './utils/fit-domain';
	import type { MarkParamSurface } from '$lib/lod/param-types';
	import type { BinStat } from '$lib/transforms';
	import type { ChannelRef, FieldRef, ScaleType, BaseMarkProps, RectOffsetProps } from '$lib/types';

	interface Props extends BaseMarkProps, RectOffsetProps {
		x?: ChannelRef | null;
		x1?: ChannelRef | null;
		x2?: ChannelRef | null;
		y?: FieldRef;
		y1?: number | FieldRef;
		y2?: FieldRef;
		fill?: FieldRef | null;
		/**
		 * Whether rows at one place stack (the default). `false`: each is drawn
		 * from zero, over the ones before it. A stack written in `transforms`
		 * always runs.
		 */
		stack?: boolean;
		opacity?: number;
		preferredXScaleType?: ScaleType | null;
		fitDomain?: FitDomainProp;
		/**
		 * What the bins show: `count` (the value as aggregated, the default),
		 * `rate` (per unit of the binned axis) or `density` (area 1). Needs a
		 * `count()` or `sum()` over bins.
		 */
		stat?: BinStat;
		/** A density's total: the facet's (true, the default) or each series' own. */
		common?: boolean;
		onMarkLOD?: (surface: MarkParamSurface | null) => void;
	}

	let {
		table,
		selection = undefined,
		selectionResponse = undefined,
		nulls = undefined,
		holdsEntrance = undefined,
		x = null,
		x1: x1Prop = null,
		x2: x2Prop = null,
		y,
		y1: y1Prop,
		y2: y2Prop,
		fill = null,
		stack = undefined,
		scheme,
		opacity = 1,
		limit,
		preferredXScaleType = null,
		transforms = [],
		fitDomain = undefined,
		stat = undefined,
		common = undefined,
		inset = 0.5,
		dx = 0,
		dy = 0,
		sort = null,
		domain = null,
		tooltip = true,
		tip = undefined,
		onMarkLOD = undefined,
		hidden = false,
		_markId = undefined
	}: Props = $props();

	const markId = _markId ?? generateMarkId('recty');
	// Contexts, the ChartConfig entry, presence, and teardown (MarkHost).
	const host = new MarkHost({
		markId,
		markType: 'recty',
		props: {
			table: () => table,
			x: () => x,
			x1: () => x1Prop,
			x2: () => x2Prop,
			y: () => y,
			y1: () => y1Prop,
			y2: () => y2Prop,
			fill: () => fill,
			stack: () => stack,
			scheme: () => scheme,
			opacity: () => opacity,
			transforms: () => transforms,
			selection: () => selection,
			selectionResponse: () => selectionResponse,
			nulls: () => nulls,
			holdsEntrance: () => holdsEntrance,
			limit: () => limit,
			preferredXScaleType: () => preferredXScaleType,
			fitDomain: () => fitDomain,
			stat: () => stat,
			common: () => common,
			inset: () => inset,
			dx: () => dx,
			dy: () => dy,
			sort: () => sort,
			domain: () => domain,
			tooltip: () => tooltip,
			tip: () => tip,
			hidden: () => hidden
		}
	});
	// The rects, either way round (axis-rect-mark.svelte.ts): this one's values run along y.
	axisRectMark(host, {
		axis: 'y',
		name: 'RectYMark',
		extent: () => host.entry.x as ChannelRef | null | undefined,
		extentLo: () => host.entry.x1 as ChannelRef | null | undefined,
		extentHi: () => host.entry.x2 as ChannelRef | null | undefined,
		value: () => host.entry.y as FieldRef | undefined,
		lo: () => host.entry.y1 as number | FieldRef | undefined,
		hi: () => host.entry.y2 as FieldRef | undefined,
		onMarkLOD: () => onMarkLOD
	});
</script>
