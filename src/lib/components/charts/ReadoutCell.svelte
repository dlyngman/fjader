<script lang="ts">
	/**
	 * A gesture's readout (ChartReadout) in one cell's margins: in the spot
	 * MarginLabel draws the pointer's value in, x above the plot and y to its
	 * right, in the same type; inside the plot's edge where the margin there has
	 * no room (a chart in a figure). Drawn by the cell itself, so a chart without
	 * MarginLabel says it too: it is the gesture's feedback, not the cursor's.
	 * Nothing is drawn while no readout holds a spot.
	 */
	import { getContext } from 'svelte';
	import type { ChartContext } from '$lib/types';
	import { textWidth } from '../axes/axis-title';

	const c = getContext<ChartContext>('chart');

	const isValid = (v: unknown): v is number =>
		v !== null && v !== undefined && !Number.isNaN(v as number);

	/** Between the plot's edge and a text beside it, px. */
	const GAP = 5;
	/** A line of this text above the plot, with its distance to it, px. */
	const LINE = 14;
	/** Within this much of an edge, the text runs inward from it rather than centred where it is placed. */
	const EDGE = 0.15;

	// Drawn while held, and gone at once if placed and its axis has moved since
	// (a pan, a zoom, a linked chart's): it stays where it was put, never
	// travelling with the axis. The domain is read only while one is placed.
	const x = $derived(
		c.readout?.shows(
			c.chartId,
			'x',
			() => c.xScale?.domain(),
			() => c.yScale?.domain()
		)
			? c.readout.x
			: null
	);
	const y = $derived(
		c.readout?.shows(c.chartId, 'y', () => c.yScale?.domain()) ? c.readout.y : null
	);

	/** On its axis: where it was placed (a brush's middle), else at the pointer, else midway. */
	const place = (
		slot: { px: number } | null,
		pointer: number | null | undefined,
		size: number
	): number => {
		if (slot && isValid(slot.px)) return slot.px;
		return isValid(pointer) ? pointer : size / 2;
	};

	const xPos = $derived.by(() => {
		const w = c.innerWidth;
		const px = place(x, c.currentXScreenPoint, w);
		const at = Math.max(0, Math.min(w, px));
		const anchor = at < w * EDGE ? 'start' : at > w * (1 - EDGE) ? 'end' : 'middle';
		return { at, anchor };
	});
	/** Above the plot, or within its top edge where the margin is too low for a line of text. */
	const above = $derived(c.margin.top >= LINE);
	/** Beside the plot, or within its right edge where the margin is too narrow for it. */
	const beside = $derived(!!y && textWidth(y.text) + 2 * GAP <= c.margin.right);
	const yPos = $derived.by(() => {
		const h = c.innerHeight;
		const py = place(y, c.currentYScreenPoint, h);
		return Math.max(0, Math.min(h, py));
	});
</script>

{#if x}
	<text
		class="readout"
		class:fading={x.fading}
		text-anchor={xPos.anchor}
		x={xPos.at}
		y={above ? -GAP : LINE - 2}>{x.text}</text
	>
{/if}
{#if y}
	<text
		class="readout"
		class:fading={y.fading}
		text-anchor={beside ? 'start' : 'end'}
		dominant-baseline="middle"
		x={c.innerWidth + (beside ? GAP : -GAP)}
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
