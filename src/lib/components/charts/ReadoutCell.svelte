<script lang="ts">
	/**
	 * A gesture's readout (ChartReadout) in one cell's margins: in the spot
	 * MarginLabel draws the pointer's value in, x above the plot and y to its
	 * right, in the same type. Drawn by the cell itself, so a chart without
	 * MarginLabel says it too: it is the gesture's feedback, not the cursor's.
	 * Nothing is drawn while no readout holds a spot.
	 */
	import { getContext } from 'svelte';
	import type { ChartContext } from '$lib/types';

	const c = getContext<ChartContext>('chart');

	const isValid = (v: unknown): v is number =>
		v !== null && v !== undefined && !Number.isNaN(v as number);

	/** Within this much of an edge, the text runs inward from it rather than centred where it is placed. */
	const EDGE = 0.15;

	const x = $derived(c.readout?.holds(c.chartId, 'x') ? c.readout.x : null);
	const y = $derived(c.readout?.holds(c.chartId, 'y') ? c.readout.y : null);

	/**
	 * On its axis: midway between its span's ends on screen (a brush's), the
	 * middle on any scale; else at the pointer; else midway along the axis.
	 */
	const place = (
		slot: { from: number; to: number } | null,
		scale: ((v: number) => number) | null | undefined,
		pointer: number | null | undefined,
		size: number
	): number => {
		const middle = slot && scale ? (scale(slot.from) + scale(slot.to)) / 2 : NaN;
		if (isValid(middle)) return middle;
		return isValid(pointer) ? pointer : size / 2;
	};

	const xPos = $derived.by(() => {
		const w = c.innerWidth;
		const px = place(x, c.xScale, c.currentXScreenPoint, w);
		const at = Math.max(0, Math.min(w, px));
		const anchor = at < w * EDGE ? 'start' : at > w * (1 - EDGE) ? 'end' : 'middle';
		return { at, anchor };
	});
	const yPos = $derived.by(() => {
		const h = c.innerHeight;
		const py = place(y, c.yScale, c.currentYScreenPoint, h);
		return Math.max(0, Math.min(h, py));
	});
</script>

{#if x}
	<text class="readout" class:fading={x.fading} text-anchor={xPos.anchor} x={xPos.at} y={-5}
		>{x.text}</text
	>
{/if}
{#if y}
	<text
		class="readout"
		class:fading={y.fading}
		text-anchor="start"
		dominant-baseline="middle"
		x={c.innerWidth + 5}
		y={yPos}>{y.text}</text
	>
{/if}

<style>
	/* MarginLabelCell's type and halo: one readout spot, one voice. */
	.readout {
		fill: var(--fjader-text-secondary, #6b7280);
		font-family: var(--fjader-font, inherit);
		font-size: 10px;
		paint-order: stroke;
		stroke: var(--fjader-bg, #ffffff);
		stroke-width: 3px;
		stroke-linejoin: round;
		pointer-events: none;
		user-select: none;
		-webkit-user-select: none;
	}

	/* As long as READOUT_FADE_MS. Only on the way out: a readout comes back at once. */
	.readout.fading {
		opacity: 0;
		transition: opacity 200ms ease-out;
	}
</style>
