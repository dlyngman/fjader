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
 *   area 1, per facet (`common`, the default) or per series; `rate` divides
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
 */
import type { JsTransform, MarkConfig } from '$lib/types';
import type { DataAccessor } from '$lib/data/DataAccessor';

/** What kde() writes: a density (area 1), a rate per unit of the axis, or a count per bin. */
export type KdeStat = 'density' | 'rate' | 'count';
/** How a lane meets the grid's ends: mirrored, or zero past them. */
export type KdeBoundary = 'reflect' | 'zero';

export interface KdeOptions {
	/**
	 * The kernel's standard deviation, in the binned axis's data units. A
	 * getter is read on each result. Absent (or not a positive number):
	 * Silverman's rule, per series.
	 */
	bandwidth?: number | (() => number | null | undefined);
	/** `density` (the default), `rate` or `count`. */
	stat?: KdeStat;
	/**
	 * For `density`: one total for all the series of a facet (the default),
	 * so stacked series add up to area 1 and each one's height says its share;
	 * or, `false`, each series its own, area 1 each, to compare shapes. A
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
}

/** The palette's values for `common` (`kde.common`). */
export const KDE_COMMON = 'common';
export const KDE_PER_SERIES = 'per series';

/** A kde() transform, with what its params need of it (recipe-params.ts, createKdeParams). */
export interface KdeTransform extends JsTransform {
	readonly kde: {
		readonly stat: KdeStat;
		/** The authored factor (option or getter), before an override. */
		readonly adjust: () => number;
		/** The authored `common`, before an override. */
		readonly common: () => boolean;
	};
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
			// Forward: Σ_{k≥0} r^k x(−1−k), the series behind bin 0 read
			// backwards, x0 … x(n−1) then x(n−1) … x0, again and again.
			let accR = 0;
			let accI = 0;
			let pr = 1;
			let pi = 0;
			for (let k = 0; k < 2 * n; k++) {
				const v = k < n ? lane[k] : lane[2 * n - 1 - k];
				accR += pr * v;
				accI += pi * v;
				const nr = pr * rr - pi * ri;
				pi = pr * ri + pi * rr;
				pr = nr;
			}
			[sr, si] = divide(accR, accI, 1 - pr, -pi);
			// r^2n, kept: the backward sum's period too. Not worked out again by
			// dividing r^(2n+1) by r, which is 0 / 0 once |r| underflows (sigma
			// under about 0.005 bins: the kernel is then the identity).
			const periodR = pr;
			const periodI = pi;
			// Backward: Σ_{k≥1} r^k x(n−1+k), the series past the last bin,
			// x(n−1) … x0 then x0 … x(n−1), again and again.
			accR = 0;
			accI = 0;
			pr = rr;
			pi = ri;
			for (let k = 1; k <= 2 * n; k++) {
				const v = k <= n ? lane[n - k] : lane[k - n - 1];
				accR += pr * v;
				accI += pi * v;
				const nr = pr * rr - pi * ri;
				pi = pr * ri + pi * rr;
				pr = nr;
			}
			[tr, ti] = divide(accR, accI, 1 - periodR, -periodI);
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
 */
export function silverman(counts: Float64Array, n: number, start: number, width: number): number {
	let total = 0;
	let sum = 0;
	for (let b = 0; b < n; b++) {
		total += counts[b];
		sum += counts[b] * (start + (b + 0.5) * width);
	}
	if (!(total > 1)) return width;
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
	return 0.9 * spread * Math.pow(total, -0.2);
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
/** A lane's values: grown, never shrunk, reused by every lane. */
let laneScratch = new Float64Array(0);

/**
 * Lane (f, s) of `values` into `lane`, a NaN as zero. Its sum, or NaN when
 * it has no finite value (a series padded in as a gap: left as it is).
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
	for (let b = 0; b < bins; b++) {
		const v = Number(values[(f * bins + b) * series + s]);
		const finite = Number.isFinite(v);
		any ||= finite;
		lane[b] = finite ? v : 0;
		if (finite) sum += v;
	}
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
	const baseCommon = () => commonOf() ?? true;
	const boundary: KdeBoundary = options.boundary ?? 'reflect';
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
			...(typeof givenAdjust === 'number' && { adjust: givenAdjust })
		},
		kde: { stat, adjust: baseAdjust, common: baseCommon },
		apply(data: DataAccessor, config: MarkConfig): DataAccessor {
			const value = config.valueAxis;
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
			const names = [value, `${value}1`, `${value}2`].filter((name) => data.getColumn(name));
			const primary = names[0];
			const at = primary ? binPositions(data, band, bins, series) : null;
			if (!primary || !at) {
				warnOnce(`its ${primary ? band : value} channel cannot be read`);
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
			for (let f = 0; f < facets; f++) {
				for (let s = 0; s < series; s++) {
					const total = loadLane(main, lane, f, s, bins, series);
					totals[f * series + s] = total;
					sigmas[f * series + s] = Number.isNaN(total)
						? NaN
						: ((typeof fixed === 'number' && fixed > 0
								? fixed
								: silverman(lane, bins, at.start, at.width)) *
								adjust) /
							at.width;
				}
			}
			// What each lane is divided by: its total (or its facet's) and the
			// bin width for a density, the bin width for a rate, nothing for a
			// count. A density of a signed measure means nothing: said once.
			if (stat === 'density') {
				const common = config.getParam
					? config.getParam('kde.common', baseCommon() ? KDE_COMMON : KDE_PER_SERIES) === KDE_COMMON
					: baseCommon();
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
						const any = !Number.isNaN(loadLane(values, lane, f, s, bins, series));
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
