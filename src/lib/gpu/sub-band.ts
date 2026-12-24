import { isNegativeOrNanExpr } from './NanShaderLib';
import { LANE_WGSL } from './lane-code';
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

/**
 * `spreadPx(dim, spread, lane, top)`: where a point of a path spread across the
 * bands of `axis` is, in plot pixels (a violin's fill and its outlines): along
 * the other axis by `dim`, and `spread` away from the middle of its band.
 *
 * The spread is measured on a scale of the mark's own, 0 to the widest it is
 * now (SpreadScaleState): a size slot, `domainMax` the widest, which reaches
 * half the band. One write moves the fill, its outlines and a transition's
 * samples together. `rangeMin` and `rangeMax` say which way the mark's bottom
 * and top edges go: -1 and 1 mirrored, 0 for an edge on the middle.
 *
 * `binding` holds which slot. The entrance grows the spread, not the position:
 * a band axis has no 0 to grow from.
 */
export function bandSpreadWGSL(axis: 'x' | 'y', binding: number): string {
	const [band, along] = axis === 'x' ? ['X', 'Y'] : ['Y', 'X'];
	const at = axis === 'x' ? 'middle + across, along' : 'along, middle + across';
	return /* wgsl */ `
    ${LANE_WGSL}
    struct BandSpread { slot: u32, _pad0: u32, _pad1: u32, _pad2: u32 };
    @group(1) @binding(${binding}) var<uniform> bandSpread: BandSpread;
    fn spreadPx(dim: f32, spread: f32, lane: f32, top: bool) -> vec2<f32> {
      let scale = sizeConfigs[bandSpread.slot];
      let side = select(scale.rangeMin, scale.rangeMax, top);
      var across = 0.0;
      if (scale.domainMax > 0.0) {
        across = side * 0.5 * getBandwidth${band}() * spread / scale.domainMax;
      }
      if (markConstants.entranceAxis != 0u) { across *= chartScales.entrance.x; }
      let middle = scale${band}(laneBand(lane));
      let along = scale${along}(dim);
      return vec2<f32>(${at});
    }`;
}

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
