<script lang="ts">
	import { GridLine } from '../rendering';
	import { ruleMark } from './rule-mark.svelte';
	import { generateMarkId } from './utils';
	import type { FieldRef, BaseMarkProps, ColorProp } from '$lib/types';

	interface Props extends BaseMarkProps {
		y: FieldRef | number;
		x?: FieldRef;
		x1?: FieldRef | number;
		x2?: FieldRef | number;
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
		y,
		x: xShorthand = undefined,
		x1: x1Prop = undefined,
		x2: x2Prop = undefined,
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

	const markId = _markId ?? generateMarkId('ruley');
	// The rules, either way round (rule-mark.svelte.ts): these stand on y. The
	// module makes the MarkHost, registering the rule only when it has a table.
	const rule = ruleMark(
		{
			markId,
			axis: 'y',
			position: () => y,
			extent: () => xShorthand,
			extentLo: () => x1Prop,
			extentHi: () => x2Prop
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
		axis="y"
		positions={rule.positions!}
		origin={rule.origin}
		color={rule.color}
		lineWidth={rule.strokeWidth}
	/>
{/if}
