<script lang="ts">
	import type { Snippet } from 'svelte';
	import type { Track } from '$lib/layout/figure-layout';
	import { nestGroup } from './figure-state.svelte';

	/** Charts side by side in a `<Figure>`. */
	interface Props {
		/** Each child's width: a share (`2`, `'2fr'`) or fixed (`'80px'`). Default: equal. */
		widths?: readonly Track[];
		/** Between the children, px. Default: the figure's. */
		gap?: number;
		children?: Snippet;
	}
	let { widths = undefined, gap = undefined, children = undefined }: Props = $props();

	const group = nestGroup('Row', { columns: () => null, widths: () => widths, gap: () => gap });
</script>

<div class="fjader-figure-group" {@attach group?.attach}>{@render children?.()}</div>

<style>
	/* No box: the figure places every chart itself, so a chart that changes row stays mounted. */
	.fjader-figure-group {
		display: contents;
	}
</style>
