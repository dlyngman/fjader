<script lang="ts">
	import type { LegendProps } from '$lib/components/charts/declarations.svelte';
	import OrdinalColorLegend from './OrdinalColorLegend.svelte';
	import ContinuousColorLegend from './ContinuousColorLegend.svelte';

	/**
	 * A colour legend drawn from plain values: swatches for a categorical scale, a
	 * ramp for a continuous one, nothing until the scale is ready. What `<Legend>`
	 * draws in its chart, and a `<Figure>` for several.
	 */
	let {
		scaleState,
		selection = undefined,
		field,
		title = null,
		columns = null,
		swatchSize = 15,
		swatchRadius = 0,
		className = '',
		orientation = 'horizontal'
	}: LegendProps = $props();
</script>

{#if scaleState?.ready && scaleState.isOrdinal}
	<OrdinalColorLegend
		{scaleState}
		{selection}
		{field}
		{title}
		{columns}
		{swatchSize}
		{swatchRadius}
		{className}
		{orientation}
	/>
{:else if scaleState?.ready && scaleState.isContinuous}
	<ContinuousColorLegend
		{scaleState}
		{selection}
		title={title ?? field ?? ''}
		{orientation}
		{className}
	/>
{/if}
