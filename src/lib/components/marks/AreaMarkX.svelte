<script lang="ts">
	import { MarkHost } from './lifecycle/mark-host.svelte';
	import { areaMark } from './area-mark.svelte';
	import { generateMarkId } from './utils';
	import type {
		FieldRef,
		BaseMarkProps,
		ContinuousScaleTypeProps,
		ConnectedTopologyProps
	} from '$lib/types';

	interface Props extends BaseMarkProps, ContinuousScaleTypeProps, ConnectedTopologyProps {
		y: FieldRef;
		x: FieldRef;
		x1?: number | FieldRef;
		x2?: FieldRef;
		fill?: FieldRef | null;
		/**
		 * Whether series stack. Default: they do, except after a `kde()`, whose
		 * curves overlay from zero. `false`: overlay them; `true`: stack them
		 * after a `kde()` too. A stack written in `transforms` always runs.
		 */
		stack?: boolean;
		/**
		 * With a category on `x` and `bin()` on `y`: a violin, a curve for each
		 * category across its band, usually with `transforms={[kde()]}`. How wide
		 * it is at each bin: a count unless this names another measure. The widest
		 * fills its band, and settles after a filter. Its tooltip says how much of
		 * the curve lies below the bin: `percentile`, or `share below` for a `sum()`;
		 * `tip` can ask for the `density` (or `rate`) drawn too.
		 */
		spread?: FieldRef;
		/**
		 * Drawn both ways from the middle of its band: the default for a violin; not
		 * with `side`. `'split'`: two groups back to back, by `group`'s field, else
		 * the fill's. More than two are refused, NULL counted (`nulls="drop"`).
		 */
		mirror?: boolean | 'split';
		/** One half of a violin: on this side of the middle of its band. */
		side?: 'left' | 'right';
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
		y,
		x,
		x1: x1Prop,
		x2: x2Prop,
		fill = null,
		stack = undefined,
		spread = undefined,
		mirror = undefined,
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

	const markId = _markId ?? generateMarkId('areax');
	// Contexts, the ChartConfig entry, presence, and teardown (MarkHost).
	const host = new MarkHost({
		markId,
		markType: 'areax',
		props: {
			table: () => table,
			y: () => y,
			x: () => x,
			x1: () => x1Prop,
			x2: () => x2Prop,
			fill: () => fill,
			stack: () => stack,
			spread: () => spread,
			mirror: () => mirror,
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
	// The area, either way round (area-mark.svelte.ts): this one's values run along x.
	areaMark(host, {
		axis: 'x',
		dim: () => host.entry.y as FieldRef,
		value: () => host.entry.x as FieldRef,
		lo: () => host.entry.x1 as number | FieldRef | undefined,
		hi: () => host.entry.x2 as FieldRef | undefined
	});
</script>
