<script lang="ts">
	import { declareOverlay } from '$lib/components/charts/declarations.svelte';
	import MarginLabelCell from './MarginLabelCell.svelte';

	/**
	 * The pointer's values, in the margins: x above the plot, y to its right.
	 * A declaration: each cell draws it in its unclipped margins
	 * (MarginLabelCell), over the plot and the axes, from its own hover point.
	 */
	interface Props {
		show?: 'both' | 'x' | 'y';
		/**
		 * Label a band axis too. Off by default: the axis already names the band
		 * under the pointer, right next to where the label would go.
		 */
		bands?: boolean;
	}

	let { show = 'both', bands = false }: Props = $props();

	declareOverlay(cell, {
		slot: 'margins',
		what: 'margin-label',
		get show() {
			return show;
		}
	});
</script>

{#snippet cell()}
	<MarginLabelCell {show} {bands} />
{/snippet}
