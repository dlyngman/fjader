<script lang="ts">
	import { inPinnedOrder } from './pinned-order';
	import { getContext, onDestroy } from 'svelte';
	import { isMultiSelect } from '$lib/interactors/modifiers';
	import type { ColorScaleState } from '$lib/scales/ColorScaleState.svelte';
	import type { FilterGroupRegistry } from '$lib/query-engine/FilterGroupRegistry.svelte';
	import type { ChartContext } from '$lib/types';
	import type { BandScaleState } from '$lib/scales/BandScaleState.svelte';
	import type { DimValue } from '$lib/query-engine/categorical-identity';
	import { categoryLabel } from '$lib/query-engine/categorical-identity';
	import TooltipSurface from '$lib/interactors/TooltipSurface.svelte';

	interface Props {
		scaleState: ColorScaleState;
		selection?: string;
		field?: string | null;
		title?: string | null;
		columns?: number | null;
		swatchSize?: number;
		swatchRadius?: number;
		className?: string;
		orientation?: 'horizontal' | 'vertical';
	}

	let {
		scaleState,
		selection = undefined,
		field = null,
		title,
		columns = null,
		swatchSize = 15,
		swatchRadius = 0,
		className = '',
		orientation = 'horizontal'
	}: Props = $props();

	const filterGroups = getContext<FilterGroupRegistry | undefined>('filter-groups');
	const filterGroup = filterGroups?.get(selection);

	const chartContext = getContext<ChartContext | undefined>('chart');

	/**
	 * The chart's band axis on this legend's field, if it has one. The legend then
	 * lists what that axis shows (a top N and its Other, a table's own categories)
	 * rather than every category of the field, which is what the colour scale's
	 * domain holds: it is shared per field across charts.
	 */
	const bandOnField = $derived.by(() => {
		// Neither identityKey is reactive state, and both are null until identity
		// lands, which is after this first runs: read the signals that change
		// with them, or this stays null for good.
		void scaleState.ranksRevision;
		const key = scaleState.identityKey;
		if (!chartContext || !key) return null;
		for (const axis of ['x', 'y'] as const) {
			const type = chartContext.scaleTypes?.[axis];
			if (type !== 'band' && type !== 'point') continue;
			const band = chartContext[`${axis}ScaleState`] as BandScaleState | null;
			if (!band) continue;
			void band._version;
			if (band.identityKey === key) return band;
		}
		return null;
	});

	interface Item {
		/** The category's dim id, when the legend follows a band axis. */
		id: number | null;
		value: DimValue;
		color: string;
		/** An Other bucket: a click selects what it holds (see toggleOther). */
		bucket: boolean;
	}

	// Reactive: re-renders when the domain, the axis or the palette ranks change.
	const items = $derived.by((): Item[] => {
		// The palette: a scheme, a range, or the page's colours (a theme switch).
		void scaleState._version;
		const band = bandOnField;
		if (band) {
			void band._version;
			const ids = band.displayOrder;
			const values = band.effectiveDomain;
			const identity = scaleState.identity;
			return Array.from(ids, (id, i) => ({
				id,
				value: values[i],
				// By id: an Other bucket's label is no value, and only its id
				// reaches its colour.
				color: scaleState.getColorById(id),
				bucket: identity?.synthetic.has(id) ?? false
			}));
		}
		// In the fill's pinned order, as a stack takes its series: a legend reads
		// its levels in the order the bands are drawn.
		return inPinnedOrder(scaleState.domain, scaleState.pinnedDomain).map((value) => ({
			id: null,
			value,
			color: scaleState.getColor(value),
			bucket: false
		}));
	});

	// --- Toggle interaction ---
	const isInteractive = $derived(filterGroup != null && field != null);

	/**
	 * The field's identity key: what its selection is kept under. The scale's
	 * own once it has identity; the field before, as the toggle keys it. For a
	 * plain column the two are the same. For a computed field (an expression)
	 * they differ, so while a reload empties the identity the legend reads the
	 * selection under the field's name and its highlight is briefly lost.
	 */
	const key = $derived(scaleState.identityKey ?? field ?? scaleState.field);
	const groups = $derived(filterGroup ? [filterGroup.index] : []);

	/**
	 * How visible an entry is now: its group's selection fade on the field, on
	 * the same clock and with the same floor as the marks.
	 */
	function opacityOf(item: Item): number {
		if (!filterGroups) return 1;
		// By id where there is one: the only way to reach an Other bucket.
		return item.id !== null
			? filterGroups.opacityOfId(key, groups, item.id)
			: filterGroups.opacityOfValue(key, groups, item.value);
	}

	// The selection is shared with any Toggle on the same field through its clause.
	// A legend inside a chart skips that chart, as a Toggle there does: its marks
	// keyed by the field dim, the rest keep their data. A standalone legend is in
	// no chart, so every chart in its group is routed by its marks alone.
	const toggle =
		filterGroup && field
			? filterGroup.registerToggle(field, { chart: chartContext?.config ?? null })
			: null;
	onDestroy(() => toggle?.destroy());

	// Shift/meta-click adds or removes; selecting every value clears instead.
	function handleClick(item: Item, event: MouseEvent) {
		const multi = isMultiSelect(event);
		// An Other bucket names no value: the click selects what it holds.
		if (item.bucket && item.id !== null) toggle?.toggleOther(item.id, null, multi);
		else toggle?.toggle([item.value], multi, scaleState.domain.length);
	}

	// --- The full text of a truncated title or entry ---

	/**
	 * Shown in the data tooltip's box (TooltipSurface), so it looks like it and
	 * follows the same theme variables, and in the top layer, so a right
	 * legend's scroll area does not clip it. Only for text that is cut: a label
	 * that fits gets nothing. Checked when the pointer enters, never before.
	 */
	let fullVisible = $state(false);
	let fullText = $state('');
	let fullLeft = $state(0);
	let fullTop = $state(0);
	let fullOrigin = $state('0% 0%');
	/** What it explains, its size, and the viewport's: read on entering, not per frame. */
	let anchor: DOMRect | null = null;
	let fullW = 0;
	let fullH = 0;
	let viewW = 0;
	let viewH = 0;

	const GAP = 4;
	const MARGIN = 8;
	/** The surface's horizontal padding: the full text starts where the cut one does. */
	const PAD_X = 10;

	/** Below the text, or above where there is no room; clamped into the viewport. */
	function placeFull() {
		if (!anchor) return;
		const below = anchor.bottom + GAP;
		const above = anchor.top - GAP - fullH;
		const flip = below + fullH > viewH - MARGIN && above >= MARGIN;
		fullTop = flip ? above : below;
		fullLeft = Math.max(MARGIN, Math.min(anchor.left - PAD_X, viewW - fullW - MARGIN));
		fullOrigin = flip ? '0% 100%' : '0% 0%';
	}

	function showFull(el: Element | null, text: string) {
		// A pixel of slack: at a fractional zoom scrollWidth is rounded up and
		// clientWidth to the nearest, so a label that fits can read 1 px over.
		if (!(el instanceof HTMLElement) || el.scrollWidth <= el.clientWidth + 1) return;
		const root = document.documentElement;
		viewW = root.clientWidth;
		viewH = root.clientHeight;
		anchor = el.getBoundingClientRect();
		fullText = text;
		placeFull();
		fullVisible = true;
	}

	function hideFull() {
		fullVisible = false;
	}

	function handleFullSize(width: number, height: number) {
		fullW = width;
		fullH = height;
		placeFull();
	}

	function enterItem(event: PointerEvent, value: DimValue) {
		const label = (event.currentTarget as HTMLElement).querySelector('.legend-label');
		showFull(label, String(categoryLabel(value)));
	}
</script>

<!-- A scroll anywhere (a right legend's own included) or a resize moves what it points at. -->
<svelte:window onscrollcapture={hideFull} onresize={hideFull} />

<div
	class="legend-ordinal {className}"
	class:legend-interactive={isInteractive}
	style:--columns={columns}
	onpointerenter={() => toggle?.activate()}
	onpointerdown={hideFull}
	onwheel={hideFull}
>
	{#if title}
		<span
			class="legend-title"
			onpointerenter={(e) => showFull(e.currentTarget, title)}
			onpointerleave={hideFull}>{title}</span
		>
	{/if}
	<div
		class="legend-swatches"
		class:legend-columns={columns}
		class:legend-vertical={orientation === 'vertical'}
	>
		{#each items as item (item.id ?? item.value)}
			{@const { value, color } = item}
			{#if isInteractive}
				<button
					class="legend-item legend-item-interactive"
					style:opacity={opacityOf(item)}
					onclick={(e) => handleClick(item, e)}
					onpointerenter={(e) => enterItem(e, value)}
					onpointerleave={hideFull}
				>
					<span
						class="legend-swatch"
						style:background={color}
						style:width="{swatchSize}px"
						style:height="{swatchSize}px"
						style:border-radius="{swatchRadius}px"
					></span>
					<span class="legend-label">{categoryLabel(value)}</span>
				</button>
			{:else}
				<span
					class="legend-item"
					style:opacity={opacityOf(item)}
					onpointerenter={(e) => enterItem(e, value)}
					onpointerleave={hideFull}
				>
					<span
						class="legend-swatch"
						style:background={color}
						style:width="{swatchSize}px"
						style:height="{swatchSize}px"
						style:border-radius="{swatchRadius}px"
					></span>
					<span class="legend-label">{categoryLabel(value)}</span>
				</span>
			{/if}
		{/each}
	</div>
</div>

<TooltipSurface
	visible={fullVisible}
	left={fullLeft}
	top={fullTop}
	origin={fullOrigin}
	onsize={handleFullSize}>{fullText}</TooltipSurface
>

<style>
	/* Never wider than where it is placed: a long title or label ellipsises,
	   its full text in a tooltip. */
	.legend-ordinal {
		font-family: var(--fjader-font, inherit);
		font-size: 10px;
		max-width: 100%;
		min-width: 0;
		/* A control, not text: clicks and double-clicks select nothing. */
		user-select: none;
		-webkit-user-select: none;
	}

	.legend-interactive {
		pointer-events: auto;
	}

	.legend-title {
		font-weight: 700;
		display: block;
		margin-bottom: 4px;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.legend-swatches {
		display: flex;
		flex-wrap: wrap;
		gap: 4px 12px;
		align-items: center;
		min-width: 0;
		max-width: 100%;
	}

	.legend-columns {
		display: grid;
		grid-template-columns: repeat(var(--columns, 1), minmax(0, auto));
	}

	.legend-vertical {
		flex-direction: column;
		flex-wrap: nowrap;
		align-items: flex-start;
		gap: 4px;
	}

	.legend-item {
		display: flex;
		align-items: center;
		gap: 4px;
		white-space: nowrap;
		min-width: 0;
		/* Apps may cap an entry's width with --fjader-legend-max-width. */
		max-width: min(100%, var(--fjader-legend-max-width, 100%));
	}

	.legend-item-interactive {
		cursor: pointer;
		user-select: none;
		background: none;
		border: none;
		padding: 0;
		font: inherit;
		color: inherit;
	}

	.legend-swatch {
		display: inline-block;
		flex-shrink: 0;
	}

	.legend-label {
		color: var(--fjader-text-secondary, #6b7280);
		overflow: hidden;
		text-overflow: ellipsis;
		min-width: 0;
	}
</style>
