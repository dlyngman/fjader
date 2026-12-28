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
