<!--
	@component
	Horizontal box plots: for each category of `y`, a box from the first quartile of `x`
	to the third, a line at its median, and whiskers to its smallest and largest value.

	```svelte
	<BoxMarkX table="penguins" x="body_mass" y="species" fill="species" />
	```

	A box a sex in each band with `fill="sex" group`.

	It is three marks: a RuleMarkY, a BarMarkX and a TickMarkX. Write those for other
	whiskers, a median in another colour, a sort, or a tooltip of your own.
-->
<script lang="ts">
	import BarMarkX from '../BarMarkX.svelte';
	import RuleMarkY from '../RuleMarkY.svelte';
	import TickMarkX from '../TickMarkX.svelte';
	import { boxStats, MEDIAN_COLOR, medianGroup } from './recipes';
	import type { BandScaleProps, BaseMarkProps, FieldRef } from '$lib/types';

	/** What each of the three takes. */
	type Shared = Pick<
		BaseMarkProps,
		| 'table'
		| 'selection'
		| 'selectionResponse'
		| 'nulls'
		| 'holdsEntrance'
		| 'transforms'
		| 'domain'
		| 'tooltip'
		| 'hidden'
	>;
	interface Props extends Shared, BandScaleProps {
		/** The category: a box each. */
		y: FieldRef;
		/** The values: a column, or an expression of one. */
		x: FieldRef;
		/** The box's colour and its whiskers'. */
		fill?: FieldRef | null;
		scheme?: BaseMarkProps['scheme'];
		/** Side by side in the band, by the fill's field (`true`) or another. */
		group?: boolean | FieldRef;
		/** The box's. */
		opacity?: number;
	}

	let {
		y,
		x,
		fill = null,
		scheme = undefined,
		group = false,
		opacity = 1,
		padding = undefined,
		paddingInner = undefined,
		paddingOuter = undefined,
		...shared
	}: Props = $props();

	const stats = $derived(boxStats(x));
</script>

<RuleMarkY {...shared} {y} x1={stats.min} x2={stats.max} stroke={fill} {scheme} {group} />
<BarMarkX
	{...shared}
	{y}
	x1={stats.q1}
	x2={stats.q3}
	{fill}
	{scheme}
	{group}
	{opacity}
	{padding}
	{paddingInner}
	{paddingOuter}
/>
<TickMarkX
	{...shared}
	{y}
	x={stats.median}
	stroke={MEDIAN_COLOR}
	group={medianGroup(group, fill)}
/>
