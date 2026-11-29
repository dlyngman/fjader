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
