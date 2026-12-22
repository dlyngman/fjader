import type { AxisSpec } from '../axes/axis-spec';

/**
 * The height of a facet cell's label (ChartCell's `.facet-label`: a 14px line
 * and 4px padding above and below), at the top of the cell in its top margin.
 */
export const FACET_LABEL_HEIGHT = 22;

/**
 * Whether the chart's y axis draws its title above the plot
 * (`<AxisLeft titlePlacement="top" />`), where a facet label also sits.
 */
export function hasTopYTitle(axes: readonly AxisSpec[]): boolean {
	return axes.some((a) => a.side === 'left' && a.title && a.titlePlacement === 'top');
}

/** How far a top legend reaches down into the top margin, which is empty but for a y title there. */
const LEGEND_OVERLAP = 20;

/** What a y title above the plot takes of the margin: its 10px offset, its line, and 4px clear. */
const TOP_TITLE_HEIGHT = 26;

/**
 * How far a top legend reaches into a top margin of `marginTop` px: no further
 * than a y title above the plot leaves free, and not at all over a facet grid,
 * whose cells have their labels at the very top.
 */
export function legendOverlap(marginTop: number, topTitle: boolean, faceted: boolean): number {
	if (faceted) return 0;
	if (!topTitle) return LEGEND_OVERLAP;
	return Math.max(0, Math.min(LEGEND_OVERLAP, marginTop - TOP_TITLE_HEIGHT));
}
