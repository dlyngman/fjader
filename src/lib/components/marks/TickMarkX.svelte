<script lang="ts">
	import { MarkHost } from './lifecycle/mark-host.svelte';
	import { tickMark } from './tick-mark.svelte';
	import { generateMarkId } from './utils';
	import type { BaseMarkProps, ColorProp, FieldRef } from '$lib/types';

	/**
	 * Vertical ticks: a line at `x` across the band of its `y` category, as the
	 * median on a box plot. A line across the whole plot is RuleMarkX.
	 */
	interface Props extends BaseMarkProps {
		/** Where the tick is on the value axis: a column, or an aggregate such as `median('mass')`. */
		x: FieldRef;
		/** The category whose band the tick spans. */
		y: FieldRef;
		/** The part of the band a tick spans, 0 to 1 (the default: a bar's whole width). */
		width?: number;
		stroke?: ColorProp;
		strokeWidth?: number;
		opacity?: number;
	}

	let {
		table,
		selection = undefined,
		selectionResponse = undefined,
		nulls = undefined,
		holdsEntrance = undefined,
		x,
		y,
		width = 1,
		stroke = null,
		scheme = undefined,
		strokeWidth = 2,
		opacity = 1,
		limit = undefined,
		transforms = [],
		sort = null,
		domain = null,
		tooltip = true,
		tooltipProximity,
		tip = undefined,
		fitDomain = undefined,
		hidden = false,
		_markId = undefined
	}: Props = $props();

	const host = new MarkHost({
		markId: _markId ?? generateMarkId('tickx'),
		markType: 'tickx',
		props: {
			table: () => table,
			x: () => x,
			y: () => y,
			width: () => width,
			stroke: () => stroke,
			scheme: () => scheme,
			strokeWidth: () => strokeWidth,
			opacity: () => opacity,
			transforms: () => transforms,
			selection: () => selection,
			selectionResponse: () => selectionResponse,
			nulls: () => nulls,
			holdsEntrance: () => holdsEntrance,
			limit: () => limit,
			sort: () => sort,
			domain: () => domain,
			tooltip: () => tooltip,
			tooltipProximity: () => tooltipProximity,
			tip: () => tip,
			fitDomain: () => fitDomain,
			hidden: () => hidden
		}
	});
	// The ticks, either way round (tick-mark.svelte.ts): these are placed along x.
	tickMark(host, {
		axis: 'x',
		value: () => host.entry.x as FieldRef,
		band: () => host.entry.y as FieldRef,
		width: () => host.entry.width ?? 1
	});
</script>
