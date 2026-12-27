<!--
	@component
	An area whose value is on `y`. With a category on `y` and `bin()` on `x` it is
	a violin, a curve for each category across its band:

	```svelte
	<AreaMarkY table="penguins" x={bin('body_mass')} y="species" fill="species" transforms={[kde()]} />
	```

	One half with `side="bottom"`; two groups back to back with `fill="sex" side="split"`;
	side by side with `fill="sex" group`.
-->
<script lang="ts">
	import { MarkHost } from './lifecycle/mark-host.svelte';
	import { areaMark } from './area-mark.svelte';
	import { generateMarkId } from './utils';
	import type { SideOnY } from './utils/band-spread';
	import type {
		FieldRef,
		BaseMarkProps,
		ContinuousScaleTypeProps,
		ConnectedTopologyProps
	} from '$lib/types';

	interface Props extends BaseMarkProps, ContinuousScaleTypeProps, ConnectedTopologyProps {
		x: FieldRef;
		y: FieldRef;
		y1?: number | FieldRef;
		y2?: FieldRef;
		fill?: FieldRef | null;
		/**
		 * Whether series stack. Default: they do, except after a `kde()`, whose
		 * curves overlay from zero. `false`: overlay them; `true`: stack them
		 * after a `kde()` too. A stack written in `transforms` always runs.
		 */
		stack?: boolean;
		/**
		 * How wide a violin is at each bin: a count unless this names another
		 * measure. The widest fills its band, and settles after a filter. Its tooltip says how
		 * much of the curve lies below the bin: `percentile`, or `share below` for a
		 * `sum()`; `tip` can ask for the `density` (or `rate`) drawn too.
		 */
		spread?: FieldRef;
		/**
		 * Where it is drawn in its band: `'both'` ways from the middle (the
		 * default), one half (`'top'`, `'bottom'`), or `'split'`: two groups back to
		 * back, by `group`'s field, else the fill's. More than two are refused, NULL
		 * counted (`nulls="drop"`).
		 */
		side?: SideOnY;
		/**
		 * A violin's curves side by side in their band, by the fill's field (`true`)
		 * or another, where grouped bars and boxes have theirs. Series of another
		 * fill overlay within each.
		 */
		group?: boolean | FieldRef;
		/** Default 0.5, and 1 where the series stack. */
		fillOpacity?: number;
		stroke?: string | null;
		dotRadius?: number;
		autoDots?: boolean;
		/** The outline's width in pixels: default 0, none; 1.5 on a violin. */
		strokeWidth?: number;
	}

	let {
		table,
		selection = undefined,
		selectionResponse = undefined,
		nulls = undefined,
		holdsEntrance = undefined,
		x,
		y,
		y1: y1Prop,
		y2: y2Prop,
		fill = null,
		stack = undefined,
		spread = undefined,
		side = undefined,
		group = undefined,
		by = null,
		order = undefined,
		scheme,
		curve = 'linear',
		fillOpacity = undefined,
		stroke = null,
		dotRadius = 0,
		autoDots = false,
		strokeWidth = undefined,
		limit,
		preferredXScaleType = null,
		preferredYScaleType = null,
		transforms = [],
		sort = null,
		domain = null,
		tooltip = true,
		tooltipProximity,
		tip = undefined,
		fitDomain = undefined,
		hidden = false,
		_markId = undefined
	}: Props = $props();

	const markId = _markId ?? generateMarkId('areay');
	// Contexts, the ChartConfig entry, presence, and teardown (MarkHost).
	const host = new MarkHost({
		markId,
		markType: 'areay',
		props: {
			table: () => table,
			x: () => x,
			y: () => y,
			y1: () => y1Prop,
			y2: () => y2Prop,
			fill: () => fill,
			stack: () => stack,
			spread: () => spread,
			side: () => side,
			group: () => group,
			by: () => by,
			order: () => order,
			scheme: () => scheme,
			curve: () => curve,
			fillOpacity: () => fillOpacity,
			stroke: () => stroke,
			dotRadius: () => dotRadius,
			autoDots: () => autoDots,
			strokeWidth: () => strokeWidth,
			transforms: () => transforms,
			selection: () => selection,
			selectionResponse: () => selectionResponse,
			nulls: () => nulls,
			holdsEntrance: () => holdsEntrance,
			limit: () => limit,
			preferredXScaleType: () => preferredXScaleType,
			preferredYScaleType: () => preferredYScaleType,
			sort: () => sort,
			domain: () => domain,
			tooltip: () => tooltip,
			tooltipProximity: () => tooltipProximity,
			tip: () => tip,
			fitDomain: () => fitDomain,
			hidden: () => hidden
		}
	});
	// The area, either way round (area-mark.svelte.ts): this one's values run along y.
	areaMark(host, {
		axis: 'y',
		dim: () => host.entry.x as FieldRef,
		value: () => host.entry.y as FieldRef,
		lo: () => host.entry.y1 as number | FieldRef | undefined,
		hi: () => host.entry.y2 as FieldRef | undefined
	});
</script>
