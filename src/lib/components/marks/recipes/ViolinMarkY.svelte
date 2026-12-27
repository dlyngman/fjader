<!--
	@component
	Vertical violins: a smooth curve for each category of `x`, across its band, of the
	values of `y`.

	```svelte
	<ViolinMarkY table="penguins" x="species" y="body_mass" fill="species" />
	```

	One half with `side="right"`; two groups back to back with `fill="sex" side="split"`;
	side by side with `fill="sex" group`.

	It is an AreaMarkX of `bin(y)` smoothed by a `kde()`, and takes its other props:
	`transforms={[]}` draws it unsmoothed, `y={bin('body_mass', { steps: 40 })}` in bins of
	your own. For bars in place of a curve, write a RectXMark over bins.
-->
<script lang="ts">
	import type { ComponentProps } from 'svelte';
	import AreaMarkX from '../AreaMarkX.svelte';
	import { binned, SMOOTH } from './recipes';
	import type { FieldRef } from '$lib/types';

	type AreaProps = ComponentProps<typeof AreaMarkX>;
	interface Props extends Omit<AreaProps, 'x' | 'y' | 'x1' | 'x2' | 'stack' | 'order'> {
		/** The category: a violin each. */
		x: FieldRef;
		/** The values: a column or an expression of one, put in bins unless it is a `bin()`. */
		y: FieldRef;
	}

	let { x, y, transforms = SMOOTH, ...rest }: Props = $props();

	// Kept while the column is the same: another bin() would rebuild the mark.
	const values = $derived(binned(y));
</script>

<AreaMarkX {...rest} {x} y={values} {transforms} />
