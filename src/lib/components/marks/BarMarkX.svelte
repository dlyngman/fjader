<script lang="ts">
	import type { Snippet } from 'svelte';
	import { MarkHost } from './lifecycle/mark-host.svelte';
	import { barMark } from './bar-mark.svelte';
	import { generateMarkId } from './utils';
	import type { FieldRef, BaseMarkProps, BandScaleProps, RectOffsetProps } from '$lib/types';

	interface Props extends BaseMarkProps, BandScaleProps, RectOffsetProps {
		/** The bar's length, from zero; not with `x1` and `x2`. */
		x?: FieldRef;
		/**
		 * The bar's start; with x2, explicit ends instead of a length from zero.
		 * Both date columns draw a timeline on a time axis; a date at one end only
		 * is refused. An expression end is linear, dates or not.
		 */
		x1?: number | FieldRef;
		/** The bar's end; see `x1`. */
		x2?: FieldRef;
		y: FieldRef;
		fill?: FieldRef | null;
		/**
		 * Bars side by side in their band instead of stacked: `group` by the field
		 * of `fill`, or `group="year"` by another, the fill then stacked within
		 * each. Every category keeps its place whatever the filter.
		 */
		group?: boolean | FieldRef;
		/**
		 * Whether rows at one place stack (the default). `false`: each is drawn
		 * from zero, over the ones before it. A stack written in `transforms`
		 * always runs.
		 */
		stack?: boolean;
		opacity?: number;
		/** What attaches to the bars: `<Labels>`. */
		children?: Snippet;
	}

	let {
		table,
		selection = undefined,
		selectionResponse = undefined,
		nulls = undefined,
		holdsEntrance = undefined,
		contributeDomain = undefined,
		children,
		x,
		x1: x1Prop,
		x2: x2Prop,
		y,
		fill = null,
		group = false,
		stack = undefined,
		scheme,
		opacity = 1,
		limit,
		transforms = [],
		padding,
		paddingInner,
		paddingOuter,
		inset = 0,
		dx = 0,
		dy = 0,
		sort = null,
		domain = null,
		tooltip = true,
		tip = undefined,
		fitDomain = undefined,
		hidden = false,
		_markId = undefined
	}: Props = $props();

	const markId = _markId ?? generateMarkId('barx');
	// Contexts, the ChartConfig entry, presence, and teardown (MarkHost).
	const host = new MarkHost({
		markId,
		markType: 'barx',
		props: {
			table: () => table,
			x: () => x,
			x1: () => x1Prop,
			x2: () => x2Prop,
			y: () => y,
			fill: () => fill,
			group: () => group,
			stack: () => stack,
			scheme: () => scheme,
			opacity: () => opacity,
			transforms: () => transforms,
			selection: () => selection,
			selectionResponse: () => selectionResponse,
			nulls: () => nulls,
			holdsEntrance: () => holdsEntrance,
			contributeDomain: () => contributeDomain,
			limit: () => limit,
			padding: () => padding,
			paddingInner: () => paddingInner,
			paddingOuter: () => paddingOuter,
			inset: () => inset,
			dx: () => dx,
			dy: () => dy,
			sort: () => sort,
			domain: () => domain,
			tooltip: () => tooltip,
			tip: () => tip,
			fitDomain: () => fitDomain,
			hidden: () => hidden
		}
	});
	// The bars, either way round (bar-mark.svelte.ts): this one's lengths run along x.
	barMark(host, {
		axis: 'x',
		name: 'BarMarkX',
		band: () => host.entry.y as FieldRef,
		value: () => host.entry.x as FieldRef,
		lo: () => host.entry.x1 as number | FieldRef | undefined,
		hi: () => host.entry.x2 as FieldRef | undefined
	});
</script>

<!-- Outside the data gate: a label's own column changes the query, which
     remounts the renderer above; labels must not unmount with it. -->
{@render children?.()}
