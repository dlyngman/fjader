<script lang="ts">
	import type { Snippet } from 'svelte';
	import type { Track } from '$lib/layout/figure-layout';
	import { nestGroup } from './figure-state.svelte';

	/** Charts on top of each other in a `<Figure>`, beside others in a `<Row>`. */
	interface Props {
		/** Each child's height: a share (`2`, `'2fr'`) or fixed (`'80px'`). Default: equal. */
		heights?: readonly Track[];
		/** Between the children, px. Default: the figure's. */
		gap?: number;
		children?: Snippet;
	}
	let { heights = undefined, gap = undefined, children = undefined }: Props = $props();

	const group = nestGroup('Col', { columns: () => 1, heights: () => heights, gap: () => gap });
</script>

<div class="fjader-figure-group" {@attach group?.attach}>{@render children?.()}</div>

<style>
	/* No box: see Row. */
	.fjader-figure-group {
		display: contents;
	}
</style>
