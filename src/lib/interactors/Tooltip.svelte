<!--
  Tooltip.svelte - Display component for data tooltips.

  Reads from TooltipManager (via context) and renders a floating tooltip
  at the cursor, in the box every fjader tooltip shares (TooltipSurface: the
  look, the top layer, the measuring). Placed here in viewport pixels, flipped
  and clamped against the viewport.

  Always renders one point at a time (stable layout). When multiple
  points match, colored dots appear at the bottom and the user can
  cycle through series with [ / ] keys.
-->
<script lang="ts">
	import { getContext } from 'svelte';
	import { format as d3format } from 'd3-format';
	import { categoryLabel } from '$lib/query-engine/categorical-identity';
	import { categoryFormatter } from '$lib/scales/category-format';
	import type { BandScaleState } from '$lib/scales/BandScaleState.svelte';
	import type { ChartContext, ContinuousScaleState } from '$lib/types';
	import { otherTooltipRows } from './other-tooltip';
	import TooltipSurface from './TooltipSurface.svelte';

	const commaFormat = d3format(',.4~g');

	interface Props {
		fields?: string[] | null;
		formatters?: Record<string, (value: unknown) => string>;
	}

	const chart = getContext<ChartContext>('chart');

	let { fields = null, formatters = {} }: Props = $props();

	let tm = $derived(chart?.tooltipManager);
	let visible = $derived(tm?.visible ?? false);
	let point = $derived(tm?.focusedPoint ?? null);
	let match = $derived(tm?.focusedMatch ?? null);
	let matched = $derived(tm?.matchedPoints ?? []);
	let focusedIndex = $derived(tm?.focusedIndex ?? 0);
	let isMulti = $derived(matched.length > 1);
	let colorField = $derived(tm?.currentColorField ?? null);
	let channelFields = $derived(tm?.currentChannelFields ?? null);
	let displayFields = $derived(tm?.currentDisplayFields ?? null);
	let displayLabels = $derived(tm?.currentDisplayLabels ?? null);
	let fieldTypes = $derived(tm?.currentFieldTypes ?? {});
	let px = $derived(tm?.pointerClientX ?? 0);
	let py = $derived(tm?.pointerClientY ?? 0);

	// The tooltip's size, as the surface observes it: after the browser's own
	// layout, so measuring forces none. Its width is a high-water mark (grows,
	// never shrinks) so it does not jitter between points: content wider than
	// min-width makes the observed width exceed it, and min-width follows. The
	// observed size is the border box, and the surface applies min-width to the
	// border box too, whatever the host page's CSS.
	let minWidth = $state(0);
	let tooltipW = $state(0);
	let tooltipH = $state(0);

	function handleSize(width: number, height: number) {
		tooltipW = width;
		tooltipH = height;
		if (width > minWidth) minWidth = width;
	}

	// The viewport, without the scrollbars. Read when the tooltip opens and on
	// resize, never per move.
	let viewW = $state(0);
	let viewH = $state(0);
	function readViewport() {
		const root = document.documentElement;
		viewW = root.clientWidth;
		viewH = root.clientHeight;
	}

	// Left of the cursor when it fits, else right; below it, else above. With
	// hysteresis so it does not jitter at the edge. Then clamped into the viewport,
	// for a tooltip that fits on neither side.
	const GAP = 12;
	const HYSTERESIS = 40;
	const MARGIN = 8;
	let leftOfCursor = true;
	let aboveCursor = false;
	const flippedX = $derived.by(() => {
		const spaceLeft = px - tooltipW - GAP;
		leftOfCursor = spaceLeft >= 0 && (leftOfCursor || spaceLeft >= HYSTERESIS);
		return leftOfCursor;
	});
	const flippedY = $derived.by(() => {
		const spaceBelow = viewH - py - tooltipH;
		aboveCursor = spaceBelow < 0 || (aboveCursor && spaceBelow < HYSTERESIS);
		return aboveCursor;
	});
	const clamp = (v: number, max: number) => Math.max(MARGIN, Math.min(v, max - MARGIN));
	const left = $derived(clamp(flippedX ? px - tooltipW - GAP : px + GAP, viewW - tooltipW));
	const top = $derived(clamp(flippedY ? py - tooltipH + 4 : py - 4, viewH - tooltipH));

	// Transform origin: corner nearest the anchor point
	let originX = $derived(flippedX ? '100%' : '0%');
	let originY = $derived(flippedY ? '100%' : '0%');

	// Reverse lookup: field name → axis channel ('x' or 'y') for channel icons
	let fieldToChannel = $derived.by(() => {
		if (!channelFields) return {};
		const map: Record<string, string> = {};
		for (const [channel, field] of Object.entries(channelFields)) {
			const axis = channel.startsWith('x') ? 'x' : channel.startsWith('y') ? 'y' : null;
			if (axis) map[field] = axis;
		}
		return map;
	});

	function getChannel(key: string) {
		return fieldToChannel[key] ?? (/^x\d?$/.test(key) ? 'x' : /^y\d?$/.test(key) ? 'y' : null);
	}

	// Keys to display — per-mark displayFields (from tip) takes priority over component-level fields
	let keys = $derived.by(() => {
		if (!point) return [];
		if (displayFields) return displayFields.filter((k) => k in point);
		if (fields) return fields.filter((k) => k in point);
		// Keys starting with `_` are kept for clicks (a band's raw id), never shown.
		return Object.keys(point).filter((k) => !k.startsWith('_'));
	});

	// Scale-aware formatters for numeric values (same as MarginLabel)
	const xFormat = $derived(
		chart.xScaleState && chart.xScaleState.scaleType !== 'band'
			? (v: number, resolution?: number) =>
					(chart.xScaleState as ContinuousScaleState).formatValue(
						v,
						chart.axisFormat?.('x') ?? null,
						resolution
					)
			: null
	);
	const yFormat = $derived(
		chart.yScaleState && chart.yScaleState.scaleType !== 'band'
			? (v: number, resolution?: number) =>
					(chart.yScaleState as ContinuousScaleState).formatValue(
						v,
						chart.axisFormat?.('y') ?? null,
						resolution
					)
			: null
	);

	// An Other bar's rows, after the point's own: written with the value axis's format.
	let otherRows = $derived.by(() => {
		const stats = tm?.focusedOtherStats;
		if (!stats || !point) return [];
		const format = ('__bandIdX' in point ? yFormat : xFormat) ?? commaFormat;
		return otherTooltipRows(stats, format);
	});

	function formatValue(key: string, value: unknown) {
		if (formatters[key]) return formatters[key](value);
		// A band axis's category: as the axis writes it, a number included (a year
		// is 2021 under its bar, and here).
		const axis = getChannel(key) as 'x' | 'y' | null;
		const state = axis && chart[`${axis}ScaleState`];
		if (axis && state?.scaleType === 'band' && key === (channelFields?.[axis] || axis)) {
			const id = point?.[axis === 'x' ? '__bandIdX' : '__bandIdY'] as number;
			const format = chart.axisFormat?.(axis) ?? null;
			return (state as BandScaleState).formatCategory(id, value, format);
		}
		// A date or a time, a number here: in full.
		const type = fieldTypes[key];
		if (type) return categoryFormatter(type)(value);
		if (typeof value === 'number') {
			const channel = getChannel(key);
			// Not with the axis's format where the axis is in other units than the
			// value: an expanded stack's axis is shares, its value a count. Its
			// bounds (y0, y1) are shares, and keep the axis's format.
			const offScale =
				channel && !/^[xy][01]$/.test(key) && tm?.currentOffScaleAxes?.[channel as 'x' | 'y'];
			const fmt = offScale ? null : channel === 'x' ? xFormat : channel === 'y' ? yFormat : null;
			// A bin's value on its axis, as finely as the bin takes.
			if (fmt) return fmt(value, tm?.binResolution(key, channel as 'x' | 'y', value));
			return commaFormat(value);
		}
		return String(categoryLabel(value));
	}

	const channelIcons: Record<string, string> = { x: '\u2192', y: '\u2191' };

	const transformOrigin = $derived(`${originX} ${originY}`);
</script>

<svelte:window onresize={readViewport} />

<!-- In the top layer, placed in viewport pixels with flip detection -->
<TooltipSurface
	{visible}
	{left}
	{top}
	origin={transformOrigin}
	{minWidth}
	onsize={handleSize}
	onopen={readViewport}
>
	{#each keys as key (key)}
		<div class="row">
			<span class="key">
				<span class="channel-icon">{channelIcons[getChannel(key)] ?? ''}</span>
				{displayLabels?.[key] ?? key}
			</span>
			<span class="value">
				{#if key === colorField && match?.color}
					<span class="swatch" style="background-color: {match.color};"></span>
				{/if}
				{formatValue(key, point?.[key])}
			</span>
		</div>
	{/each}
	{#each otherRows as row (row.key)}
		<div class="row">
			<span class="key">{row.key}</span>
			<span class="value">{row.value}</span>
		</div>
	{/each}
	<div class="dots" class:show={isMulti}>
		{#each matched as m, i (i)}
			<span
				class="dot"
				class:focused={i === focusedIndex}
				style="background-color: {m.color ?? 'currentColor'};"
			></span>
		{/each}
	</div>
</TooltipSurface>

<style>
	.row {
		display: flex;
		gap: 8px;
		justify-content: space-between;
	}

	.key {
		display: flex;
		align-items: center;
		gap: 3px;
		opacity: 0.6;
	}

	.channel-icon {
		display: inline-block;
		width: 10px;
		text-align: center;
		font-size: 9px;
		opacity: 0.6;
	}

	.swatch {
		display: inline-block;
		width: 10px;
		height: 10px;
		border-radius: 2px;
		flex-shrink: 0;
	}

	.value {
		display: flex;
		align-items: center;
		gap: 4px;
		font-weight: 500;
		font-variant-numeric: tabular-nums;
	}

	.dots {
		display: flex;
		gap: 3px;
		justify-content: center;
		padding-top: 0;
		max-height: 0;
		overflow: hidden;
		transition:
			max-height 150ms ease-out,
			padding-top 150ms ease-out;
	}

	.dots.show {
		max-height: 14px;
		padding-top: 4px;
	}

	.dot {
		width: 5px;
		height: 5px;
		border-radius: 50%;
		opacity: 0;
		transition: opacity 80ms;
	}

	.dots.show .dot {
		opacity: 0.3;
	}

	.dots.show .dot.focused {
		opacity: 1;
	}
</style>
