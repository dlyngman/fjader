<script lang="ts">
	import { setContext, type Snippet } from 'svelte';
	import type { Track } from '$lib/layout/figure-layout';
	import { FIGURE_GROUP, FigureState } from './figure-state.svelte';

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
		{ axes: () => axes, crosshair: () => crosshair }
	);
	setContext(FIGURE_GROUP, figure.root);
</script>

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
	<div
		class="charts"
		style:height={height === null ? `${figure.naturalHeight}px` : null}
		bind:clientWidth={figure.width}
		bind:clientHeight={figure.height}
		{@attach figure.root.attach}
	>
		{@render children?.()}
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

	/* What the charts are placed in, absolutely. */
	.charts {
		position: relative;
		width: 100%;
		flex: 1 1 auto;
		min-height: 0;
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
