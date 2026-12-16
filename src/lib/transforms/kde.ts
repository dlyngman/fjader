/**
 * kde(): a kernel density estimate along a binned axis, as a JS transform.
 *
 * The database bins (a count, or any measure, per bin and series) and
 * `dense()` pads the result to a grid, every bin of every series, row
 * `(f·B + b)·S + s` (row-layout.ts). This smooths each (facet, series) lane
 * of the value channel along its bins with a Gaussian kernel: applied as it
 * is under two bins, approximated by three box blurs from there (smoothLane).
 * One pass over typed arrays per lane, O(bins) whatever the bandwidth, no
 * allocation but the output column. Its input is bounded by the
 * screen (bins × series), not by the data, so it runs in JS, where the y
 * domain, tooltips and a JS stack read its values (AGENTS.md, JS transforms).
 *
 * - The bandwidth is the kernel's standard deviation in the binned axis's
 *   data units (on a time axis, its seconds): the curve keeps its shape when
 *   a zoom rebins. Absent, Silverman's rule per series, from the binned
 *   values as counts, and at least 1.5 bins (MIN_DEFAULT_BINS).
 * - The output is in the value's own units ("smoothed counts"): each series
 *   keeps its total, so a stack of smoothed series is the smoothed stack.
 * - Beyond the first and last bin is zero: mass within a bandwidth or so of
 *   either end is cut off. Extending the bins past the data is to come, with
 *   the scaling to a unit area, as options.
 * - A lane with no finite value (a series padded in as a gap) stays as it is;
 *   a NaN bin within a lane counts as zero.
 *
 * References:
 * - Heer (2021), "Fast & Accurate Gaussian Kernel Density Estimation" (IEEE VIS) — binned O(bins) Gaussian KDE.
 * - Kovesi (2010), "Fast Almost-Gaussian Filtering" (DICTA) — three-pass box widths (boxWidths).
 * - Silverman (1986), "Density Estimation for Statistics and Data Analysis" — bandwidth rule of thumb (silverman).
 */
import type { JsTransform, MarkConfig } from '$lib/types';
import type { DataAccessor } from '$lib/data/DataAccessor';

/**
 * The default bandwidth's floor, in bins. The bins are the finest detail the
 * data has once binned: on many rows Silverman's rule asks for less than a bin
 * (229k flights binned by 2 minutes: 0.97 minutes), and a kernel that narrow
 * only redraws the bins' steps. An explicit bandwidth is not floored.
 */
export const MIN_DEFAULT_BINS = 1.5;

export interface KdeOptions {
	/**
	 * The kernel's standard deviation, in the binned axis's data units. A
	 * getter is read on each result. Absent (or not a positive number):
	 * Silverman's rule, per series, and at least 1.5 bins.
	 */
	bandwidth?: number | (() => number | null | undefined);
}

/** Each lane's sigma, in bins: grown, never shrunk. */
let sigmas = new Float64Array(0);

/**
 * Lane (f, s) of `values` into `lane`, a NaN as zero. Whether it has any
 * finite value: one with none (a series padded in as a gap) is left as it is.
 */
function loadLane(
	values: ArrayLike<number>,
	lane: Float64Array,
	f: number,
	s: number,
	bins: number,
	series: number
): boolean {
	let any = false;
	for (let b = 0; b < bins; b++) {
		const v = Number(values[(f * bins + b) * series + s]);
		const finite = Number.isFinite(v);
		any ||= finite;
		lane[b] = finite ? v : 0;
	}
	return any;
}

/** A lane's values: grown, never shrunk, reused by every lane. */
let laneA = new Float64Array(0);

function lanes(bins: number): void {
	if (laneA.length < bins) laneA = new Float64Array(bins);
}

/**
 * The widths of three box blurs whose sum approximates a Gaussian of `sigma`
 * (in bins): odd, the larger ones last. Sigma under about half a bin is the
 * identity (width 1).
 */
export function boxWidths(sigma: number): [number, number, number] {
	if (!(sigma > 0)) return [1, 1, 1];
	const variance = sigma * sigma;
	let lower = Math.floor(Math.sqrt(4 * variance + 1));
	if (lower % 2 === 0) lower--;
	const upper = lower + 2;
	const m = Math.round((12 * variance - 3 * lower * lower - 12 * lower - 9) / (-4 * lower - 4));
	return [0 < m ? lower : upper, 1 < m ? lower : upper, 2 < m ? lower : upper];
}

/** `src` blurred into `dst` by a box of `width` (odd), zero beyond either end. */
function boxBlur(src: Float64Array, dst: Float64Array, n: number, width: number): void {
	const r = (width - 1) >> 1;
	if (r <= 0) {
		for (let i = 0; i < n; i++) dst[i] = src[i];
		return;
	}
	let sum = 0;
	for (let k = 0; k <= r && k < n; k++) sum += src[k];
	for (let i = 0; i < n; i++) {
		dst[i] = sum / width;
		const enter = i + r + 1;
		if (enter < n) sum += src[enter];
		const leave = i - r;
		if (leave >= 0) sum -= src[leave];
	}
}

/** Under this many bins the Gaussian is applied as it is: three boxes approximate it poorly there. */
export const EXACT_BELOW = 2;
/** Its reach, in standard deviations: what lies further adds under 0.01 % of the weight. */
const EXACT_REACH = 4;
/** The exact kernel's weights, at offsets 0 to its reach: at most EXACT_BELOW · EXACT_REACH + 1. */
const weights = new Float64Array(EXACT_BELOW * EXACT_REACH + 2);

/**
 * `lane` (its first `n`) smoothed in place by a Gaussian of `sigmaBins` bins
 * (at most `n`), zero beyond the bins either way.
 *
 * Under EXACT_BELOW bins, the Gaussian sampled at whole bins and normalized,
 * applied directly: a few bins either side, so still O(bins). From there,
 * three box blurs, O(bins) whatever sigma: blurred with the kernel's whole
 * reach of zeros on either side (the three radii added up), then the middle
 * kept, the convolution of data that is zero beyond the bins. Blurring the
 * lane alone would drop, at each of the three passes, what a later pass
 * brings back in.
 */
export function smoothLane(lane: Float64Array, n: number, sigmaBins: number): void {
	if (!(sigmaBins > 0)) return;
	// Past the grid's own length a wider kernel only flattens what is already
	// flat, and its reach is the scratch buffers' length: a bandwidth of 1e6
	// on a hundred bins would allocate for a million.
	const sigma = Math.min(sigmaBins, Math.max(n, 1));
	if (sigma < EXACT_BELOW) return gaussianLane(lane, n, sigma);
	const widths = boxWidths(sigma);
	const reach = ((widths[0] - 1) >> 1) + ((widths[1] - 1) >> 1) + ((widths[2] - 1) >> 1);
	const m = n + 2 * reach;
	padded(m);
	padA.fill(0, 0, m);
	for (let i = 0; i < n; i++) padA[reach + i] = lane[i];
	boxBlur(padA, padB, m, widths[0]);
	boxBlur(padB, padA, m, widths[1]);
	boxBlur(padA, padB, m, widths[2]);
	for (let i = 0; i < n; i++) lane[i] = padB[reach + i];
}

/** `lane` convolved with a Gaussian of `sigma` bins sampled at whole bins (EXACT_BELOW). */
function gaussianLane(lane: Float64Array, n: number, sigma: number): void {
	const reach = Math.min(Math.ceil(EXACT_REACH * sigma), weights.length - 1);
	let total = 0;
	for (let d = 0; d <= reach; d++) {
		weights[d] = Math.exp(-(d * d) / (2 * sigma * sigma));
		total += d === 0 ? weights[d] : 2 * weights[d];
	}
	padded(n);
	for (let i = 0; i < n; i++) padA[i] = lane[i];
	for (let i = 0; i < n; i++) {
		let sum = padA[i] * weights[0];
		for (let d = 1; d <= reach; d++) {
			if (i - d >= 0) sum += padA[i - d] * weights[d];
			if (i + d < n) sum += padA[i + d] * weights[d];
		}
		lane[i] = sum / total;
	}
}

/** The padded lane and its second buffer: grown, never shrunk. */
let padA = new Float64Array(0);
let padB = new Float64Array(0);

function padded(length: number): void {
	if (padA.length >= length) return;
	padA = new Float64Array(length);
	padB = new Float64Array(length);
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

export function kde(options: KdeOptions = {}): JsTransform {
	const given = options.bandwidth;
	const bandwidth = typeof given === 'function' ? given : () => given;
	let warned = '';
	const warnOnce = (why: string) => {
		if (warned === why) return;
		warned = why;
		console.warn(`fjader: kde() leaves the values as they are: ${why}.`);
	};
	return {
		stage: 'js',
		type: 'kde',
		spec: { transform: 'kde', ...(typeof given === 'number' && { bandwidth: given }) },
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
			// Each lane's sigma, in bins, from the first of them: the same for all.
			const lanesCount = facets * series;
			if (sigmas.length < lanesCount) sigmas = new Float64Array(lanesCount);
			const fixed = bandwidth();
			lanes(bins);
			const lane = laneA;
			const main = data.getColumn(primary) as ArrayLike<number>;
			for (let f = 0; f < facets; f++) {
				for (let s = 0; s < series; s++) {
					const at0 = loadLane(main, lane, f, s, bins, series);
					sigmas[f * series + s] = !at0
						? NaN
						: (typeof fixed === 'number' && fixed > 0
								? fixed
								: Math.max(
										silverman(lane, bins, at.start, at.width),
										MIN_DEFAULT_BINS * at.width
									)) / at.width;
				}
			}
			const overlays: Record<string, Float32Array> = {};
			for (const name of names) {
				const values = data.getColumn(name) as ArrayLike<number>;
				const out = new Float32Array(data.length);
				for (let f = 0; f < facets; f++) {
					for (let s = 0; s < series; s++) {
						const any = loadLane(values, lane, f, s, bins, series);
						const sigma = sigmas[f * series + s];
						if (!any || Number.isNaN(sigma)) {
							for (let b = 0; b < bins; b++) {
								out[(f * bins + b) * series + s] = Number(values[(f * bins + b) * series + s]);
							}
							continue;
						}
						smoothLane(lane, bins, sigma);
						for (let b = 0; b < bins; b++) out[(f * bins + b) * series + s] = lane[b];
					}
				}
				overlays[name] = out;
			}
			return data.withOverlays(overlays);
		},
		describe() {
			const b = bandwidth();
			return typeof b === 'number' && b > 0 ? `KDE (bandwidth ${b})` : 'KDE (Silverman)';
		}
	};
}
