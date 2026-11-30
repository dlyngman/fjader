import type { ChannelScale, ClockHost } from '$lib/gpu/MorphedChannels';
import { foldScaleKind } from '$lib/gpu/ScaleNormalize';
import type { PathScale } from '$lib/gpu/PathTransitionShader';
import type { ChartContext } from '$lib/types';
import type { DrawnScales, MarkColumnsOptions } from './MarkColumns';

/**
 * What a path driver's store (MarkColumns) reads from its chart, the same for
 * a line and an area: the scales its sides are drawn under, the value axis's
 * scale for the resolve, and the band axis's clock.
 */

/** A scale state as a side is drawn under it, over `pxLen` pixels from `px0`. */
function pathScale(state: unknown, px0: number, pxLen: number): PathScale | null {
	const scale = state as ChannelScale | null | undefined;
	const kind = scale ? foldScaleKind(scale.scaleType) : null;
	if (!scale || !kind) return null;
	const g = scale.gpuState;
	return { kind, p: [g.domainMin, g.domainMax, g.domainScale, g.p4], px0, pxLen };
}

/**
 * `scales`, `valueScale` and `clockHost` for a path whose dim runs along x
 * (`alongDimX`) or along y, in `chartContext`. Each is asked when needed:
 * the scales arrive after the mark, and change.
 */
export function pathStoreScales(
	chartContext: ChartContext,
	alongDimX: boolean
): Pick<MarkColumnsOptions, 'scales' | 'valueScale' | 'clockHost'> {
	const valueState = () =>
		(alongDimX ? chartContext.yScaleState : chartContext.xScaleState) as
			| ChannelScale
			| null
			| undefined;
	return {
		scales: (): DrawnScales | null => {
			const { innerWidth, innerHeight } = chartContext;
			const x = pathScale(chartContext.xScaleState, 0, innerWidth);
			const y = pathScale(chartContext.yScaleState, innerHeight, -innerHeight);
			if (!x || !y) return null;
			const tween = valueState()?.tween;
			return {
				dim: alongDimX ? x : y,
				value: alongDimX ? y : x,
				tween: tween ? { segment: tween.segment, f: tween.f } : null
			};
		},
		valueScale: () => valueState() ?? null,
		// The band axis's clock, as the renderer's own morph adopts it.
		clockHost: () => {
			const state = alongDimX ? chartContext.xScaleState : chartContext.yScaleState;
			const slots = (state as { slots?: Partial<ClockHost> } | null | undefined)?.slots;
			return slots?.clock && slots.startTransition ? (slots as ClockHost) : null;
		}
	};
}

/**
 * Where each (facet, series) of a padded grid has values: its first and last
 * bin with one, each plus one, or 0 and 0 for a series with none. Two numbers
 * a slot, in row order (`2 · (f · S + s)`), for a store to tell rows whose
 * SHAPE changed from rows that only changed value (MarkColumns' `extents`).
 *
 * Two things a fold cannot draw, and neither the ids nor the row count say:
 * - a series that came or went. One a path's topN left out is padded as a gap
 *   in EVERY bin, under its id. Not bin 0 alone: a kept series of means has no
 *   value in a bin with no rows.
 * - a series whose values begin or end at another bin: a share of a total
 *   that is none is no value (`expand` over an empty bin), so a filter moves
 *   where a band starts. A value cannot travel from a gap, so the end would
 *   appear, or go, at once.
 * A gap that opens or closes INSIDE a series is not seen here, and does so at
 * once, as before.
 *
 * `values` is the padded result, row `(f · B + b) · S + s`: binned data,
 * bounded by the padding's row limit. Each series is read from both ends up
 * to its first value, so it costs its gaps at the ends, and a series with
 * none its bins.
 */
export function gridExtents(
	values: ArrayLike<number>,
	grid: { facets: number; bins: number; series: number }
): Uint32Array {
	const { facets, bins, series } = grid;
	const extents = new Uint32Array(facets * series * 2);
	for (let f = 0; f < facets; f++) {
		for (let s = 0; s < series; s++) {
			const first = f * bins * series + s;
			let from = 0;
			while (from < bins && values[first + from * series] !== values[first + from * series]) from++;
			if (from === bins) continue;
			let to = bins - 1;
			while (values[first + to * series] !== values[first + to * series]) to--;
			const at = (f * series + s) * 2;
			extents[at] = from + 1;
			extents[at + 1] = to + 1;
		}
	}
	return extents;
}
