/**
 * Which of a rect's four channels travel between two results, and which are its
 * rows' own: a function of its axes alone, apart from the driver whose commit
 * it is, so it can be told without a GPU.
 *
 * On a band axis (categories, or a histogram's bins) the measure axis's two
 * edges travel. The band axis's own never do: they hold a category's id, or a
 * bin's edges, and a blend of two ids is a third category's.
 *
 * A violin's bars (`spreads`) are bins along one axis, and across the bands of
 * the other: there the first channel holds the row's LANE (gpu/lane-code.ts),
 * an id like any other, and the second its spread. Only the spread travels.
 */

/** A rect's channels, in the order of its bindings: x0, x1, y0, y1. */
export type RectChannel = 'x0' | 'x1' | 'y0' | 'y1';

export interface RectColumns {
	/** Interpolated from what is drawn to the new result, on the value axis's scale. */
	readonly travels: readonly RectChannel[];
	/** Written as they are; a cut or a hold hands each row's on to its pieces. */
	readonly fixed: readonly RectChannel[];
	/** The binned or band axis's pair: what a rebin's cut writes the pieces' edges to. */
	readonly edges: readonly [RectChannel, RectChannel] | null;
}

const PAIR = { x: ['x0', 'x1'], y: ['y0', 'y1'] } as const;

export function rectColumns(bandAxis: 'x' | 'y' | null, spreads: boolean): RectColumns {
	return bandAxis === null ? NOTHING_TRAVELS : (spreads ? OF_VIOLINS : OF_BARS)[bandAxis];
}

const NOTHING_TRAVELS: RectColumns = {
	travels: [],
	fixed: ['x0', 'x1', 'y0', 'y1'],
	edges: null
};
const OF_BARS: Record<'x' | 'y', RectColumns> = {
	x: { travels: PAIR.y, fixed: PAIR.x, edges: PAIR.x },
	y: { travels: PAIR.x, fixed: PAIR.y, edges: PAIR.y }
};
const OF_VIOLINS: Record<'x' | 'y', RectColumns> = {
	x: { travels: ['y1'], fixed: ['x0', 'x1', 'y0'], edges: PAIR.x },
	y: { travels: ['x1'], fixed: ['y0', 'y1', 'x0'], edges: PAIR.y }
};
