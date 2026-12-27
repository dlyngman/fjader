<!--
	@component
	Horizontal violins: a smooth curve for each category of `y`, across its band, of the
	values of `x`.

	```svelte
	<ViolinMarkX table="penguins" x="body_mass" y="species" fill="species" />
	```

	One half with `side="bottom"`; two groups back to back with `fill="sex" side="split"`;
	side by side with `fill="sex" group`.

	It is an AreaMarkY of `bin(x)` smoothed by a `kde()`, and takes its other props:
	`transforms={[]}` draws it unsmoothed, `x={bin('body_mass', { steps: 40 })}` in bins of
	your own. For bars in place of a curve, write a RectYMark over bins.
-->
<script lang="ts">
	import type { ComponentProps } from 'svelte';
	import AreaMarkY from '../AreaMarkY.svelte';
	import { binned, SMOOTH } from './recipes';
	import type { FieldRef } from '$lib/types';

	type AreaProps = ComponentProps<typeof AreaMarkY>;
	interface Props extends Omit<AreaProps, 'x' | 'y' | 'y1' | 'y2' | 'stack' | 'order'> {
		/** The category: a violin each. */
		y: FieldRef;
		/** The values: a column or an expression of one, put in bins unless it is a `bin()`. */
		x: FieldRef;
	}

	let { y, x, transforms = SMOOTH, ...rest }: Props = $props();

	// Kept while the column is the same: another bin() would rebuild the mark.
	const values = $derived(binned(x));
</script>

<AreaMarkY {...rest} {y} x={values} {transforms} />
