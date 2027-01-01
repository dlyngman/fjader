<script lang="ts">
	/**
	 * Crosshair's drawing in one cell: rendered by each cell from the overlay Crosshair
	 * declares (charts/declarations), so it reads that cell's chart context.
	 *
	 * Continuous axes only. On a band axis a line marks nothing the bars do not
	 * already show: the position inside a band means nothing.
	 */
	import { getContext } from 'svelte';
	import type { ChartContext } from '$lib/types';

	interface Props {
		show?: 'both' | 'x' | 'y';
		/** An axis whose line is drawn too, only in the cell the pointer is in and not in those sharing its scale. */
		own?: 'x' | 'y' | null;
	}

	let { show = 'both', own = null }: Props = $props();

	const c = getContext<ChartContext>('chart');

	const shows = (axis: 'x' | 'y') =>
		show === 'both' || show === axis || (own === axis && !!c.pointerInCell);
	const showX = $derived(shows('x') && c.xScaleState?.scaleType !== 'band');
	const showY = $derived(shows('y') && c.yScaleState?.scaleType !== 'band');

	const isValid = (val: unknown): val is number =>
		val !== null && val !== undefined && !isNaN(val as number);
</script>

{#if c.xScaleState && c.yScaleState && c.innerHeight && c.innerWidth}
	<g class="crosshair">
		{#if showX && isValid(c.currentXScreenPoint)}
			<line x1={c.currentXScreenPoint} y1={c.innerHeight} x2={c.currentXScreenPoint} y2={0} />
		{/if}
		{#if showY && isValid(c.currentYScreenPoint)}
			<line x1={0} y1={c.currentYScreenPoint} x2={c.innerWidth} y2={c.currentYScreenPoint} />
		{/if}
	</g>
{/if}

<style>
	line {
		stroke: var(--fjader-text-muted, #d1d5db);
	}
</style>
