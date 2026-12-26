import type { OtherRowStats } from '$lib/components/marks/lifecycle/other-rows.svelte';
import type { ChartContext } from '$lib/types';
import type { TooltipPick } from '$lib/interactors/TooltipManager.svelte';
import type { ColorScaleState } from '$lib/scales/ColorScaleState.svelte';
import type { PickSource } from '$lib/gpu/Picks';
import type { MarkLifecycleV2 } from '$lib/components/marks/lifecycle/MarkLifecycleV2.svelte';
import type { DrawnRows } from '$lib/components/marks/lifecycle/picked-row';
import type { DimValue } from '$lib/query-engine/categorical-identity';
import type { BandScaleState } from '$lib/scales/BandScaleState.svelte';
import type { SizeScaleState } from '$lib/scales/SizeScaleState.svelte';

/** Minimal interface for color info needed by tooltip (satisfied by MarkColor). */
interface MarkColorInfo {
	scaleState: ColorScaleState | null;
	constantCssColor: string | null;
}

/** The series scale, for decoding a `by` channel (satisfied by MarkSeries). */
interface MarkSeriesInfo {
	scaleState: ColorScaleState | null;
}

interface TooltipConfigParams {
	tempTable: string;
	markType: string;
	chartContext: ChartContext;
	channelFields: Record<string, string | undefined>;
	/** Axes the mark's values are not in the units of: written as numbers, not with the axis's format. */
	offScaleAxes?: { x: boolean; y: boolean };
	columns?: Record<string, unknown>;
	bandAxes?: { x?: boolean; y?: boolean };
	/** The mark's rows are picked among its shapes on the GPU: no table is looked up. */
	pick?: TooltipPick;
	colorColumn?: string;
	markColor: MarkColorInfo;
	/**
	 * A series channel separate from colour — a line's `by` — and its scale. The
	 * channel carries a dim id, and the tooltip decodes it through the scale
	 * exactly as it decodes the colour channel.
	 */
	seriesColumn?: string;
	markSeries?: MarkSeriesInfo;
	proximityAxis?: 'x' | 'y' | 'xy';
	constantRadius?: number;
	sizeScaleState?: SizeScaleState | null;
	displayFields?: string[] | null;
	displayLabels?: Record<string, string> | null;
	otherStats?: TooltipConfig['otherStats'];
}

interface TooltipConfig {
	tempTable: string;
	markType: string;
	scaleTypes: { x: string | undefined; y: string | undefined };
	columns?: Record<string, unknown>;
	channelFields: Record<string, string | undefined>;
	offScaleAxes?: { x: boolean; y: boolean };
	colorColumn?: string;
	constantColor?: string;
	/**
	 * Gate only, never a lookup — see TooltipManager's BAND IDENTITY section.
	 * DimValue rather than string because a band axis over a numeric column has
	 * a numeric domain; nothing here reads the elements, but the type should not
	 * claim otherwise.
	 */
	bandDomains: Record<string, DimValue[]>;
	colorDomain: string[] | null;
	colorScaleState: ColorScaleState | null;
	seriesColumn?: string;
	seriesScaleState?: ColorScaleState | null;
	proximityAxis?: 'x' | 'y' | 'xy';
	constantRadius?: number;
	sizeScaleState?: SizeScaleState | null;
	displayFields?: string[] | null;
	displayLabels?: Record<string, string> | null;
	otherStats?: (point: Record<string, unknown>) => OtherRowStats | null;
	pick?: TooltipPick;
	enabled: boolean;
}

export function buildTooltipConfig({
	tempTable,
	markType,
	chartContext,
	channelFields,
	offScaleAxes,
	columns,
	bandAxes,
	pick,
	colorColumn,
	markColor,
	seriesColumn,
	markSeries,
	proximityAxis,
	constantRadius,
	sizeScaleState,
	displayFields,
	displayLabels,
	otherStats
}: TooltipConfigParams): TooltipConfig {
	const colorScaleState = markColor.scaleState;
	const constantColor = markColor.constantCssColor;
	return {
		tempTable,
		markType,
		scaleTypes: {
			x: chartContext.scaleTypes?.x,
			y: chartContext.scaleTypes?.y
		},
		...(columns && { columns }),
		...(pick && { pick }),
		channelFields,
		...(offScaleAxes && { offScaleAxes }),
		...(colorColumn && channelFields[colorColumn] && { colorColumn }),
		...(constantColor && { constantColor }),
		bandDomains: {
			...(bandAxes?.x &&
				chartContext.scaleTypes?.x === 'band' && {
					x: (chartContext.xScaleState as BandScaleState | null)?.effectiveDomain
				}),
			...(bandAxes?.y &&
				chartContext.scaleTypes?.y === 'band' && {
					y: (chartContext.yScaleState as BandScaleState | null)?.effectiveDomain
				})
		},
		colorDomain: colorScaleState?.isOrdinal ? (colorScaleState.domain as string[]) : null,
		colorScaleState: colorScaleState ?? null,
		...(seriesColumn &&
			channelFields[seriesColumn] && {
				seriesColumn,
				seriesScaleState: markSeries?.scaleState ?? null
			}),
		...(proximityAxis && { proximityAxis }),
		...(constantRadius != null && { constantRadius }),
		...(sizeScaleState && { sizeScaleState }),
		...(displayFields && { displayFields }),
		...(displayLabels && { displayLabels }),
		...(otherStats && { otherStats }),
		enabled: true
	};
}

/** How far from a bar the pointer may be, CSS px: a thin one is hard to hit. A bar under it always wins. */
export const BOX_REACH = 4;
/** A line's reach is its search's (rules-pick's LINE_HIT): within it counts as on the line. */
export const LINE_REACH = 0;
/** How far from a dot's edge the pointer may be, CSS px. A dot under it always wins. */
export const DOT_REACH = 30;

/**
 * The picked rows of a mark: from what its driver has on screen, read by the
 * lifecycle whose rows they are.
 */
export function rowPick(
	reach: number,
	driver: () => { pickSource(): PickSource | null } | null,
	lifecycle: () => MarkLifecycleV2 | null,
	/** What the mark's own tooltip adds to a row, or leaves out. */
	adds?: (rows: DrawnRows, row: number, found: Record<string, unknown>) => Record<string, unknown>
): TooltipPick {
	return {
		reach,
		source: () => driver()?.pickSource() ?? null,
		row: async (rows, row, hover) => {
			const found = (await lifecycle()?.readPicked(rows as DrawnRows, row, hover)) ?? null;
			if (!found || !adds) return found;
			return { ...found, row: adds(rows as DrawnRows, row, found.row) };
		}
	};
}
