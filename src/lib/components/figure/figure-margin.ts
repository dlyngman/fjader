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

/** Clear of the next plot: a gesture's readout above the plot, half a tick label at a side's end. */
const CLEAR = 14;
/** At a side with no axis over one that has: half of a label centred on the first or last tick (`100,000`, `12:00 PM`). */
const HALF_LABEL = 24;

/**
 * A chart's margins in a figure, by what it draws there. By what it declares,
 * never by its data, so a plot does not move as data comes.
 */
export function figureMargin(has: Surroundings): Margin {
	const side = has.bottomAxis ? HALF_LABEL : CLEAR;
	return {
		top: has.topTitle || has.topLegend || has.xLabel ? DEFAULT_MARGIN.top : CLEAR,
		right: has.rightLegend || has.yLabel ? DEFAULT_MARGIN.right : side,
		bottom: has.bottomAxis ? DEFAULT_MARGIN.bottom : CLEAR,
		left: has.leftAxis ? DEFAULT_MARGIN.left : side
	};
}
