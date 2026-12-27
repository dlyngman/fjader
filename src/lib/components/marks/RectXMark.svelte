<!--
	@component
	Horizontal bars over bins or extents on `y`. With a category on `x` and `bin()` on `y`
	it is a histogram-violin, a histogram for each category across its band:

	```svelte
	<RectXMark table="penguins" x="species" y={bin('body_mass')} fill="species" />
	```

	One half with `side="right"`; two groups back to back with `fill="sex" side="split"`;
	side by side with `fill="sex" group`.
-->
<script lang="ts">
	import { MarkHost } from './lifecycle/mark-host.svelte';
	import { axisRectMark } from './axis-rect-mark.svelte';
	import { generateMarkId } from './utils';
	import type { SideOnX } from './utils/band-spread';
	import type { FitDomainProp } from './utils/fit-domain';
	import type { MarkParamSurface } from '$lib/lod/param-types';
	import type { BinStat } from '$lib/transforms';
	import type { ChannelRef, FieldRef, ScaleType, BaseMarkProps, RectOffsetProps } from '$lib/types';

	interface Props extends BaseMarkProps, RectOffsetProps {
		x?: FieldRef;
		x1?: number | FieldRef;
		x2?: FieldRef;
		y?: ChannelRef | null;
		y1?: ChannelRef | null;
		y2?: ChannelRef | null;
		fill?: FieldRef | null;
		/**
		 * Whether rows at one place stack (the default). `false`: each is drawn
		 * from zero, over the ones before it. A stack written in `transforms`
		 * always runs.
		 */
		stack?: boolean;
		/**
		 * How wide a histogram-violin is at each bin: a count unless this names another
		 * measure. The widest fills its band. Its tooltip says how
		 * much of the shape lies below the bin: `percentile`, or `share below` for a
		 * `sum()`; `tip` can ask for the `density` (or `rate`) drawn too.
		 */
		spread?: FieldRef;
		/**
		 * Where it is drawn in its band: `'both'` ways from the middle (the
		 * default), one half (`'left'`, `'right'`), or `'split'`: two groups back to
		 * back, by `group`'s field, else the fill's. More than two are refused, NULL
		 * counted (`nulls="drop"`).
		 */
		side?: SideOnX;
		/** Side by side in the band, by the fill's field (`true`) or another. */
		group?: boolean | FieldRef;
		/** Default 1; 0.5 where a histogram-violin's series overlap. */
		opacity?: number;
		preferredYScaleType?: ScaleType | null;
		fitDomain?: FitDomainProp;
		/**
		 * What the bins show: `count` (the value as aggregated, the default),
		 * `rate` (per unit of the binned axis) or `density` (area 1). Needs a
		 * `count()` or `sum()` over bins.
		 */
		stat?: BinStat;
		/**
		 * A density's total: the facet's (true, the default) or each series' own,
		 * which a histogram-violin's shapes have by default.
		 */
		common?: boolean;
		onMarkLOD?: (surface: MarkParamSurface | null) => void;
	}

	let {
		table,
		selection = undefined,
		selectionResponse = undefined,
		nulls = undefined,
		holdsEntrance = undefined,
		x,
		x1: x1Prop,
		x2: x2Prop,
		y = null,
		y1: y1Prop = null,
		y2: y2Prop = null,
		fill = null,
		stack = undefined,
		spread = undefined,
		side = undefined,
		group = undefined,
		scheme,
		opacity = undefined,
		limit,
		preferredYScaleType = null,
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

	const markId = _markId ?? generateMarkId('rectx');
	// Contexts, the ChartConfig entry, presence, and teardown (MarkHost).
	const host = new MarkHost({
		markId,
		markType: 'rectx',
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
			spread: () => spread,
			side: () => side,
			group: () => group,
			scheme: () => scheme,
			opacity: () => opacity,
			transforms: () => transforms,
			selection: () => selection,
			selectionResponse: () => selectionResponse,
			nulls: () => nulls,
			holdsEntrance: () => holdsEntrance,
			limit: () => limit,
			preferredYScaleType: () => preferredYScaleType,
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
	// The rects, either way round (axis-rect-mark.svelte.ts): this one's values run along x.
	axisRectMark(host, {
		axis: 'x',
		name: 'RectXMark',
		extent: () => host.entry.y as ChannelRef | null | undefined,
		extentLo: () => host.entry.y1 as ChannelRef | null | undefined,
		extentHi: () => host.entry.y2 as ChannelRef | null | undefined,
		value: () => host.entry.x as FieldRef | undefined,
		lo: () => host.entry.x1 as number | FieldRef | undefined,
		hi: () => host.entry.x2 as FieldRef | undefined,
		onMarkLOD: () => onMarkLOD
	});
</script>
