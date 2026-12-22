<script lang="ts">
	/**
	 * MarginLabel's drawing in one cell: rendered by each cell from the overlay MarginLabel
	 * declares (charts/declarations), so it reads that cell's chart context.
	 */
	import { getContext } from 'svelte';
	import type { ChartContext, ContinuousScaleState, ScaleStateInstance } from '$lib/types';
	import type { BandScaleState } from '$lib/scales/BandScaleState.svelte';

	interface Props {
		show?: 'both' | 'x' | 'y';
		bands?: boolean;
	}

	let { show = 'both', bands = false }: Props = $props();

	const c = getContext<ChartContext>('chart');

	// A value or a screen position of 0 is valid: only null and NaN are not.
	const isValid = (v: unknown): v is number =>
		v !== null && v !== undefined && !Number.isNaN(v as number);

	// A band axis's data point is the slot under the pointer, not a category:
	// decode it through the slot table to what that slot displays.
	const formatterFor = (ss: ScaleStateInstance | null | undefined, axis: 'x' | 'y') => {
		if (!ss) return String;
		if (ss.scaleType === 'band') {
			const band = ss as BandScaleState;
			return (v: unknown) => {
				const id = band.idAtSlot(v as number);
				const category = id === null ? undefined : band.categoryAt(id);
				if (id === null || category === undefined) return '';
				return band.formatCategory(id, category, c.axisFormat?.(axis) ?? null);
			};
		}
		// In the chart axis's format (its tickFormat), as its tick labels are, and
		// to the pixel the pointer is on: finer than the ticks.
		const format = c.axisFormat?.(axis) ?? null;
		const state = ss as ContinuousScaleState;
		return (v: unknown) =>
			state.formatValue(
				v as number,
				format,
				state.pixelResolution(axis === 'x' ? c.innerWidth : c.innerHeight)
			);
	};
	const xFormatter = $derived(formatterFor(c.xScaleState, 'x'));
	const yFormatter = $derived(formatterFor(c.yScaleState, 'y'));
	// A gesture's readout takes the spot while it is up (ReadoutCell).
	const showX = $derived(
		(show === 'both' || show === 'x') &&
			(bands || c.xScaleState?.scaleType !== 'band') &&
			!c.readout?.shows(c.chartId, 'x', () => c.xScale?.domain()) &&
			!c.readout?.hushed(c.chartId, 'x')
	);
	const showY = $derived(
		(show === 'both' || show === 'y') &&
			(bands || c.yScaleState?.scaleType !== 'band') &&
			!c.readout?.shows(c.chartId, 'y', () => c.yScale?.domain()) &&
			!c.readout?.hushed(c.chartId, 'y')
	);
</script>

<!-- The hovered cell only: another cell tracks its own hover, not the pointer. -->
{#if c.pointerInCell && c.xScaleState && c.yScaleState && c.innerHeight && c.innerWidth}
	<g class="margin-label">
		{#if isValid(c.currentXScreenPoint) && isValid(c.currentXDataPoint) && showX}
			<text text-anchor="middle" x={c.currentXScreenPoint} y={-5}>
				{xFormatter(c.currentXDataPoint)}
			</text>
		{/if}
		{#if isValid(c.currentYScreenPoint) && isValid(c.currentYDataPoint) && showY}
			<text
				text-anchor="start"
				dominant-baseline="middle"
				x={c.innerWidth + 5}
				y={c.currentYScreenPoint}
			>
				{yFormatter(c.currentYDataPoint)}
			</text>
		{/if}
	</g>
{/if}

<style>
	/* Drawn over the plot and its margins, GPU axis labels included: a halo in
	   the background colour keeps the readout legible where they cross. */
	text {
		fill: var(--fjader-text-secondary, #6b7280);
		font-family: var(--fjader-font, inherit);
		font-size: 10px;
		paint-order: stroke;
		stroke: var(--fjader-bg, #ffffff);
		stroke-width: 3px;
		stroke-linejoin: round;
	}
</style>
