<script lang="ts">
	/**
	 * MarginLabel's drawing in one cell: rendered by each cell from the overlay MarginLabel
	 * declares (charts/declarations), so it reads that cell's chart context. And by a
	 * figure (`shared`) in the one chart that says an axis's value for all sharing it.
	 */
	import { getContext } from 'svelte';
	import type { ChartContext, ContinuousScaleState, ScaleStateInstance } from '$lib/types';
	import type { BandScaleState } from '$lib/scales/BandScaleState.svelte';
	import {
		DECLARATION_REGISTRY,
		type DeclarationRegistry
	} from '$lib/components/charts/declarations.svelte';
	import { textWidth } from './axis-title';

	interface Props {
		show?: 'both' | 'x' | 'y';
		bands?: boolean;
		/** The figure's: drawn wherever the pointer is on the axis, in this chart or another. */
		shared?: boolean;
	}

	let { show = 'both', bands = false, shared = false }: Props = $props();

	const c = getContext<ChartContext>('chart');
	const registry = getContext<DeclarationRegistry | undefined>(DECLARATION_REGISTRY);
	/** The figure says it, above or beside another chart: not a second time here. */
	const elsewhere = (axis: 'x' | 'y') => !shared && !!registry?.figureSaysValue(axis);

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
			!elsewhere('x') &&
			(bands || c.xScaleState?.scaleType !== 'band') &&
			!c.readout?.shows(c.chartId, 'x', () => c.xScale?.domain()) &&
			!c.readout?.hushed(c.chartId, 'x')
	);
	const showY = $derived(
		(show === 'both' || show === 'y') &&
			!elsewhere('y') &&
			(bands || c.yScaleState?.scaleType !== 'band') &&
			!c.readout?.shows(c.chartId, 'y', () => c.yScale?.domain()) &&
			!c.readout?.hushed(c.chartId, 'y')
	);

	/** On the plot: a value shared with a chart that shows more of the axis may be off this one's. */
	const onPlot = (at: number, size: number) => at >= 0 && at <= size;

	const xText = $derived(
		showX && isValid(c.currentXScreenPoint) && isValid(c.currentXDataPoint)
			? xFormatter(c.currentXDataPoint)
			: null
	);
	const yText = $derived(
		showY && isValid(c.currentYScreenPoint) && isValid(c.currentYDataPoint)
			? yFormatter(c.currentYDataPoint)
			: null
	);
	/** Between the plot's edge and a text beside it, px. */
	const GAP = 5;
	/** Beside the plot, or within its right edge where the margin is too narrow for it (a date). */
	const yBeside = $derived(yText === null || textWidth(yText) + GAP + 2 <= c.margin.right);
	/** Over the pointer, or as near as leaves it whole on the canvas, where a margin is under half of it. */
	const xAt = $derived.by(() => {
		if (xText === null) return 0;
		const half = textWidth(xText) / 2 + 2;
		const least = half - c.margin.left;
		return Math.max(least, Math.min(c.currentXScreenPoint!, c.innerWidth + c.margin.right - half));
	});
</script>

<!-- The hovered cell only, but for a figure's: another cell tracks its own hover, not the pointer. -->
{#if (shared || c.pointerInCell) && c.xScaleState && c.yScaleState && c.innerHeight && c.innerWidth}
	<g class="margin-label">
		{#if xText !== null && onPlot(c.currentXScreenPoint!, c.innerWidth)}
			<text text-anchor="middle" x={xAt} y={-5}>
				{xText}
			</text>
		{/if}
		{#if yText !== null && onPlot(c.currentYScreenPoint!, c.innerHeight)}
			<text
				text-anchor={yBeside ? 'start' : 'end'}
				dominant-baseline="middle"
				x={c.innerWidth + (yBeside ? GAP : -GAP)}
				y={c.currentYScreenPoint}
			>
				{yText}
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
