/**
 * What the tooltip of a distribution (a kde(), a histogram of density or rate, a
 * violin) says of the bin under the pointer: how much of its own curve lies below
 * it. A density is a number per unit of the axis: beside it where an axis shows
 * it, in its place on a violin, whose width has none.
 *
 * Worked out from the result in memory when a row is read, from the totals the
 * query gave and not from the smoothed curve, so it is about 50% on the median.
 * Pure: `Violin` and `MarkHost.mountTooltip` hand it to the marks.
 */
import { shareText } from '$lib/interactors/other-tooltip';
import { exactAlias } from '$lib/sql/double-column';
import type { DataAccessor } from '$lib/data/DataAccessor';
import type { Transform } from '$lib/types';
import { isBinStatTransform } from '$lib/transforms';
import { binnedValueAxis, dividedBy, massOf } from '../lifecycle/distribution-axis';
import type { ResultRows } from '../lifecycle/picked-row';
import { buildExpressionLabel, type TipNames } from './channel-field-map';

/** The rows of a count; or of a sum, whose share is of what it adds up. */
export type ShareKey = 'percentile' | 'share below';

/** Where in a result a curve's bins are. */
export interface BinColumns {
	/** The total a bin. */
	readonly value: string;
	/** The axis its bins are on: their edges are `x1` and `x2`, or `y1` and `y2`. */
	readonly bin: 'x' | 'y';
	/** What tells one curve from another; null for a single one. */
	readonly series: string | null;
	/** Whether the query divided each total by its bin's width (binStat). */
	readonly perWidth: boolean;
}

/** Transforms after which a curve's bins still add up to all of it, in the channel its total is on. */
const KEEPS_TOTALS = new Set(['kde', 'binStat', 'topN', 'filter', 'dense', 'rank', 'stack']);

/** What the share of a curve of `value` is called; null where its bins do not add up to a whole. */
function shareKey(value: unknown, transforms: readonly Transform[]): ShareKey | null {
	const mass = massOf(value);
	if (mass === null || !transforms.every((t) => KEEPS_TOTALS.has(t.type))) return null;
	return mass === 'count' ? 'percentile' : 'share below';
}

/**
 * Names no query has, whichever of them the tooltip shows now: so a `stat` that
 * changes does not send one to the database.
 */
const DERIVED = ['percentile', 'share below', 'density', 'rate'];

// --- A curve or a histogram over a value axis ---

export interface CurveTip {
	/** Its value channels by what they are drawn as, `density` or `rate`; none for counts. */
	readonly fields: Record<string, string>;
	readonly share: ShareKey | null;
	readonly columns: BinColumns;
}

/**
 * What the tooltip of a mark over a value axis adds, or null where it is no
 * distribution: no kde() and no stat, no bins, or a violin (violinTip). `series`:
 * the channel its curves are told apart by.
 */
export function curveTip(
	select: Record<string, unknown>,
	transforms: readonly Transform[],
	series: string | null
): CurveTip | null {
	const perWidth = transforms.some(isBinStatTransform);
	if (!perWidth && !transforms.some((t) => t.type === 'kde')) return null;
	const binned = binnedValueAxis(select);
	if (!binned) return null;
	const { value: axis } = binned;
	// An area's or a bar's floor is no value of it, unless it is one of the data's.
	const channels = [axis, `${axis}2`, `${axis}1`].filter(
		(ch) => select[ch] != null && typeof select[ch] !== 'number'
	);
	if (channels.length === 0) return null;
	const name = dividedBy(transforms);
	return {
		fields: name ? Object.fromEntries(channels.map((ch) => [ch, name])) : {},
		share: shareKey(select[channels[0]], transforms),
		columns: { value: channels[0], bin: axis === 'x' ? 'y' : 'x', series, perWidth }
	};
}

/** The names `tip` may hold on such a mark that no query has; undefined where it is none. */
export function curveTipNames(
	select: Record<string, unknown>,
	transforms: readonly Transform[]
): TipNames | undefined {
	const tip = curveTip(select, transforms, null);
	return tip ? { fields: tip.fields, derived: DERIVED } : undefined;
}

// --- A violin ---

export interface ViolinTip {
	/** What its spread is called, as drawn: `density`, `rate`, `count`, `avg(mass)`. */
	readonly spread: string;
	/** Whether the share takes the place of the spread, unless `tip` asks for it. */
	readonly hidesSpread: boolean;
	readonly share: ShareKey | null;
	readonly perWidth: boolean;
}

export function violinTip(spread: unknown, transforms: readonly Transform[]): ViolinTip {
	const divided = dividedBy(transforms);
	const share = shareKey(spread, transforms);
	const label = typeof spread === 'string' ? spread : buildExpressionLabel(spread);
	return {
		spread: divided ?? (label === 'count()' ? 'count' : (label ?? 'spread')),
		hidesSpread: divided !== null && share !== null,
		share,
		perWidth: transforms.some(isBinStatTransform)
	};
}

/** The names a violin's `tip` may hold that no query has. */
export function violinTipNames(tip: ViolinTip): TipNames {
	return { fields: { spread: tip.spread }, derived: DERIVED };
}

/**
 * A picked row with its share, and without the spread that takes the place of;
 * where the share is not known, with its spread. `asked`: the names `tip` lists,
 * null for the default.
 */
export function withViolinShare(
	row: Record<string, unknown>,
	share: number | null,
	tip: ViolinTip,
	asked: readonly string[] | null
): Record<string, unknown> {
	const out = withShare(row, share, tip.share);
	if (out !== row && tip.hidesSpread && !asked?.includes(tip.spread)) delete out.spread;
	return out;
}

// --- The share ---

/** The result under what JS transforms laid over it: kde() leaves its totals there. */
function resultOf(data: DataAccessor): DataAccessor {
	let at = data;
	while ('base' in at) at = at.base;
	return at;
}

const columnOf = (result: DataAccessor, name: string) =>
	result.getColumn(name) as ArrayLike<number> | null;

/** A time bin's edges exactly, counted from the scale's origin, where the result has them. */
const exactEdges = (result: DataAccessor, name: string) =>
	'binEdges' in result ? result.binEdges(name) : null;

/**
 * How much of row `row`'s curve lies below the middle of its bin, 0 to 1: the
 * bins below it and half of its own, over all of them. Of its own series and
 * facet only, whatever total a density is divided by, and whatever it is stacked
 * on. Null where that is not known: a bin window's result (`windowed`) holds the
 * bins around the view only; a value below zero; a curve of nothing.
 *
 * One pass over the curve's bins of a padded grid, by stride; over the result's
 * where it is none, whose rows need not come curve by curve.
 */
export function shareBelow(
	{ data, bins }: ResultRows,
	row: number,
	{ value, bin, series, perWidth }: BinColumns
): number | null {
	if (!bins || bins.windowed) return null;
	const result = resultOf(data);
	const edge = (name: string) => exactEdges(result, name) ?? columnOf(result, name);
	const totals = columnOf(result, exactAlias(value)) ?? columnOf(result, value);
	const curves = series === null ? null : columnOf(result, series);
	const lower = edge(`${bin}1`);
	const upper = perWidth ? edge(`${bin}2`) : null;
	if (!totals || !lower || (series !== null && !curves) || (perWidth && !upper)) return null;
	const facets = columnOf(result, '__facet');

	const { layout } = bins;
	let [first, step, end] = [0, 1, result.length];
	if (layout.kind === 'grid') {
		const cells = layout.bins * layout.series;
		const start = row - (row % cells);
		[first, step, end] = [start + ((row - start) % layout.series), layout.series, start + cells];
	}
	let below = 0;
	let own = 0;
	let whole = 0;
	for (let i = first; i < end; i += step) {
		if (curves && curves[i] !== curves[row]) continue;
		if (facets && facets[i] !== facets[row]) continue;
		const total = upper ? totals[i] * (upper[i] - lower[i]) : totals[i];
		// A gap, or the rows with no value to bin.
		if (Number.isNaN(total) || Number.isNaN(lower[i])) continue;
		if (total < 0) return null;
		whole += total;
		if (i === row) own = total;
		else if (lower[i] < lower[row]) below += total;
	}
	return whole > 0 ? (below + own / 2) / whole : null;
}

/**
 * Which row of the result a looked-up one is a copy of, or null: its curve's bin
 * whose lower edge is nearest, both in the scale's own units. A copy has a time
 * edge exactly or, made in JS, as an f32 with its query's origin added back
 * (tooltip-copy.ts), so the two are near and need not be equal.
 *
 * For a mark whose tooltip is looked up in a table: a pick gives the number.
 */
export function resultRowOf(
	{ data, origins }: ResultRows,
	found: Record<string, unknown>,
	{ bin, series }: BinColumns
): number | null {
	const result = resultOf(data);
	const at = found[`${bin}1`];
	const exact = exactEdges(result, `${bin}1`);
	const lower = exact ?? columnOf(result, `${bin}1`);
	const curves = series === null ? null : columnOf(result, series);
	if (typeof at !== 'number' || !lower || (series !== null && !curves)) return null;
	const facets = columnOf(result, '__facet');
	const origin = exact ? 0 : (origins[bin] ?? 0);
	let nearest = -1;
	let distance = Infinity;
	for (let i = 0; i < result.length; i++) {
		if (curves && curves[i] !== found[series!]) continue;
		if (facets && facets[i] !== found.__facet) continue;
		const d = Math.abs(lower[i] + origin - at);
		if (d < distance) {
			nearest = i;
			distance = d;
		}
	}
	return nearest < 0 ? null : nearest;
}

/** A share as a tooltip writes it: all of it only where nothing is left above. */
function percentText(share: number): string {
	const text = shareText(share, 1);
	return text === '100%' && share < 1 ? '>99%' : text;
}

/** `row` with its share under `key`; itself where there is none. */
export function withShare(
	row: Record<string, unknown>,
	share: number | null,
	key: ShareKey | null
): Record<string, unknown> {
	return key === null || share === null ? row : { ...row, [key]: percentText(share) };
}
