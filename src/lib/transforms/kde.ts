/**
 * kde(): a kernel density estimate along a binned axis, as a JS transform.
 *
 * The database bins (a count, or any measure, per bin and series) and
 * `dense()` pads the result to a grid, every bin of every series, row
 * `(f·B + b)·S + s` (row-layout.ts). This smooths each (facet, series) lane
 * of the value axis's columns along its bins with a Gaussian kernel: Deriche's
 * recursive filter, two complex first-order recursions each way, O(bins)
 * whatever the bandwidth, continuous in it, scratch the size of one lane, no
 * allocation but the output columns. Its input is bounded by the screen
 * (bins × series), not by the data, so it runs in JS, where the y domain,
 * tooltips and a JS stack read its values (AGENTS.md, JS transforms).
 *
 * - The bandwidth is the kernel's standard deviation in the binned axis's
 *   data units (on a time axis, its seconds): the curve keeps its shape when
 *   a zoom rebins. Absent, Silverman's rule per series, from the binned
 *   values as counts, in data units like the rest: it does not change with
 *   the bin width (only through the bins' centres, by a little).
 * - `stat`: `density` (the default) divides by the total and the bin width,
 *   area 1, per series (the default) or per facet (`common`, the default
 *   where the series are then stacked); `rate` divides
 *   by the bin width, in the measure's units per unit of the axis; `count` is
 *   per bin, as the bins are. The first two do not change with the bin width.
 * - `boundary`: `reflect` (the default) mirrors each lane about the grid's
 *   end edges, over and over, so mass is kept to machine precision whatever
 *   the bandwidth (the recursions start from the mirrored series' sum, in
 *   closed form); `zero` is the plain estimate of data that is zero past
 *   the bins, which sags at a hard edge and loses its tails.
 * - A lane with no finite value (a series padded in as a gap) stays as it is;
 *   a NaN bin within a lane counts as zero.
 *
 * References:
 * - Deriche (1993), "Recursively Implementing the Gaussian and Its Derivatives" (INRIA RR-1893) — the recursive Gaussian (POLES).
 * - Heer (2021), "Fast & Accurate Gaussian Kernel Density Estimation" (IEEE VIS) — binned O(bins) Gaussian KDE.
 * - Silverman (1986), "Density Estimation for Statistics and Data Analysis" — bandwidth rule of thumb (silverman).
 * - Kish (1965), "Survey Sampling" — effective sample size of weighted rows (effectiveRows).
 * - Wand (1994), "Fast Computation of Multivariate Kernel Estimators" (JCGS) — linear binning (shiftLane).
 */
import type { JsTransform, MarkConfig } from '$lib/types';
import type { DataAccessor } from '$lib/data/DataAccessor';
import { DOUBLE_PREFIX } from '$lib/sql/double-column';

/** What kde() writes: a density (area 1), a rate per unit of the axis, or a count per bin. */
export type KdeStat = 'density' | 'rate' | 'count';
/** How a lane meets the grid's ends: mirrored, or zero past them. */
export type KdeBoundary = 'reflect' | 'zero';

export interface KdeOptions {
	/**
	 * The kernel's standard deviation, in the binned axis's data units. A
	 * getter is read on each result. Absent (or not a positive number):
	 * Silverman's rule, per series. Over a `sum(w)` it goes by how many rows
	 * the weights are worth, not by their total, so w's unit changes nothing.
	 */
	bandwidth?: number | (() => number | null | undefined);
	/** `density` (the default), `rate` or `count`. */
	stat?: KdeStat;
	/**
	 * For `density`: `true`, one total for all the series of a facet, so they
	 * add up to area 1 and each one's height says its share; `false`, each
	 * series its own, area 1 each, to compare shapes. Default: one total where
	 * a stack or a normalize follows, each its own where they overlay. A
	 * getter is read on each result, as the bandwidth's: a toggle eases the
	 * axis instead of rebuilding the mark.
	 */
	common?: boolean | (() => boolean | null | undefined);
	/** `reflect` (the default) or `zero`. */
	boundary?: KdeBoundary;
	/**
	 * A factor on the bandwidth, given or Silverman's (seaborn's `bw_adjust`,
	 * R's `adjust`): 2 is twice as smooth. Default 1. A getter is read on each
	 * result. Shift+scroll and the palette scrub it (`kde.adjust`).
	 */
	adjust?: number | (() => number | null | undefined);
	/**
	 * `linear` (the default): each row's weight is shared between the two
	 * nearest grid points by where it falls in its bin (Wand 1994), from two
	 * sums the query adds (KDE_LEFT, KDE_RIGHT), where the value is a count()
	 * or a sum() of a numerically binned axis; else, and with `simple`, a
	 * bin's weight sits at its point.
	 */
	binning?: KdeBinning;
}

/** How a row's weight reaches the grid: shared with the nearest point (`linear`) or all at its bin's (`simple`). */
export type KdeBinning = 'linear' | 'simple';

/**
 * The query's columns for linear binning (binSpillSQL): per bin, the weight
 * that belongs to the point one bin down, and to the one up.
 */
export const KDE_LEFT = '__dplot_kde_left';
export const KDE_RIGHT = '__dplot_kde_right';
/**
 * The column of a sum(w)'s squared weights a bin, sum(w²), which the query adds
 * where the bandwidth is left to Silverman's rule (kde-spill.ts, kdeSquaresOf):
 * how many rows the sum is worth, whatever w's unit.
 */
export const KDE_SQUARES = `${DOUBLE_PREFIX}kde_squares`;

/** The palette's values for `common` (`kde.common`). */
export const KDE_COMMON = 'common';
export const KDE_PER_SERIES = 'per series';

/** A kde() transform, with what its params need of it (recipe-params.ts, createKdeParams). */
export interface KdeTransform extends JsTransform {
	readonly kde: {
		readonly stat: KdeStat;
		/** The authored factor (option or getter), before an override. */
		readonly adjust: () => number;
		/** The authored `common`, before an override; null where it is left to the default (kdeCommon). */
		readonly common: () => boolean | null;
		readonly binning: KdeBinning;
		/** Whether the bandwidth is, or by its getter can be, left to Silverman's rule. */
		readonly ruled: boolean;
	};
}

/** Whether the transforms put a mark's series together (a stack, a normalize): a density's then share a total. */
export function combinesSeries(transforms: readonly { type: string }[]): boolean {
	return transforms.some((t) => t.type === 'stack' || t.type === 'normalize');
}

/** A kde()'s `common` before the palette's override: as authored, else whether its series are combined. */
export function kdeCommon(t: KdeTransform, seriesCombined: boolean): boolean {
	return t.kde.common() ?? seriesCombined;
}

export function isKdeTransform(t: { type: string }): t is KdeTransform {
	return t.type === 'kde' && 'kde' in t;
}

/**
 * Deriche's fit of a Gaussian of standard deviation σ (1993, 4th order):
 * h(t) ≈ Σ (a cos(ω t/σ) + b sin(ω t/σ)) · e^(−λ t/σ), two terms. Each is the
 * real part of c · r^t with c = a − ib and r = e^((−λ + iω)/σ): a complex
 * first-order recursion, run forward for t ≥ 0 and backward for t ≥ 1.
 * Against the exact Gaussian sampled at whole bins it is within 0.05 % of the
 * peak from σ = 0.05 bins up (kde.test.ts), so no other kernel is needed.
 */
const POLES = [
	{ a: 1.68, b: 3.735, omega: 0.6318, lambda: 1.783 },
	{ a: -0.6803, b: -0.2598, omega: 1.997, lambda: 1.723 }
] as const;

/**
 * Past this many lanes' lengths a wider kernel changes nothing visible (a
 * reflected lane is flat to well under 0.1 %), and r^2B nears 1, where the
 * closed form's division loses precision.
 */
const MAX_SIGMA_LANES = 16;

/** One lane's smoothed values while both passes add up. Grown, never shrunk. */
let sumScratch = new Float64Array(0);

/**
 * `lane` (its first `n`) smoothed in place by a Gaussian of `sigmaBins`
 * bins, its ends as `boundary` says. Mass is kept exactly with `reflect`.
 */
export function smoothLane(
	lane: Float64Array,
	n: number,
	sigmaBins: number,
	boundary: KdeBoundary = 'reflect'
): void {
	if (!(sigmaBins > 0) || n === 0) return;
	const sigma = Math.min(sigmaBins, MAX_SIGMA_LANES * n);
	if (sumScratch.length < n) sumScratch = new Float64Array(n);
	const y = sumScratch;
	y.fill(0, 0, n);
	const reflect = boundary === 'reflect';
	let norm = 0;
	for (const { a, b, omega, lambda } of POLES) {
		const m = Math.exp(-lambda / sigma);
		const rr = m * Math.cos(omega / sigma);
		const ri = m * Math.sin(omega / sigma);
		const cr = a;
		const ci = -b;
		// The forward state before bin 0, and the backward one after bin n − 1:
		// zero, or the mirrored series' sum, one period of 2n over (1 − r^2n).
		let sr = 0;
		let si = 0;
		let tr = 0;
		let ti = 0;
		if (reflect) {
			// The mirrored series' sums, each one period of 2n over (1 − r^2n),
			// from two sums over the lane in one pass: A = Σ r^j x_j and
			// C = Σ r^(n−1−j) x_j (Horner). The series behind bin 0, read
			// backwards, is x0 … x(n−1) then x(n−1) … x0: forward Σ_{k≥0}
			// r^k x(−1−k) = (A + r^n C) / (1 − r^2n). Past the last bin, x(n−1)
			// … x0 then x0 … x(n−1): backward Σ_{k≥1} r^k x(n−1+k) =
			// r (C + r^n A) / (1 − r^2n). r^2n is (r^n)², never r^(2n+1) / r,
			// which is 0 / 0 once |r| underflows (sigma under about 0.005 bins:
			// the kernel is then the identity).
			let aR = 0;
			let aI = 0;
			let cR = 0;
			let cI = 0;
			let pr = 1;
			let pi = 0;
			for (let j = 0; j < n; j++) {
				const v = lane[j];
				aR += pr * v;
				aI += pi * v;
				const npr = pr * rr - pi * ri;
				pi = pr * ri + pi * rr;
				pr = npr;
				const ncr = cR * rr - cI * ri + v;
				cI = cR * ri + cI * rr;
				cR = ncr;
			}
			// pr, pi is r^n; the period r^2n.
			const periodR = pr * pr - pi * pi;
			const periodI = 2 * pr * pi;
			// Forward: A + r^n C.
			const fR = aR + (pr * cR - pi * cI);
			const fI = aI + (pr * cI + pi * cR);
			[sr, si] = divide(fR, fI, 1 - periodR, -periodI);
			// Backward: r (C + r^n A).
			const gR = cR + (pr * aR - pi * aI);
			const gI = cI + (pr * aI + pi * aR);
			[tr, ti] = divide(rr * gR - ri * gI, rr * gI + ri * gR, 1 - periodR, -periodI);
		}
		// Forward: s(i) = x(i) + r s(i − 1); adds Re c s(i), the terms t ≥ 0.
		for (let i = 0; i < n; i++) {
			const nr = lane[i] + rr * sr - ri * si;
			si = rr * si + ri * sr;
			sr = nr;
			y[i] += cr * sr - ci * si;
		}
		// Backward: t(i) = r (x(i + 1) + t(i + 1)); adds Re c t(i), the terms t ≥ 1.
		for (let i = n - 1; i >= 0; i--) {
			y[i] += cr * tr - ci * ti;
			const xr = lane[i] + tr;
			const nr = rr * xr - ri * ti;
			ti = rr * ti + ri * xr;
			tr = nr;
		}
		// The kernel's sum over all t: Re c (1 + r) / (1 − r).
		const [qr, qi] = divide(1 + rr, ri, 1 - rr, -ri);
		norm += cr * qr - ci * qi;
	}
	for (let i = 0; i < n; i++) lane[i] = y[i] / norm;
}

/** (ar + i·ai) / (br + i·bi). */
function divide(ar: number, ai: number, br: number, bi: number): [number, number] {
	const d = br * br + bi * bi;
	return [(ar * br + ai * bi) / d, (ai * br - ar * bi) / d];
}

/**
 * Silverman's rule of thumb from a lane of binned counts: 0.9 · min(sd,
 * IQR / 1.34) · n^(-1/5), in data units. `start` is the first bin's lower
 * edge and `width` a bin's width; a count sits at its bin's centre for the
 * spread, and is spread evenly across its bin for the quartiles. Falls back
 * to a bin's width where the rule has nothing to go on.
 *
 * `rows` is how many rows the lane stands for where its values are weights and
 * not counts (effectiveRows); by default what they add up to.
 */
export function silverman(
	counts: Float64Array,
	n: number,
	start: number,
	width: number,
	rows?: number
): number {
	let total = 0;
	let sum = 0;
	for (let b = 0; b < n; b++) {
		total += counts[b];
		sum += counts[b] * (start + (b + 0.5) * width);
	}
	// The total too: below zero, the squares have no root and the quartiles no place.
	const size = rows ?? total;
	if (!(total > 0) || !(size > 1)) return width;
	const mean = sum / total;
	let squares = 0;
	for (let b = 0; b < n; b++) {
		const d = start + (b + 0.5) * width - mean;
		squares += counts[b] * d * d;
	}
	const sd = Math.sqrt(squares / total);
	const iqr =
		quantile(counts, n, start, width, total, 0.75) - quantile(counts, n, start, width, total, 0.25);
	const spread = sd > 0 && iqr > 0 ? Math.min(sd, iqr / 1.34) : Math.max(sd, iqr / 1.34);
	if (!(spread > 0)) return width;
	return 0.9 * spread * Math.pow(size, -0.2);
}

/**
 * How many rows of one weight a lane of weights is worth, (Σw)² / Σw² (Kish's
 * effective sample size): every row where they weigh the same, fewer the more a
 * few outweigh the rest, and the same in any unit. `total` is Σw, `squares` the
 * query's Σw² a bin (KDE_SQUARES), added up over lane (f, s). Undefined where
 * there is nothing to divide by.
 */
function effectiveRows(
	total: number,
	squares: ArrayLike<number>,
	f: number,
	s: number,
	bins: number,
	series: number
): number | undefined {
	let sum = 0;
	for (let b = 0; b < bins; b++) sum += Number(squares[(f * bins + b) * series + s]);
	return sum > 0 && Number.isFinite(sum) ? (total * total) / sum : undefined;
}

function quantile(
	counts: Float64Array,
	n: number,
	start: number,
	width: number,
	total: number,
	p: number
): number {
	const target = p * total;
	let below = 0;
	for (let b = 0; b < n; b++) {
		const c = counts[b];
		if (c > 0 && below + c >= target) return start + (b + (target - below) / c) * width;
		below += c;
	}
	return start + n * width;
}

/**
 * Each bin's position along the binned axis, read at the grid's stride (the
 * first facet's first series): its exact edge where the result carries one,
 * else the channel's own value.
 */
function binPositions(data: DataAccessor, band: string, bins: number, series: number) {
	const exact = 'binEdges' in data ? data.binEdges(band) : null;
	const column = (exact ?? data.getColumn(band)) as ArrayLike<number> | null;
	if (!column) return null;
	const first = Number(column[0]);
	const last = Number(column[(bins - 1) * series]);
	const width = bins > 1 ? (last - first) / (bins - 1) : 1;
	return Number.isFinite(first) && width > 0 ? { start: first, width } : null;
}

/** Each lane's sigma in bins, and its total before smoothing: grown, never shrunk. */
let sigmas = new Float64Array(0);
let totals = new Float64Array(0);
/** A lane's spill sums (KDE_LEFT, KDE_RIGHT): grown, never shrunk. */
let leftScratch = new Float64Array(0);
let rightScratch = new Float64Array(0);

/**
 * `lane`'s weights moved to where linear binning puts them: each bin keeps
 * what is its point's, gives `left` to the point one bin down and `right`
 * to the one up, W[b] = v[b] − L[b] − R[b] + R[b − 1] + L[b + 1]. What would
 * go past an end stays at the end point under `reflect` (the mirror sends it
 * back), and is dropped under `zero`.
 */
export function shiftLane(
	lane: Float64Array,
	left: Float64Array,
	right: Float64Array,
	n: number,
	boundary: KdeBoundary
): void {
	if (n === 0) return;
	// In place, low to high: bin b's own share is read before b is written,
	// and b − 1's right share is the incoming one.
	let carry = 0;
	for (let b = 0; b < n; b++) {
		const own = lane[b] - left[b] - right[b];
		const fromAbove = b + 1 < n ? left[b + 1] : 0;
		lane[b] = own + carry + fromAbove;
		carry = right[b];
	}
	if (boundary === 'reflect') {
		lane[0] += left[0];
		lane[n - 1] += right[n - 1];
	}
}

/** A lane's values: grown, never shrunk, reused by every lane. */
let laneScratch = new Float64Array(0);

/**
 * `lane`'s values below zero set to zero, the rest scaled so the lane sums
 * to what it did: for a smoothed lane of no negative value, whose only dips
 * below zero are the filter's.
 */
export function clampLane(lane: Float64Array, n: number): void {
	let before = 0;
	let after = 0;
	let clamped = false;
	for (let b = 0; b < n; b++) {
		const v = lane[b];
		before += v;
		if (v < 0) {
			lane[b] = 0;
			clamped = true;
		} else after += v;
	}
	if (!clamped || !(after > 0) || !(before > 0)) return;
	const scale = before / after;
	for (let b = 0; b < n; b++) lane[b] *= scale;
}

/** Whether the lane loadLane last read had no value below zero. */
let laneNonNegative = true;

/**
 * Lane (f, s) of `values` into `lane`, a NaN as zero. Its sum, or NaN when
 * it has no finite value (a series padded in as a gap: left as it is). Says
 * whether every value was at least zero (laneNonNegative).
 */
function loadLane(
	values: ArrayLike<number>,
	lane: Float64Array,
	f: number,
	s: number,
	bins: number,
	series: number
): number {
	let any = false;
	let sum = 0;
	let nonNegative = true;
	for (let b = 0; b < bins; b++) {
		const v = Number(values[(f * bins + b) * series + s]);
		const finite = Number.isFinite(v);
		any ||= finite;
		lane[b] = finite ? v : 0;
		if (finite) {
			sum += v;
			if (v < 0) nonNegative = false;
		}
	}
	laneNonNegative = nonNegative;
	return any ? sum : NaN;
}

export function kde(options: KdeOptions = {}): KdeTransform {
	const given = options.bandwidth;
	const bandwidth = typeof given === 'function' ? given : () => given;
	const stat: KdeStat = options.stat ?? 'density';
	const givenCommon = options.common;
	const commonOf = typeof givenCommon === 'function' ? givenCommon : () => givenCommon;
	const givenAdjust = options.adjust;
	const adjustOf = typeof givenAdjust === 'function' ? givenAdjust : () => givenAdjust;
	const baseAdjust = () => {
		const a = adjustOf();
		return typeof a === 'number' && a > 0 ? a : 1;
	};
	const baseCommon = () => commonOf() ?? null;
	const boundary: KdeBoundary = options.boundary ?? 'reflect';
	const ruled = !(typeof given === 'number' && given > 0);
	const binning: KdeBinning = options.binning ?? 'linear';
	let warned = '';
	const warnOnce = (why: string) => {
		if (warned === why) return;
		warned = why;
		console.warn(`fjader: kde() leaves the values as they are: ${why}.`);
	};
	return {
		stage: 'js',
		type: 'kde',
		spec: {
			transform: 'kde',
			...(typeof given === 'number' && { bandwidth: given }),
			...(options.stat !== undefined && { stat: options.stat }),
			...(typeof givenCommon === 'boolean' && { common: givenCommon }),
			...(options.boundary !== undefined && { boundary: options.boundary }),
			...(typeof givenAdjust === 'number' && { adjust: givenAdjust }),
			...(options.binning !== undefined && { binning: options.binning })
		},
		kde: { stat, adjust: baseAdjust, common: baseCommon, binning, ruled },
		apply(data: DataAccessor, config: MarkConfig): DataAccessor {
			// A violin's measure is its spread, along the axis its bands are not on.
			const spread = config.bandSpread ?? null;
			const value = spread?.band ?? config.valueAxis;
			const layout = config.rowLayout;
			if (!value) {
				warnOnce('the mark has no value axis to smooth');
				return data;
			}
			if (!layout || layout.kind !== 'grid') {
				warnOnce(
					layout?.kind === 'refused'
						? layout.why
						: 'its rows are not padded to one per bin (bin the other axis, and keep it under the padding limit)'
				);
				return data;
			}
			const band = value === 'y' ? 'x' : 'y';
			const { facets, bins, series } = layout;
			// Every column on the value axis the result has: a line's `y`, an
			// area's `y` with its drawn top `y2` and baseline `y1` (a ribbon
			// between two measures stays one, smoothing being linear).
			const names = (spread ? ['spread'] : [value, `${value}1`, `${value}2`]).filter((name) =>
				data.hasColumn(name)
			);
			const primary = names[0];
			const at = primary ? binPositions(data, band, bins, series) : null;
			if (!primary || !at) {
				warnOnce(`its ${primary ? band : spread ? 'spread' : value} channel cannot be read`);
				return data;
			}
			const lanesCount = facets * series;
			if (sigmas.length < lanesCount) {
				sigmas = new Float64Array(lanesCount);
				totals = new Float64Array(lanesCount);
			}
			if (laneScratch.length < bins) laneScratch = new Float64Array(bins);
			const lane = laneScratch;
			// Each lane's sigma and total from the first column, the same for all.
			const fixed = bandwidth();
			// The factor: an override from the palette or Shift+scroll, else the authored one.
			const a = config.getParam ? config.getParam('kde.adjust', baseAdjust()) : baseAdjust();
			const adjust = a > 0 ? a : 1;
			const main = data.getColumn(primary) as ArrayLike<number>;
			// Linear binning: the columns of the value the query added its spill
			// sums for (MarkConfig.binSpill), each lane's weights moved to their
			// points before anything reads them.
			const spilled = binning === 'linear' ? (config.binSpill ?? null) : null;
			const spillLeft = spilled ? (data.getColumn(KDE_LEFT) as ArrayLike<number> | null) : null;
			const spillRight = spilled ? (data.getColumn(KDE_RIGHT) as ArrayLike<number> | null) : null;
			if (spillLeft && spillRight && leftScratch.length < bins) {
				leftScratch = new Float64Array(bins);
				rightScratch = new Float64Array(bins);
			}
			const squares = ruled ? (data.getColumn(KDE_SQUARES) as ArrayLike<number> | null) : null;
			/** What the lane `load` last read added up to, before its spill shift. */
			let loadedSum = 0;
			/** Whether the lane `load` last read had no value below zero (before its spill shift). */
			let loadedNonNegative = true;
			/** Lane (f, s) of a column into `lane`, shifted when it is spilled; its total, or NaN for a gap. */
			const load = (name: string, values: ArrayLike<number>, f: number, s: number): number => {
				const total = loadLane(values, lane, f, s, bins, series);
				loadedNonNegative = laneNonNegative;
				loadedSum = total;
				if (Number.isNaN(total) || !spillLeft || !spillRight || !spilled!.includes(name)) {
					return total;
				}
				loadLane(spillLeft, leftScratch, f, s, bins, series);
				loadLane(spillRight, rightScratch, f, s, bins, series);
				shiftLane(lane, leftScratch, rightScratch, bins, boundary);
				let shifted = 0;
				for (let b = 0; b < bins; b++) shifted += lane[b];
				return shifted;
			};
			for (let f = 0; f < facets; f++) {
				for (let s = 0; s < series; s++) {
					const total = load(primary, main, f, s);
					totals[f * series + s] = total;
					sigmas[f * series + s] = Number.isNaN(total)
						? NaN
						: ((typeof fixed === 'number' && fixed > 0
								? fixed
								: silverman(
										lane,
										bins,
										at.start,
										at.width,
										squares ? effectiveRows(loadedSum, squares, f, s, bins, series) : undefined
									)) *
								adjust) /
							at.width;
				}
			}
			// What each lane is divided by: its total (or its facet's) and the
			// bin width for a density, the bin width for a rate, nothing for a
			// count. A density of a signed measure means nothing: said once.
			if (stat === 'density') {
				const base = baseCommon() ?? config.seriesCombined ?? false;
				const common = config.getParam
					? config.getParam('kde.common', base ? KDE_COMMON : KDE_PER_SERIES) === KDE_COMMON
					: base;
				for (let f = 0; f < facets; f++) {
					let facetTotal = 0;
					for (let s = 0; s < series; s++) {
						const t = totals[f * series + s];
						if (!Number.isNaN(t)) facetTotal += t;
					}
					for (let s = 0; s < series; s++) {
						const own = totals[f * series + s];
						const t = common ? facetTotal : own;
						// Any series below zero, not only the total: one of +100 and one
						// of −50 add up to +50, and neither is a density.
						if (t < 0 || own < 0) {
							warnOnce('a density needs values of one sign, and these add up below zero');
							return data;
						}
						totals[f * series + s] = Number.isNaN(totals[f * series + s]) ? NaN : t * at.width;
					}
				}
			}
			const overlays: Record<string, Float32Array> = {};
			for (const name of names) {
				const values = data.getColumn(name) as ArrayLike<number>;
				const out = new Float32Array(data.length);
				for (let f = 0; f < facets; f++) {
					for (let s = 0; s < series; s++) {
						const any = !Number.isNaN(load(name, values, f, s));
						const sigma = sigmas[f * series + s];
						if (!any || Number.isNaN(sigma)) {
							for (let b = 0; b < bins; b++) {
								out[(f * bins + b) * series + s] = Number(values[(f * bins + b) * series + s]);
							}
							continue;
						}
						smoothLane(lane, bins, sigma, boundary);
						// A total of zero (a series a filter emptied) is zeros, said nothing.
						const divisor =
							stat === 'count' ? 1 : stat === 'rate' ? at.width : totals[f * series + s];
						// Deriche's fit dips just below zero 2.5 to 3 sigma from a sharp peak
						// (about 5e-5 of it): a lane of no negative value has none, or an
						// empty bin beside a dense one reads below the axis and the y domain
						// takes it, the curve floating above zero. Clamped, then scaled back
						// to the lane's sum: the dips were mass, and a density's area stays 1.
						if (loadedNonNegative) clampLane(lane, bins);
						for (let b = 0; b < bins; b++) {
							out[(f * bins + b) * series + s] = divisor === 0 ? 0 : lane[b] / divisor;
						}
					}
				}
				overlays[name] = out;
			}
			return data.withOverlays(overlays);
		},
		describe() {
			const b = bandwidth();
			const h = typeof b === 'number' && b > 0 ? `bandwidth ${b}` : 'Silverman';
			return `KDE (${stat}, ${h}, ${boundary})`;
		}
	};
}
