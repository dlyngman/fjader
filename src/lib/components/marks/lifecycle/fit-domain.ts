/**
 * What `fitDomain` fits, defined once for both of the ways it is computed.
 *
 * A fit is the extent of the fitted axis's channels over the rows the driving
 * axis's window keeps. It is computed either by the database, as a MIN/MAX
 * over the mark's query (`fitSelect` + `fitWindowWhere`), or, for a binned
 * mark, from the result the mark already holds (`windowedFit`). The channels,
 * the window predicate and the baseline are defined here so the two cannot
 * drift: the SQL builder and the JS pass read the same definitions.
 *
 * A NaN value (an empty bin of an `avg`, a gap in a line) is skipped by both.
 * DuckDB orders NaN above every number, so a plain MAX over a channel holding
 * one is NaN, which lost the fit for that channel: the SQL filters them out,
 * as the JS pass always did.
 */

import { cast, column, max, min, sql, type ExprValue, type FilterExpr } from '@uwdata/mosaic-sql';
import type { BinLayout } from './bin-layout';

/**
 * The channels whose extent is the fit, for `axis`: the axis and its two
 * edges as the mark selects them, plus the stacked edges a transform adds
 * (`y0`/`y1` from stackY).
 */
export function fitChannels(
	axis: 'x' | 'y',
	selected: Record<string, unknown>,
	transformChannels: readonly string[]
): string[] {
	const channels = [axis, `${axis}1`, `${axis}2`].filter((c) => c in selected);
	if (transformChannels.length > 0) {
		for (const ch of [`${axis}0`, `${axis}1`]) {
			if (transformChannels.includes(ch) && !channels.includes(ch)) channels.push(ch);
		}
	}
	return channels;
}

/**
 * The driving axis's window edges: a row is in the window when its upper edge
 * reaches the window's start and its lower edge does not pass its end, so a
 * bin the window cuts counts. Without both edges, the one channel is the
 * position.
 */
export function windowEdges(
	drivingChannels: readonly string[]
): { lower: string; upper: string } | { position: string } | null {
	const lower = drivingChannels.find((c) => c.endsWith('1'));
	const upper = drivingChannels.find((c) => c.endsWith('2'));
	if (lower && upper) return { lower, upper };
	return drivingChannels[0] ? { position: drivingChannels[0] } : null;
}

/** MIN/MAX of each fitted channel, as `min_<ch>`/`max_<ch>`. */
export function fitSelect(fitted: readonly string[], origin = 0): Record<string, ExprValue> {
	const select: Record<string, ExprValue> = {};
	for (const ch of fitted) {
		const lo = sql`${min(column(ch))} FILTER (WHERE NOT isnan(${column(ch)}))`;
		const hi = sql`${max(column(ch))} FILTER (WHERE NOT isnan(${column(ch)}))`;
		// Channels counted from a query's time origin: the scale's own seconds,
		// as a DOUBLE (a REAL plus the origin stays a REAL, as coarse as t0's).
		select[`min_${ch}`] = origin ? sql`CAST(${lo} AS DOUBLE) + ${origin}` : lo;
		select[`max_${ch}`] = origin ? sql`CAST(${hi} AS DOUBLE) + ${origin}` : hi;
	}
	return select;
}

/**
 * The window predicate in SQL; the same test `windowedFit` makes.
 *
 * The channels are REAL (castNumeric) and the window's ends are doubles.
 * Compared as they are, DuckDB casts the number down to REAL, so a window
 * end within one float32 step of an edge rounds onto it: at time offsets of
 * 3e7 s, a window starting 1 s after a bin's end still kept that bin. The
 * column cast up to DOUBLE is exact, and is the comparison JS makes.
 */
export function fitWindowWhere(
	drivingChannels: readonly string[],
	[viewLo, viewHi]: readonly [number, number],
	/** What the channels are counted from (QueryParts.timeOrigins): the view less it. */
	origin = 0
): FilterExpr | undefined {
	const lo = viewLo - origin;
	const hi = viewHi - origin;
	const edges = windowEdges(drivingChannels);
	if (!edges) return undefined;
	const exact = (ch: string) => cast(column(ch), 'DOUBLE');
	if ('lower' in edges) {
		return sql`${exact(edges.upper)} >= ${lo} AND ${exact(edges.lower)} <= ${hi}`;
	}
	return sql`${exact(edges.position)} BETWEEN ${lo} AND ${hi}`;
}

/** The extent from a `fitSelect` row: every finite min and max, across channels. */
export function extentFromFitRow(row: Record<string, unknown>): [number, number] | null {
	let lo = Infinity;
	let hi = -Infinity;
	for (const key in row) {
		const v = row[key];
		if (typeof v !== 'number' || !isFinite(v)) continue;
		if (key.startsWith('min_') && v < lo) lo = v;
		if (key.startsWith('max_') && v > hi) hi = v;
	}
	return lo <= hi ? [lo, hi] : null;
}

/** The room a fit leaves past each end of its data, as a share of its span. */
export const FIT_HEADROOM = 0.05;

/**
 * A fit given room past its ends: each end not at 0 (a baseline is meant to
 * be the edge) moves out by FIT_HEADROOM of the span, so the highest bar or a
 * flat line does not lie on the frame. The axis is not rounded while a fit is
 * on it (ContinuousDomain), so this is all the room there is, and the same
 * for any data. A linear value axis's: not a time axis's.
 */
export function withHeadroom([lo, hi]: readonly [number, number]): [number, number] {
	const pad = (hi - lo) * FIT_HEADROOM;
	if (!(pad > 0)) return [lo, hi];
	return [lo !== 0 ? lo - pad : lo, hi !== 0 ? hi + pad : hi];
}

/**
 * The least share of the axis a fit inside it may fill and still leave the
 * axis where it is (fitHolds).
 */
export const FIT_HOLD = 0.85;

/**
 * Whether a new fit leaves the axis where it is heading (`target`): inside it,
 * and filling at least FIT_HOLD of it. A fit follows the view continuously and
 * is not rounded (ContinuousDomain), so without this every correction after a
 * rebin (a window's result, the driving axis settling) nudged the axis by a
 * few per cent, each its own spring and tick crossfade. Data that outgrows the
 * axis, or shrinks well inside it (a rebin's change of unit), still moves it.
 */
export function fitHolds([lo, hi]: readonly [number, number], target: ArrayLike<number>): boolean {
	const span = target[1] - target[0];
	if (!(span > 0)) return false;
	return lo >= target[0] && hi <= target[1] && (hi - lo) / span >= FIT_HOLD;
}

/** The fit as registered: widened to include 0 when the mark draws from a zero baseline. */
export function withBaseline(
	[lo, hi]: readonly [number, number],
	zeroBaseline: boolean
): [number, number] {
	return zeroBaseline ? [Math.min(0, lo), Math.max(0, hi)] : [lo, hi];
}

/**
 * The fit from a binned result: the extent of `fitted` over the bins the
 * window keeps (`upper >= lo && lower <= hi`, as `fitWindowWhere`), or over
 * every bin with no window. Null when nothing in the window has a finite
 * extent, as the SQL fit's empty answer. A flat one (every value the same:
 * a day a bin of daily rows) is an extent: with a zero baseline it fits
 * [0, v], and without one FitDomain.apply leaves the axis as it is.
 *
 * The edges are ascending at stride `series`, and every facet repeats the
 * first facet's bins (`binLayout`), so the window's first and last bins are
 * found once, by binary search over the first facet, and only their runs are
 * read in each: O(log B + F × visible bins × S) values. No allocation.
 */
export function windowedFit(
	lower: ArrayLike<number>,
	upper: ArrayLike<number>,
	layout: BinLayout,
	fitted: readonly ArrayLike<number>[],
	window: readonly [number, number] | null
): [number, number] | null {
	const { series, bins, facets } = layout;
	const perFacet = bins * series;
	let first = 0;
	let last = bins - 1;
	if (window) {
		// First bin whose upper edge reaches the window's start.
		let a = 0;
		let b = bins;
		while (a < b) {
			const m = (a + b) >> 1;
			if (upper[m * series] >= window[0]) b = m;
			else a = m + 1;
		}
		first = a;
		// Last bin whose lower edge does not pass the window's end.
		a = -1;
		b = bins - 1;
		while (a < b) {
			const m = (a + b + 1) >> 1;
			if (lower[m * series] <= window[1]) a = m;
			else b = m - 1;
		}
		last = a;
	}
	let lo = Infinity;
	let hi = -Infinity;
	for (let f = 0; f < facets; f++) {
		const base = f * perFacet;
		const end = base + (last + 1) * series;
		for (let c = 0; c < fitted.length; c++) {
			const values = fitted[c];
			for (let r = base + first * series; r < end; r++) {
				const v = values[r];
				if (v < lo) lo = v;
				if (v > hi) hi = v;
			}
		}
	}
	return lo <= hi ? [lo, hi] : null;
}

/**
 * Whether a driving window is, for a fit, the one last fitted: about the
 * same width (within 5 %) and start (within 2 % of the width). A fit for it
 * would land where the last one did, so none is asked for. False when either
 * window has no width, the last one before any fit included.
 */
export function fitWindowUnchanged(
	last: readonly [number, number],
	current: readonly [number, number]
): boolean {
	const lastWidth = last[1] - last[0];
	const width = current[1] - current[0];
	if (!(lastWidth > 0 && width > 0)) return false;
	const ratio = lastWidth / width;
	const shift = Math.abs(current[0] - last[0]) / width;
	return ratio > 0.95 && ratio < 1.05 && shift < 0.02;
}

/**
 * Whether a mark's fit stays out of the way after a driving-axis change. The
 * user moving the FITTED axis suppresses it: the axis is theirs. It comes
 * back once the driving axis is no longer the user's either (a reset), and
 * not before: a pan along the driving axis must not undo their zoom.
 */
export function fitSuppressed(
	suppressed: boolean,
	fittedUserDriven: boolean,
	drivingUserDriven: boolean
): boolean {
	if (fittedUserDriven) suppressed = true;
	if (suppressed && !drivingUserDriven) suppressed = false;
	return suppressed;
}
