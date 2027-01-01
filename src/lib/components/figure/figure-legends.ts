import type {
	LegendDeclaration,
	LegendPosition,
	LegendProps
} from '$lib/components/charts/declarations.svelte';
import type { ColorScaleState } from '$lib/scales/ColorScaleState.svelte';

/** A legend as plain values, which outlive the chart's `<Legend>` and its scale. */
export interface FigureLegend {
	/** What it is, and what another like it is the same as: its scale's field and kind, and its selection. */
	key: string;
	/** What its scale is of (`scaleKey`). */
	scale: string;
	position: LegendPosition;
	view: LegendProps;
}

/** What a chart says of its colours. */
export interface ChartColors {
	/** Its legends whose scale is known, but for one that follows its band axis: that lists what this chart alone shows. */
	legends: readonly FigureLegend[];
	/** What its marks colour by (`scaleKey`). */
	scales: ReadonlySet<string>;
}

/**
 * What a colour scale is of: its field and kind, as the registry keeps one of
 * each. Not the scale itself, which goes when the last chart on it has no room,
 * and is another when they are back.
 */
export const scaleKey = (scale: ColorScaleState) =>
	`${scale.isOrdinal ? 'ordinal' : 'ramp'}:${scale.field}`;

/** A declared legend as plain values, as it is now; null while its scale is not known. */
export function plainLegend(legend: LegendDeclaration): FigureLegend | null {
	if (!legend.scale) return null;
	const view = legend.view();
	const scale = scaleKey(legend.scale);
	// Two legends filtering different groups are two.
	return {
		key: JSON.stringify([scale, view.selection ?? null]),
		scale,
		position: legend.position,
		view
	};
}

/**
 * The legends a figure draws: those of scales two or more of its charts colour
 * by, once each, as the first chart to declare one wrote it.
 */
export function figureLegends(charts: readonly ChartColors[]): FigureLegend[] {
	const out = new Map<string, FigureLegend>();
	for (const { legends } of charts)
		for (const legend of legends)
			if (!out.has(legend.key) && charts.filter((c) => c.scales.has(legend.scale)).length > 1)
				out.set(legend.key, legend);
	return [...out.values()];
}
