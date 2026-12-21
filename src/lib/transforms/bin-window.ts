/**
 * A binned channel's window: the bins in view, and the source rows that fill them.
 */

import type { ExprNode } from '@uwdata/mosaic-sql';
import type { BinPadding, BinWindow, NumericBinPadding, TimeBinPadding } from '$lib/types';
import { binEdgeExactSQL, binEdgeSQL, numericBinEdgeSQL } from '$lib/sql/bin';
import { rawSql, sqlNumber } from './shared';

/**
 * Every bin, as `d.k`: an index for numeric bins, a bucket start for time
 * buckets. Time buckets come from `time_bucket` itself over the field's
 * extent, so they are exactly the buckets the query's own expression makes,
 * months and years included, which are not a fixed width.
 */
export function binSource(bin: BinPadding, window: BinWindow | null = null): string {
	if (bin.kind === 'number') {
		const [k0, k1] = numericWindowBins(bin, window);
		return `range(${k0}, ${k1 + 1}) AS d(k)`;
	}
	const [lo, hi] = timeWindowMs(bin, window);
	const first = `time_bucket(${bin.interval}, epoch_ms(${lo}))`;
	const last = `time_bucket(${bin.interval}, epoch_ms(${hi}))`;
	return `range(${first}, ${last} + ${bin.interval}, ${bin.interval}) AS d(k)`;
}

/**
 * The first and last numeric bin index a window touches, clipped to the bins
 * that exist. Bin k spans [min + alpha·k, min + alpha·(k + 1)); no window: all.
 */
function numericWindowBins(bin: NumericBinPadding, window: BinWindow | null): [number, number] {
	const last = bin.count - 1;
	if (!window) return [0, last];
	const clamp = (k: number) => Math.min(last, Math.max(0, k));
	const k0 = clamp(Math.floor((window[0] - bin.min) / bin.alpha));
	const k1 = clamp(Math.ceil((window[1] - bin.min) / bin.alpha) - 1);
	return [k0, Math.max(k0, k1)];
}

/**
 * A time window clipped to the field's extent, in whole ms: the bucket of each
 * end is taken in SQL (`time_bucket`), so months and years stay exact.
 */
function timeWindowMs(bin: TimeBinPadding, window: BinWindow | null): [number, number] {
	if (!window) return [Math.round(bin.minMs), Math.round(bin.maxMs)];
	const lo = Math.max(bin.minMs, Math.min(bin.maxMs, window[0]));
	const hi = Math.max(lo, Math.min(bin.maxMs, window[1]));
	return [Math.round(lo), Math.round(hi)];
}

/**
 * About how many bins a window holds: exact for numeric bins; for time, the
 * extent's estimate scaled to the window (months and years are not a fixed
 * width), plus the two buckets an end can straddle. What the row limit is
 * checked against, and so what a path's bin cap must bound (windowPaddedBins).
 */
export function windowBinCount(bin: BinPadding, window: BinWindow | null): number {
	if (!window) return bin.count;
	if (bin.kind === 'number') {
		const [k0, k1] = numericWindowBins(bin, window);
		return k1 - k0 + 1;
	}
	const span = bin.maxMs - bin.minMs;
	if (!(span > 0)) return bin.count;
	const [lo, hi] = timeWindowMs(bin, window);
	return Math.min(bin.count, Math.ceil((bin.count * (hi - lo)) / span) + 2);
}

/**
 * The bins a window is on: x's when x is binned (a mark binned on both axes
 * windows x), else the only binned axis's.
 */
function windowedBin(bins: Record<string, BinPadding>): BinPadding | undefined {
	return bins.x1 ?? bins.x2 ?? bins.x ?? Object.values(bins)[0];
}

/**
 * A row filter on the bin source for a base read over a window: aggregate only
 * the rows the window's bins can hold, rather than every row of the extent and
 * then drop the rest at the padding's join. One bin WIDER than the window on
 * each side, so no row of a window's bin is cut by rounding at an edge; the
 * LEFT JOIN from the window's bins drops the extra bins anyway. Snapped with
 * the padding's own arithmetic (index for numeric, `time_bucket` for time).
 *
 * Base reads only: a preagg table holds bins, not the source column (its reads
 * keep the window's bins at the padding instead). Null without a window or
 * bins.
 */
export function binWindowSourceFilter(
	bins: Record<string, BinPadding> | null | undefined,
	window: BinWindow | null | undefined
): ExprNode | null {
	if (!bins || !window) return null;
	const bin = windowedBin(bins);
	if (!bin) return null;
	if (bin.kind === 'number') {
		const [k0, k1] = numericWindowBins(bin, window);
		const lo = numericBinEdgeSQL(bin.min, bin.alpha, 0, String(k0 - 1));
		const hi = numericBinEdgeSQL(bin.min, bin.alpha, 0, String(k1 + 2));
		return rawSql(`(${bin.source} >= ${lo} AND ${bin.source} < ${hi})`) as ExprNode;
	}
	const [lo, hi] = timeWindowMs(bin, window);
	const first = `time_bucket(${bin.interval}, epoch_ms(${lo})) - ${bin.interval}`;
	const last = `time_bucket(${bin.interval}, epoch_ms(${hi})) + (${bin.interval}) * 2`;
	return rawSql(`(${bin.source} >= ${first} AND ${bin.source} < ${last})`) as ExprNode;
}

/**
 * Keep a padded table's rows to the window's bins: `edge` is the row's bin
 * edge as the table holds it. Numeric bins by index, recovered from the edge
 * as binMatch does; time bins by the edges of the window's first and last
 * buckets, computed by the same expression as the rows', so the REALs compare
 * exactly.
 */
export function binWindowFilter(
	bin: BinPadding,
	edge: string,
	window: BinWindow,
	/** The row's exact edge (sql/bin's BIN_EDGE_PREFIX), where the table's read has it. */
	exactEdge: string | null = null
): string {
	if (bin.kind === 'number') {
		const [k0, k1] = numericWindowBins(bin, window);
		const k = `round((CAST(${edge} AS DOUBLE) - ${sqlNumber(bin.min)}) / ${sqlNumber(bin.alpha)} - ${bin.offset})`;
		return `${k} BETWEEN ${k0} AND ${k1}`;
	}
	const [lo, hi] = timeWindowMs(bin, window);
	const firstBucket = `time_bucket(${bin.interval}, epoch_ms(${lo}))`;
	const lastBucket = `time_bucket(${bin.interval}, epoch_ms(${hi}))`;
	if (exactEdge) {
		// By the exact edges: far from the origin the buckets either side of
		// the window share its ends' f32, and would be kept with it.
		return `${exactEdge} BETWEEN ${binEdgeExactSQL(bin, firstBucket)} AND ${binEdgeExactSQL(bin, lastBucket)}`;
	}
	return `${edge} BETWEEN ${binEdgeSQL(bin, firstBucket)} AND ${binEdgeSQL(bin, lastBucket)}`;
}

/**
 * Whether the result row's edge `edge` is bin `d.k`. Numeric bins match by
 * index, recovered from the edge: the edge is a REAL in the result (and in a
 * preagg table), so comparing it to an edge computed here could miss by a
 * rounding. A time edge is computed by the same expression on both sides, so
 * the REALs are equal.
 */
export function binMatch(bin: BinPadding, edge: string): string {
	if (bin.kind === 'number') {
		// The offset inside the round: a centre's (0.5) index is round(i + 0.5 − 0.5),
		// where round(i + 0.5) − 0.5 is never a whole k.
		return `round((CAST(${edge} AS DOUBLE) - ${sqlNumber(bin.min)}) / ${sqlNumber(bin.alpha)} - ${bin.offset}) = d.k`;
	}
	return `${edge} = ${binEdgeSQL(bin, 'd.k')}`;
}
