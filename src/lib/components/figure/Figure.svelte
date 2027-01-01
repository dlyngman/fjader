<script lang="ts">
	import { setContext, type Snippet } from 'svelte';
	import type { Track } from '$lib/layout/figure-layout';
	import LegendView from '../guides/legend/LegendView.svelte';
	import { FIGURE_GROUP, FigureState } from './figure-state.svelte';
	import type { FigureLegend } from './figure-legends';

	/**
	 * Several charts laid out as one, their plots lined up: on top of each other,
	 * or in a grid (`columns`), with `<Row>` and `<Col>` for anything else. Its
	 * children are charts, rows and columns, in the order they are written.
	 */
	interface Props {
		/** Charts a row, filled row by row. Default 1. */
		columns?: number;
		/** Each column's width: a share (`2`, `'2fr'`) or fixed (`'80px'`). Default: equal. */
		widths?: readonly Track[];
		/** Each row's height, as `widths`. Default: by the rows of charts in it. */
		heights?: readonly Track[];
		/**
		 * The whole figure's height, title and caption with it: pixels, or any CSS
		 * length (`'100%'`). Default: 250 px a row of charts, which `heights` in
		 * shares divide between them.
		 */
		height?: number | string | null;
		/** Between charts, px. Default 8. */
		gap?: number;
		/**
		 * `'outer'` (default): an axis is drawn once where charts on one scale, in one
		 * format, are on top of each other (x, under the last) or side by side (y, at
		 * the first). `'all'`: every chart draws its own.
		 */
		axes?: 'outer' | 'all';
		/**
		 * The pointer's lines in charts that share an axis (default), continuous axes
		 * only: the shared axis's in every chart on it, the chart's other one in the
		 * chart the pointer is in. And the shared axis's value once, opposite the
		 * axis: above a stack, at the right of a row. A chart's own `<Crosshair>` is
		 * drawn instead of the lines; its `<MarginLabel>` says only what the figure
		 * does not.
		 */
		crosshair?: boolean;
		/**
		 * One legend for the charts that colour by one scale (default), where any of
		 * them has a `<Legend>`: under the title, or at the right where that legend
		 * says so. A scale one chart colours by keeps its legend at that chart.
		 * `false`: every chart draws its own.
		 */
		legend?: boolean;
		title?: string | null;
		caption?: string | null;
		children?: Snippet;
	}
	let {
		columns = 1,
		widths = undefined,
		heights = undefined,
		height = null,
		gap = undefined,
		axes = 'outer',
		crosshair = true,
		legend = true,
		title = null,
		caption = null,
		children = undefined
	}: Props = $props();

	const figure = new FigureState(
		{
			columns: () => columns,
			widths: () => widths,
			heights: () => heights,
			gap: () => gap
		},
		{ axes: () => axes, crosshair: () => crosshair, legend: () => legend }
	);
	setContext(FIGURE_GROUP, figure.root);

	const topLegends = $derived(figure.legends.filter((l) => l.position === 'top'));
	const rightLegends = $derived(figure.legends.filter((l) => l.position === 'right'));
</script>

<!-- From plain values, not a chart's own <Legend>: that one goes with its chart
     when there is no room for it, and is drawn in a chart's context. Keyed: a
     legend registers its toggle once, for its field and selection. -->
{#snippet drawn(legends: readonly FigureLegend[])}
	{#each legends as { key, view } (key)}
		<LegendView {...view} />
	{/each}
{/snippet}

<!-- Not a <figure>: pages style that element (open-props centres what is in it,
     which left the charts' box no width). -->
<div
	class="fjader-figure"
	role="figure"
	aria-label={title}
	style:height={typeof height === 'number' ? `${height}px` : height}
	data-fjader-figure
>
	{#if title}<div class="title">{title}</div>{/if}
	{#if topLegends.length > 0}
		<div class="legends top">{@render drawn(topLegends)}</div>
	{/if}
	<div class="body" style:height={height === null ? `${figure.naturalHeight}px` : null}>
		<div
			class="charts"
			bind:clientWidth={figure.width}
			bind:clientHeight={figure.height}
			{@attach figure.root.attach}
		>
			{@render children?.()}
		</div>
		{#if rightLegends.length > 0}
			<div class="legends right">{@render drawn(rightLegends)}</div>
		{/if}
	</div>
	{#if caption}<div class="caption">{caption}</div>{/if}
</div>

<style>
	.fjader-figure {
		display: flex;
		flex-direction: column;
		box-sizing: border-box;
		margin: 0;
		width: 100%;
		min-width: 0;
		font-family: var(--fjader-font, inherit);
	}

	.body {
		display: flex;
		flex: 1 1 auto;
		min-height: 0;
	}

	/* What the charts are placed in, absolutely. */
	.charts {
		position: relative;
		flex: 1 1 0;
		min-width: 0;
		min-height: 0;
	}

	.legends {
		display: flex;
		flex: 0 0 auto;
		gap: 8px 24px;
		min-width: 0;
	}

	/* A title's line and a row of swatches: its height as its scale gets ready. */
	.legends.top {
		flex-wrap: wrap;
		min-height: 36px;
		padding-bottom: 6px;
		box-sizing: border-box;
	}

	/* A long list scrolls beside the charts, and makes the figure no taller. */
	.legends.right {
		flex-direction: column;
		max-width: 30%;
		max-height: 100%;
		padding-left: 12px;
		overflow-y: auto;
		box-sizing: border-box;
	}

	.title {
		padding: 4px 0;
		font-size: 14px;
		font-weight: 600;
	}

	.caption {
		padding: 4px 0;
		font-size: 12px;
		color: var(--fjader-text-secondary, #6b7280);
	}
</style>
