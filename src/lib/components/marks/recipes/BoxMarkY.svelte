<!--
	@component
	Vertical box plots: for each category of `x`, a box from the first quartile of `y`
	to the third, a line at its median, and whiskers to its smallest and largest value.

	```svelte
	<BoxMarkY table="penguins" x="species" y="body_mass" fill="species" />
	```

	A box a sex in each band with `fill="sex" group`.

	It is three marks: a RuleMarkX, a BarMarkY and a TickMarkY. Write those for other
	whiskers, a median in another colour, a sort, or a tooltip of your own.
-->
<script lang="ts">
	import BarMarkY from '../BarMarkY.svelte';
	import RuleMarkX from '../RuleMarkX.svelte';
	import TickMarkY from '../TickMarkY.svelte';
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
		x: FieldRef;
		/** The values: a column, or an expression of one. */
		y: FieldRef;
		/** The box's colour and its whiskers'. */
		fill?: FieldRef | null;
		scheme?: BaseMarkProps['scheme'];
		/** Side by side in the band, by the fill's field (`true`) or another. */
		group?: boolean | FieldRef;
		/** The box's. */
		opacity?: number;
	}

	let {
		x,
		y,
		fill = null,
		scheme = undefined,
		group = false,
		opacity = 1,
		padding = undefined,
		paddingInner = undefined,
		paddingOuter = undefined,
		...shared
	}: Props = $props();

	const stats = $derived(boxStats(y));
</script>

<RuleMarkX {...shared} {x} y1={stats.min} y2={stats.max} stroke={fill} {scheme} {group} />
<BarMarkY
	{...shared}
	{x}
	y1={stats.q1}
	y2={stats.q3}
	{fill}
	{scheme}
	{group}
	{opacity}
	{padding}
	{paddingInner}
	{paddingOuter}
/>
<TickMarkY
	{...shared}
	{x}
	y={stats.median}
	stroke={MEDIAN_COLOR}
	group={medianGroup(group, fill)}
/>
