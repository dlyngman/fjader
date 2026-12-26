/**
 * What a violin's tooltip says of the bin under the pointer: beside its band and
 * its range, how much of its own curve lies below it. A density, which is what
 * is drawn, is a number per unit of the axis that nobody can judge; the width
 * shows it already.
 *
 * Worked out from the result in memory when a row is read, from the totals the
 * query gave and not from the smoothed curve, so it is about 50% on the median.
 * Pure: `Violin` hands the marks one function for curves and bars alike.
 */
import { shareText } from '$lib/interactors/other-tooltip';
import { exactAlias } from '$lib/sql/double-column';
import type { DataAccessor } from '$lib/data/DataAccessor';
import type { Transform } from '$lib/types';
import { LANE_COLUMN } from '$lib/transforms/lane-code';
import { isBinStatTransform } from '$lib/transforms';
import { dividedBy, massOf } from '../lifecycle/distribution-axis';
import type { ResultRows } from '../lifecycle/picked-row';
import { buildExpressionLabel, type TipNames } from './channel-field-map';

/** The rows of a count; or of a sum, whose share is of what it adds up. */
export type ShareKey = 'percentile' | 'share below';

export interface ViolinTip {
	/** What its spread is called, as drawn: `density`, `rate`, `count`, `avg(mass)`. */
	readonly spread: string;
	/** Whether the share takes the place of the spread, unless `tip` asks for it. */
	readonly hidesSpread: boolean;
	/** What of its curve lies below a bin is called; null where bins do not add up to a whole. */
	readonly share: ShareKey | null;
	/** Whether the query divided each total by its bin's width (binStat). */
	readonly perWidth: boolean;
}

/** Transforms after which a lane's bins still add up to all of it. */
const KEEPS_TOTALS = new Set(['kde', 'binStat', 'topN', 'filter', 'dense', 'rank']);

export function violinTip(spread: unknown, transforms: readonly Transform[]): ViolinTip {
	const mass = massOf(spread);
	const divided = dividedBy(transforms);
	const adds = mass !== null && transforms.every((t) => KEEPS_TOTALS.has(t.type));
	const share = !adds ? null : mass === 'count' ? 'percentile' : 'share below';
	const label = typeof spread === 'string' ? spread : buildExpressionLabel(spread);
	return {
		spread: divided ?? (label === 'count()' ? 'count' : (label ?? 'spread')),
		hidesSpread: divided !== null && share !== null,
		share,
		perWidth: transforms.some(isBinStatTransform)
	};
}

/**
 * The names a violin's `tip` may hold that no query has: whichever its spread
 * and share are now, so a `stat` that changes does not send one to the database.
 */
export function violinTipNames(tip: ViolinTip): TipNames {
	return {
		fields: { spread: tip.spread },
		derived: ['percentile', 'share below', 'density', 'rate']
	};
}

/** The result under what JS transforms laid over it: kde() leaves its totals there. */
function resultOf(data: DataAccessor): DataAccessor {
	let at = data;
	while ('base' in at) at = at.base;
	return at;
}

/**
 * How much of row `row`'s curve lies below the middle of its bin, 0 to 1: the
 * bins below it and half of its own, over all of them. Of its own lane and facet
 * only, whatever total a density is divided by. Null where that is not known: a
 * bin window's result (`windowed`) holds the bins around the view only; a value
 * below zero; a curve of nothing.
 *
 * One pass over the lane's bins of a padded grid, by stride; over the result's
 * where it is none, whose rows need not come lane by lane.
 */
export function shareBelow(
	{ data, bins }: ResultRows,
	row: number,
	bin: 'x' | 'y',
	perWidth: boolean
): number | null {
	if (!bins || bins.windowed) return null;
	const result = resultOf(data);
	const column = (name: string) => result.getColumn(name) as ArrayLike<number> | null;
	const edge = (name: string) =>
		('binEdges' in result ? result.binEdges(name) : null) ?? column(name);
	const totals = column(exactAlias('spread')) ?? column('spread');
	const lanes = column(LANE_COLUMN);
	const lower = edge(`${bin}1`);
	const upper = perWidth ? edge(`${bin}2`) : null;
	if (!totals || !lanes || !lower || (perWidth && !upper)) return null;
	const facets = column('__facet');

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
		if (lanes[i] !== lanes[row] || (facets && facets[i] !== facets[row])) continue;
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

/** A share as a tooltip writes it: all of it only where nothing is left above. */
function percentText(share: number): string {
	const text = shareText(share, 1);
	return text === '100%' && share < 1 ? '>99%' : text;
}

/**
 * A picked row with its share, and without the spread that takes the place of;
 * where the share is not known, with its spread. `asked`: the names `tip` lists,
 * null for the default.
 */
export function withShare(
	row: Record<string, unknown>,
	share: number | null,
	tip: ViolinTip,
	asked: readonly string[] | null
): Record<string, unknown> {
	if (tip.share === null || share === null) return row;
	const out = { ...row, [tip.share]: percentText(share) };
	if (tip.hidesSpread && !asked?.includes(tip.spread)) delete out.spread;
	return out;
}
