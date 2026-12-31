import type { Margin } from '$lib/types';

/** A chart's margins where neither it nor its app says otherwise: room for anything it may draw there. */
export const DEFAULT_MARGIN: Readonly<Margin> = { top: 30, right: 50, bottom: 35, left: 75 };

/** What a chart in a figure draws around its plot. */
export interface Surroundings {
	/** Its axes that are drawn, not those a neighbour says. */
	bottomAxis: boolean;
	leftAxis: boolean;
	/** The y title above the plot (`titlePlacement="top"`), of an axis that is drawn. */
	topTitle: boolean;
	topLegend: boolean;
	rightLegend: boolean;
	/** The pointer's values, above the plot (x) and to its right (y). */
	xLabel: boolean;
	yLabel: boolean;
}

/**
 * At a side where it draws nothing. An axis keeps its end labels whole there
 * (axis-shader's withinCell), and a gesture's readout goes inside the plot.
 */
const CLEAR = { x: 8, y: 6 };

/**
 * A chart's margins in a figure, by what it draws there. By what it declares,
 * never by its data, so a plot does not move as data comes.
 */
export function figureMargin(has: Surroundings): Margin {
	return {
		top: has.topTitle || has.topLegend || has.xLabel ? DEFAULT_MARGIN.top : CLEAR.y,
		right: has.rightLegend || has.yLabel ? DEFAULT_MARGIN.right : CLEAR.x,
		bottom: has.bottomAxis ? DEFAULT_MARGIN.bottom : CLEAR.y,
		left: has.leftAxis ? DEFAULT_MARGIN.left : CLEAR.x
	};
}
