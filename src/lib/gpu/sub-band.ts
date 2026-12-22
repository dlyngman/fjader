/**
 * A band split into equal sub-bands, one for each category of a grouping
 * field: grouped bars, and a grouped box plot's box, whiskers and median.
 *
 * Every mark splits its band here, so those of one group meet to the pixel.
 * The WGSL and its CPU twin, `subBandEdges`, are one formula: d3's band scale
 * with an inner padding and none outside, over the band.
 */

/** The part of a sub-band's step left empty between two of them. */
export const SUB_BAND_PADDING = 0.05;

/** More sub-bands than this are slivers: the mark is refused, as facets warn. */
export const MAX_SUB_BANDS = 20;

/** `subBandEdges(lo, hi, slot, count)`: the sub-band's two edges. NaN for a NaN slot. */
export const SUB_BAND_WGSL = /* wgsl */ `
    fn subBandEdges(lo: f32, hi: f32, slot: f32, count: f32) -> vec2<f32> {
      let step = (hi - lo) / (count - ${SUB_BAND_PADDING});
      let start = lo + slot * step;
      return vec2<f32>(start, start + step * ${1 - SUB_BAND_PADDING});
    }`;

/** The CPU twin of `SUB_BAND_WGSL`. */
export function subBandEdges(
	lo: number,
	hi: number,
	slot: number,
	count: number
): [number, number] {
	const step = (hi - lo) / (count - SUB_BAND_PADDING);
	const start = lo + slot * step;
	return [start, start + step * (1 - SUB_BAND_PADDING)];
}

/** A mark's sub-bands, as its driver takes them. */
export interface SubBands {
	/** The band axis they split. */
	readonly axis: 'x' | 'y';
	/** How many each band holds, whatever the filter. */
	readonly count: number;
	/** Each row's, 0 first; NaN for a row of no known category, drawn nowhere. */
	readonly slots: Float32Array;
}
