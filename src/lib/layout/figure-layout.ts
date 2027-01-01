/**
 * Where the charts of a `<Figure>` go: its tree of rows, columns and grids to a
 * rectangle a chart, and the margins that line their plots up. Plain functions
 * over numbers: no DOM, no state (components/figure holds those).
 */
import type { Margin } from '$lib/types';

/**
 * A row's height or a column's width: a number (or `'2fr'`) is a share of what
 * is left, `'80px'` is fixed. No bare number is ever pixels.
 */
export type Track = number | `${number}fr` | `${number}px`;

export interface FigureRect {
	x: number;
	y: number;
	width: number;
	height: number;
}

/** A chart, or a grid of nodes filled row by row: a row is all columns, a column has one. */
export type FigureNode<Id> =
	| { kind: 'chart'; id: Id }
	| {
			kind: 'grid';
			columns: number;
			children: readonly FigureNode<Id>[];
			widths?: readonly Track[];
			heights?: readonly Track[];
			/** Between tracks, px. */
			gap: number;
	  };
type FigureGrid<Id> = Extract<FigureNode<Id>, { kind: 'grid' }>;

/** A row of charts nobody gave a height: as a chart outside a figure. */
export const ROW_HEIGHT = 250;

/** What a track asks for, or null for what is no track (`'80'`, `'20%'`, 0). */
export function parseTrack(track: unknown): { px: number } | { share: number } | null {
	if (typeof track === 'number')
		return track > 0 && Number.isFinite(track) ? { share: track } : null;
	const match = typeof track === 'string' ? /^\s*(\d*\.?\d+)(px|fr)\s*$/.exec(track) : null;
	if (!match) return null;
	const n = Number(match[1]);
	if (match[2] === 'px') return { px: n };
	return n > 0 ? { share: n } : null;
}

const columnsOf = (grid: FigureGrid<unknown>) => Math.max(1, Math.floor(grid.columns) || 1);

function rowsOf<Id>(grid: FigureGrid<Id>): FigureNode<Id>[][] {
	const columns = columnsOf(grid);
	const rows: FigureNode<Id>[][] = [];
	for (let i = 0; i < grid.children.length; i += columns)
		rows.push(grid.children.slice(i, i + columns));
	return rows;
}

const gaps = (n: number, gap: number) => Math.max(0, n - 1) * gap;

/** A node's height when nothing gives it one: ROW_HEIGHT a row of charts, fixed tracks as they are. */
export function naturalHeight<Id>(node: FigureNode<Id>): number {
	if (node.kind === 'chart') return ROW_HEIGHT;
	const rows = rowsOf(node);
	return rows.reduce(
		(sum, row, i) => {
			const track = parseTrack(node.heights?.[i]);
			return sum + (track && 'px' in track ? track.px : Math.max(...row.map(naturalHeight)));
		},
		gaps(rows.length, node.gap)
	);
}

/** `n` tracks over `size`: the fixed ones, then what is left by share. `missing`: a share not given. */
function trackSizes(
	n: number,
	tracks: readonly Track[] | undefined,
	size: number,
	gap: number,
	missing: (i: number) => number
): number[] {
	const asked = Array.from(
		{ length: n },
		(_, i) => parseTrack(tracks?.[i]) ?? { share: missing(i) }
	);
	let left = size - gaps(n, gap);
	let shares = 0;
	for (const track of asked) {
		if ('px' in track) left -= track.px;
		else shares += track.share;
	}
	const each = shares > 0 ? Math.max(0, left) / shares : 0;
	return asked.map((track) => ('px' in track ? track.px : track.share * each));
}

/**
 * Each chart's rectangle in a figure `width` × `height`, in whole pixels: a
 * chart's edge is rounded, not its size, so charts that share an edge still do.
 *
 * A row with no height of its own takes a share by what it holds: a column of
 * two charts beside single ones gets two rows' worth.
 */
export function figureRects<Id>(
	root: FigureNode<Id>,
	width: number,
	height: number
): Map<Id, FigureRect> {
	const out = new Map<Id, FigureRect>();
	const place = (node: FigureNode<Id>, x: number, y: number, w: number, h: number): void => {
		if (node.kind === 'chart') {
			const left = Math.round(x);
			const top = Math.round(y);
			out.set(node.id, {
				x: left,
				y: top,
				width: Math.max(0, Math.round(x + w) - left),
				height: Math.max(0, Math.round(y + h) - top)
			});
			return;
		}
		const rows = rowsOf(node);
		const widths = trackSizes(columnsOf(node), node.widths, w, node.gap, () => 1);
		const heights = trackSizes(
			rows.length,
			node.heights,
			h,
			node.gap,
			(i) => Math.max(...rows[i].map(naturalHeight)) / ROW_HEIGHT
		);
		let top = y;
		rows.forEach((row, r) => {
			let left = x;
			row.forEach((child, c) => {
				place(child, left, top, widths[c], heights[r]);
				left += widths[c] + node.gap;
			});
			top += heights[r] + node.gap;
		});
	};
	place(root, 0, 0, width, height);
	return out;
}

/** Edges this near are one: two sums of the same tracks may round apart. */
const SAME_EDGE = 1;

/**
 * The margins that line plots up: charts that share an edge of the figure's
 * layout take the widest margin any of them asked for on that side. By edge,
 * not by column, so a chart spanning two columns lines up with the one under
 * its left end and the one under its right end.
 *
 * `asked` is what each chart needs by itself. Never what this gave it: fed
 * back, a margin could only grow.
 */
export function alignedMargins<Id>(
	rects: ReadonlyMap<Id, FigureRect>,
	asked: ReadonlyMap<Id, Margin>
): Map<Id, Margin> {
	const out = new Map<Id, Margin>();
	for (const [id, margin] of asked) if (rects.has(id)) out.set(id, { ...margin });
	const align = (side: keyof Margin, edge: (r: FigureRect) => number) => {
		const charts = [...out.keys()]
			.map((id) => ({ id, at: edge(rects.get(id)!) }))
			.sort((a, b) => a.at - b.at);
		for (let from = 0; from < charts.length; ) {
			let to = from + 1;
			while (to < charts.length && charts[to].at - charts[from].at <= SAME_EDGE) to++;
			const group = charts.slice(from, to);
			const widest = Math.max(...group.map(({ id }) => asked.get(id)![side]));
			for (const { id } of group) out.get(id)![side] = widest;
			from = to;
		}
	};
	align('left', (r) => r.x);
	align('right', (r) => r.x + r.width);
	align('top', (r) => r.y);
	align('bottom', (r) => r.y + r.height);
	return out;
}

/** An axis a chart declares: hidden or not, it is what a neighbour's is compared with. */
export interface FigureAxis {
	/** What it is on: charts with the same one share the axis. */
	scale: unknown;
	/** Its tickFormat: the same scale written otherwise is another axis. */
	format: unknown;
}

/** A chart's bottom (x) and left (y) axes; null: it declares none there. */
export interface FigureAxes {
	x: FigureAxis | null;
	y: FigureAxis | null;
}

/** Whether something is so of a chart's x and of its y axis. */
export type PerAxis<T> = { x: T; y: T };

type Side = 'above' | 'below' | 'left' | 'right';

/**
 * The chart right beside another, when the two plots span the same: the same
 * left and right edges above or below it, the same top and bottom at its left
 * or right. Null where another chart comes between, or none does.
 */
function neighbour<Id>(
	placed: readonly (readonly [Id, FigureRect])[],
	[id, r]: readonly [Id, FigureRect],
	side: Side
): Id | null {
	const stacked = side === 'above' || side === 'below';
	// Along the way there (at, size), and across it.
	const at = (o: FigureRect) => (stacked ? [o.y, o.height] : [o.x, o.width]);
	const across = (o: FigureRect) => (stacked ? [o.x, o.width] : [o.y, o.height]);
	const [from, size] = at(r);
	const [edge, span] = across(r);
	const ahead = side === 'below' || side === 'right';
	let best: Id | null = null;
	let bestGap = Infinity;
	let same = false;
	for (const [otherId, o] of placed) {
		if (otherId === id) continue;
		const [start, length] = across(o);
		if (start >= edge + span - SAME_EDGE || start + length <= edge + SAME_EDGE) continue;
		const [oFrom, oSize] = at(o);
		const gap = ahead ? oFrom - (from + size) : from - (oFrom + oSize);
		if (gap < -SAME_EDGE || gap >= bestGap) continue;
		best = otherId;
		bestGap = gap;
		same = Math.abs(start - edge) <= SAME_EDGE && Math.abs(length - span) <= SAME_EDGE;
	}
	return same ? best : null;
}

/** The charts there is room for: one with none is in nobody's way and says nothing. */
const withRoom = <Id>(rects: ReadonlyMap<Id, FigureRect>) =>
	[...rects].filter(([, r]) => r.width > 0 && r.height > 0);

/**
 * The axes a neighbour says already: a chart's x axis by the chart right under
 * it, its y axis by the one right to its left, where the two plots span the
 * same and declare the same axis.
 *
 * Declared is enough, drawn or not: a neighbour's axis that is not drawn is
 * itself left to a chart further on, so a whole stack is said by its last.
 *
 * A chart not in `axes` (a facet grid) leaves nothing and covers nothing, but
 * is still in between.
 */
export function coveredAxes<Id>(
	rects: ReadonlyMap<Id, FigureRect>,
	axes: ReadonlyMap<Id, FigureAxes>
): Map<Id, PerAxis<boolean>> {
	const placed = withRoom(rects);
	const out = new Map<Id, PerAxis<boolean>>();
	for (const chart of placed) {
		const [id] = chart;
		const own = axes.get(id);
		if (!own) continue;
		const says = (axis: 'x' | 'y', side: Side) => {
			const next = neighbour(placed, chart, side);
			const a = own[axis];
			const b = next === null ? null : axes.get(next)?.[axis];
			return !!a && !!b && a.scale === b.scale && a.format === b.format;
		};
		out.set(id, { x: says('x', 'below'), y: says('y', 'left') });
	}
	return out;
}

/**
 * Where the pointer's value on a shared axis is said, once, opposite the axis:
 * its x above the first of a stack on one scale, its y to the right of the last
 * of a row. `shared`: the scale each chart shares with another of the figure, or
 * null. Two stacks side by side on one scale each say it, over their own line.
 */
export function valueEnds<Id>(
	rects: ReadonlyMap<Id, FigureRect>,
	shared: ReadonlyMap<Id, PerAxis<unknown>>
): Map<Id, PerAxis<boolean>> {
	const placed = withRoom(rects);
	const out = new Map<Id, PerAxis<boolean>>();
	for (const chart of placed) {
		const [id] = chart;
		const own = shared.get(id);
		if (!own) continue;
		const ends = (axis: 'x' | 'y', side: Side) => {
			if (!own[axis]) return false;
			const next = neighbour(placed, chart, side);
			return next === null || shared.get(next)?.[axis] !== own[axis];
		};
		out.set(id, { x: ends('x', 'above'), y: ends('y', 'right') });
	}
	return out;
}
