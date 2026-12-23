import { isNegativeOrNanExpr } from './NanShaderLib';
import type { TableColumn } from './TableColumns.svelte';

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

/**
 * `groupedBand(lo, hi, scaleIndex, id, count)`: the edges of the sub-band a
 * row is drawn in, from its category's id on the grouping field's colour scale.
 *
 * The id's slot is read from the block that scale packs while a mark groups by
 * it (ColorScaleState.groupBlock), so no mark works out a slot a row in JS. A
 * row of no known category, and any row before the block is placed, has both
 * edges far off the plot, where a band scale puts a category not shown: a NaN
 * made in a shader is not kept by every compiler (NanShaderLib).
 *
 * Reads the scale resources (group 2), which every template shader declares.
 */
export const GROUPED_BAND_WGSL = /* wgsl */ `
    ${SUB_BAND_WGSL}
    fn groupedBand(lo: f32, hi: f32, scaleIndex: u32, id: f32, count: f32) -> vec2<f32> {
      let nowhere = vec2<f32>(-1.0e6, -1.0e6);
      let base = colorConfigs[scaleIndex].groupSlotBase;
      // Before the cast: u32() of a negative or a NaN is indeterminate.
      if (base == NO_SLOT_TABLE || ${isNegativeOrNanExpr('id')}) { return nowhere; }
      let slot = identitySlot(base, u32(id));
      if (slot < 0.0) { return nowhere; }
      return subBandEdges(lo, hi, slot, count);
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
	/** The grouping field's colour scale: its config index, for `groupedBand`. */
	readonly scaleIndex: number;
	/** Each row's category id on that scale: a result's rows, or a table's column. */
	readonly ids: Float32Array | TableColumn;
}
