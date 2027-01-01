<script lang="ts">
	import { getContext } from 'svelte';
	import LegendView from './LegendView.svelte';
	import { inferLegendScale } from './infer-legend-scale';
	import type { ScaleRegistry } from '$lib/scales/ScaleRegistry.svelte';
	import type { ColorScaleState } from '$lib/scales/ColorScaleState.svelte';
	import type { BandScaleState } from '$lib/scales/BandScaleState.svelte';
	import {
		DECLARATION_CHART,
		DECLARATION_REGISTRY,
		declareLegend,
		type DeclarationChart,
		type DeclarationRegistry,
		type LegendProps,
		type LegendPosition
	} from '$lib/components/charts/declarations.svelte';

	/**
	 * A color legend for the field `color` (in a chart, by default the one
	 * field its marks color by): swatches for a categorical scale
	 * (click to filter `selection`), a ramp for a continuous one.
	 *
	 * As a chart's child (`ChartContainer`'s children) it is a declaration: the
	 * chart renders it once, above the plot or to its right (`position`),
	 * however the chart is faceted. Several at one position render in
	 * registration order. Outside a chart it renders where it is placed.
	 */
	interface Props {
		color?: string | null;
		selection?: string;
		title?: string | null;
		columns?: number | null;
		swatchSize?: number;
		swatchRadius?: number;
		className?: string;
		/** Where the chart places it: above the plot (default) or to its right. */
		position?: LegendPosition;
		/** Default: vertical at the right, horizontal on top. */
		orientation?: 'horizontal' | 'vertical' | null;
	}

	let {
		color = null,
		selection: selectionName = undefined,
		title = null,
		columns = null,
		swatchSize = 15,
		swatchRadius = 0,
		className = '',
		position = 'top',
		orientation = null
	}: Props = $props();

	const scaleRegistry = getContext<ScaleRegistry>('scale-registry');

	// In a chart, the chart renders it; outside one, it renders here.
	const inChart = !!getContext<DeclarationRegistry | undefined>(DECLARATION_REGISTRY);
	if (inChart)
		declareLegend(legend, {
			get position() {
				return position;
			},
			get inferred() {
				return !color;
			},
			get scale() {
				return colorScaleState ?? null;
			},
			get followsAxis() {
				return followsAxis;
			},
			view
		});

	const effectiveOrientation = $derived(
		orientation ?? (position === 'right' ? 'vertical' : 'horizontal')
	);

	// In a chart, with no `color`: the one scale the chart's marks color by.
	const chart = inChart ? getContext<DeclarationChart | undefined>(DECLARATION_CHART) : undefined;
	// Each warning once while it holds; again if it returns after resolving.
	let warned: string | null = null;
	const inferredScale = $derived.by((): ColorScaleState | null => {
		if (color || !chart) return null;
		const { scale, warning } = inferLegendScale(chart.colorScales);
		if (warning && warning !== warned) console.warn(warning);
		warned = warning;
		return scale;
	});

	// Reactive: SvelteMap triggers re-run when scales are added/removed
	const colorScaleState = $derived.by(() => {
		if (!color) return inferredScale;
		if (!scaleRegistry) return null;
		return scaleRegistry.getScaleByField(color, 'color') as ColorScaleState | null;
	});
	const field = $derived(color ?? inferredScale?.field ?? null);

	/**
	 * Whether the chart has the legend's field on a band axis: the legend then lists
	 * what that axis shows (a top N and its Other: OrdinalColorLegend), which is
	 * this chart's alone.
	 */
	const followsAxis = $derived.by(() => {
		const scale = colorScaleState;
		if (!chart || !scale) return false;
		// The keys are no state: the signals that change with them are read.
		void scale.ranksRevision;
		if (!scale.identityKey) return false;
		return [chart.xScaleState, chart.yScaleState].some((s) => {
			if (s?.scaleType !== 'band') return false;
			const band = s as BandScaleState;
			void band._version;
			return band.identityKey === scale.identityKey;
		});
	});

	/** What is drawn, as plain values: a figure draws it too, without this component. */
	function view(): LegendProps {
		return {
			scaleState: colorScaleState ?? null,
			selection: selectionName,
			field,
			title,
			columns,
			swatchSize,
			swatchRadius,
			className,
			orientation: effectiveOrientation
		};
	}
</script>

{#if !inChart}
	{@render legend()}
{/if}

{#snippet legend()}
	<!-- Keyed by the field: a legend registers its toggle on the field once, at
	     init, so an inferred field that changes (the chart's marks now color by
	     another) needs a new one, or clicks would still toggle the old field. -->
	{#key field}
		<LegendView {...view()} />
	{/key}
{/snippet}
