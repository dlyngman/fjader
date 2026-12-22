<script lang="ts">
	import { GridLine } from '../rendering';
	import { ruleMark } from './rule-mark.svelte';
	import { generateMarkId } from './utils';
	import type { FieldRef, BaseMarkProps, ColorProp } from '$lib/types';

	interface Props extends BaseMarkProps {
		x: FieldRef | number;
		y?: FieldRef;
		y1?: FieldRef | number;
		y2?: FieldRef | number;
		stroke?: ColorProp;
		/**
		 * Each in its group's part of the band, as grouped bars: `group` by the
		 * field of `stroke`, or `group="species"` where the stroke is one colour.
		 * For rules over a range at a category, as whiskers.
		 */
		group?: boolean | FieldRef;
		strokeWidth?: number;
		opacity?: number;
	}

	let {
		table = undefined,
		selection = undefined,
		selectionResponse = undefined,
		nulls = undefined,
		holdsEntrance = undefined,
		x,
		y: yShorthand = undefined,
		y1: y1Prop = undefined,
		y2: y2Prop = undefined,
		stroke = null,
		group = false,
		scheme = undefined,
		strokeWidth = 1,
		opacity = 1,
		limit = undefined,
		transforms = [],
		sort = null,
		domain = null,
		tooltip = true,
		tip = undefined,
		fitDomain = undefined,
		hidden = false,
		_markId = undefined
	}: Props = $props();

	const markId = _markId ?? generateMarkId('rulex');
	// The rules, either way round (rule-mark.svelte.ts): these stand on x. The
	// module makes the MarkHost, registering the rule only when it has a table.
	const rule = ruleMark(
		{
			markId,
			axis: 'x',
			position: () => x,
			extent: () => yShorthand,
			extentLo: () => y1Prop,
			extentHi: () => y2Prop
		},
		{
			table: () => table,
			stroke: () => stroke,
			group: () => group,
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
			tip: () => tip,
			fitDomain: () => fitDomain,
			hidden: () => hidden
		}
	);
</script>

{#if rule.showConstant}
	<!-- Constant-only path: render via GridLine -->
	<GridLine
		axis="x"
		positions={rule.positions!}
		origin={rule.origin}
		color={rule.color}
		lineWidth={rule.strokeWidth}
	/>
{/if}
