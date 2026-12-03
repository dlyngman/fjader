<!--
  TooltipSurface.svelte - The box every fjader tooltip is drawn in: the data
  tooltip (Tooltip) and a legend's full-name tooltip (OrdinalColorLegend).

  One look for all of them, and one place for it: the colours and their order
  (the app's --fjader-tooltip-bg/-text, then the contrast or follow mode a
  data-fjader-tooltip ancestor picks), the shape, the pop-in.

  A manual popover, so it paints in the top layer and no overflow, scroll area,
  stacking context or transformed ancestor clips it, while staying in the
  chart's DOM, so inherited theme variables still apply. Placed by its user in
  viewport pixels with `translate` (no layout per move); measured by a
  ResizeObserver rather than by reading its size, reported through `onsize`.
-->
<script lang="ts">
	import type { Snippet } from 'svelte';

	interface Props {
		visible: boolean;
		/** Viewport pixels of the box's top left. */
		left: number;
		top: number;
		/** The corner it pops in from, nearest what it points at, as `transform-origin`. */
		origin?: string;
		/** CSS pixels; 0 for none. */
		minWidth?: number;
		/** Its border box, whenever that changes while it is open. */
		onsize?: (width: number, height: number) => void;
		/** Just before it opens: read what placement needs (the viewport) once, here. */
		onopen?: () => void;
		children: Snippet;
	}

	let {
		visible,
		left,
		top,
		origin = '0% 0%',
		minWidth = 0,
		onsize,
		onopen,
		children
	}: Props = $props();

	function measure(el: HTMLElement) {
		const observer = new ResizeObserver((entries) => {
			const box = entries[entries.length - 1].borderBoxSize[0];
			// A closed popover is display: none and reports 0: keep the last size.
			if (box.inlineSize === 0) return;
			onsize?.(box.inlineSize, box.blockSize);
		});
		observer.observe(el);
		return () => observer.disconnect();
	}

	// Open in the top layer while shown; closed again once it has faded out, so a
	// page keeps at most the one tooltip in use there.
	function popover(el: HTMLElement) {
		if (visible && !el.matches(':popover-open')) {
			onopen?.();
			el.showPopover();
		}
	}
	function handleTransitionEnd(event: TransitionEvent) {
		const el = event.currentTarget as HTMLElement;
		if (event.propertyName === 'opacity' && !visible && el.matches(':popover-open')) {
			el.hidePopover();
		}
	}

	// `translate`, not `transform` or left/top: it moves the box without layout, and
	// it applies after `scale`, so the pop-in scales about the box's own corner.
	const translate = $derived(`${left}px ${top}px`);
</script>

<div
	class="tooltip"
	class:visible
	popover="manual"
	{@attach measure}
	{@attach popover}
	ontransitionend={handleTransitionEnd}
	style:translate
	style:transform-origin={origin}
	style:min-width={minWidth > 0 ? `${minWidth}px` : null}
>
	{@render children()}
</div>

<style>
	.tooltip {
		/* A popover in the top layer: fixed to the viewport at its origin, placed by
		   translate. Resets the UA popover box (inset, margin, border, overflow). */
		position: fixed;
		inset: 0 auto auto 0;
		margin: 0;
		border: 0;
		overflow: visible;
		/* A min-width is the high-water mark of the observed border box (Tooltip):
		   set in that same box, or each round adds the padding and the tooltip
		   grows without end where the page leaves the default content-box (Jupyter). */
		box-sizing: border-box;
		/* Colours, highest first: the app's --fjader-tooltip-bg/-text; the mode a
		   data-fjader-tooltip ancestor picks; contrast. light-dark() resolves against
		   the color-scheme the tooltip inherits from the chart's DOM ancestors. */
		background: var(
			--fjader-tooltip-bg,
			var(--_fjader-tooltip-bg, light-dark(rgba(0, 0, 0, 0.88), rgba(255, 255, 255, 0.92)))
		);
		color: var(--fjader-tooltip-text, var(--_fjader-tooltip-text, light-dark(#ffffff, #111827)));
		padding: 6px 10px;
		border-radius: 4px;
		font-family: var(--fjader-font, inherit);
		font-size: 12px;
		line-height: 1.4;
		pointer-events: none;
		white-space: nowrap;
		box-shadow:
			0 0 0 1px var(--_fjader-tooltip-ring, transparent),
			0 2px 8px rgba(0, 0, 0, 0.25);
		opacity: 0;
		scale: 0.78;
		transition:
			opacity 100ms ease-out,
			scale 200ms cubic-bezier(0.34, 1.3, 0.64, 1);
		will-change: opacity, scale, translate;
	}

	/* The mode, set on any ancestor (the page, a panel, a chart through ChartContainer's
	   tooltipScheme): custom properties inherit, so the nearest one wins. `contrast` is
	   the opposite of the scheme, `follow` the same, with a ring to separate it from a
	   background of its own colour. */
	:global([data-fjader-tooltip='contrast']) {
		--_fjader-tooltip-bg: light-dark(rgba(0, 0, 0, 0.88), rgba(255, 255, 255, 0.92));
		--_fjader-tooltip-text: light-dark(#ffffff, #111827);
		--_fjader-tooltip-ring: transparent;
	}

	:global([data-fjader-tooltip='follow']) {
		--_fjader-tooltip-bg: light-dark(rgba(255, 255, 255, 0.96), rgba(31, 41, 55, 0.96));
		--_fjader-tooltip-text: light-dark(#111827, #f9fafb);
		--_fjader-tooltip-ring: light-dark(rgba(17, 24, 39, 0.1), rgba(255, 255, 255, 0.12));
	}

	.tooltip.visible {
		opacity: 1;
		scale: 1;
	}

	/* Opening the popover takes it out of display: none, which runs no transition:
	   start the pop-in from the hidden look. */
	@starting-style {
		.tooltip.visible {
			opacity: 0;
			scale: 0.78;
		}
	}
</style>
