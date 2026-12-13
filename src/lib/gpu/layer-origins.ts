/**
 * A layer's scale params counted from its own origins.
 *
 * Positions far from an origin are coarse in an f32 (ten years from it, a
 * step is 32 s). A mark counts its positions on a time axis from an origin
 * near what it shows and says so in its commit (RendererCommit.originX,
 * originY); it is drawn, placed and decimated through its scales' params
 * counted from the same origins. The shift is taken in f64 on the CPU: a GPU
 * compiler may regroup a float sum in a shader and lose it.
 */

/** A scale's params as the GPU reads them, in f64, and what their domain is counted from. */
export interface OriginScale {
	readonly gpuState?: { readonly domainMin: number; readonly domainMax: number };
	/** TimeScaleState.gpuOriginNow; absent: 0. */
	readonly gpuOriginNow?: number;
}

/** A layer's renderer, as far as its origins go (BaseGPURenderer). */
export interface LayerOrigins {
	/** Whether its last commit said them: a mark's does, a guide's does not. */
	readonly originsSaid: boolean;
	readonly originX: number;
	readonly originY: number;
}

/**
 * One axis's domain in packed scale params (p1, p2 at `off`) counted from an
 * origin `delta` before the one it was: from the scale's own f64 params where
 * given (exact), else from the f32 already there.
 */
export function shiftDomain(
	view: Float32Array,
	off: number,
	exact: OriginScale['gpuState'] | undefined,
	delta: number
): void {
	view[off] = (exact ? exact.domainMin : view[off]) + delta;
	view[off + 1] = (exact ? exact.domainMax : view[off + 1]) + delta;
}

/**
 * The immediates a layer is drawn or placed with: `immediates` (its chart's,
 * x's params at 0 and y's at 4, or an image's widened ones) as they are,
 * unless the layer said origins other than its scales': then `out`, a copy
 * whose domain on that axis is counted from the layer's origin.
 *
 * `exact`: `immediates` are the chart's own, so the domain is taken from the
 * scales' f64 params (exact whatever the scales' origins); else shifted from
 * the f32 given, which is as near the view as the scale's origin is.
 */
export function layerImmediates<T extends Float32Array>(
	immediates: T,
	out: T,
	layer: Partial<LayerOrigins> | null | undefined,
	xScale: OriginScale | undefined,
	yScale: OriginScale | undefined,
	exact: boolean
): T {
	if (!layer?.originsSaid) return immediates;
	const dx = (xScale?.gpuOriginNow ?? 0) - (layer.originX ?? 0);
	const dy = (yScale?.gpuOriginNow ?? 0) - (layer.originY ?? 0);
	if (dx === 0 && dy === 0) return immediates;
	out.set(immediates);
	if (dx !== 0) shiftDomain(out, 0, exact ? xScale?.gpuState : undefined, dx);
	if (dy !== 0) shiftDomain(out, 4, exact ? yScale?.gpuState : undefined, dy);
	return out;
}
