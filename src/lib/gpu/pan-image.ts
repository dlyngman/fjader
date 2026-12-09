/**
 * A layer's image for panning: while a chart pans, a heavy layer that can be
 * translated is not drawn; an image of it, drawn when the pan began, is laid
 * where the layer stands, through the chart's scales as each frame draws them
 * (GPUCoordinator). A pan frame then costs a texture read a pixel, not the
 * layer's draw.
 *
 * The image is the plot plus a margin on each side that pans, so a pan
 * uncovers image, not nothing. It is drawn with the chart's scales WIDENED by
 * the margin (the plot's pixels a unit unchanged), into a frame whose range is
 * the whole image: every row lands on the pixel it would, the margin's rows
 * beside them, and a culled layer's cells span the image unchanged
 * (dots-cull.ts measures from the range's start).
 *
 * Pure: sizes, the widened scales, the pan's map from plot pixels to image
 * texels (which the composite shader computes again, from the chart's scales
 * this frame), and the tests the coordinator decides by.
 */

/** A share of the plot on each side that pans: drawn into the image beyond the plot. */
export const IMAGE_MARGIN = 0.25;

/**
 * Rows of a layer's draw a slice, when its image is drawn across frames
 * (a renewal while panning): a frame's share of the work. At 2M rows with a
 * colour scale a whole image takes ~24 ms of GPU (M-series): six slices of
 * ~4 ms each, beside a pan frame's ~0.3 ms.
 */
export const IMAGE_SLICE_ROWS = 350_000;

/** Scale types a pan translates (in their own units): the axes an image may pan on. */
export const IMAGE_PANS = new Set(['linear', 'time', 'log', 'symlog']);

/** An image's texture and the plot's place in it, device px. */
export interface ImageRect {
	/** The texture's size: whole pixels. */
	texW: number;
	texH: number;
	/** The plot's offset in it: the margin, half of what the texture adds to the plot. */
	mx: number;
	my: number;
	/** The plot's size, device px (the viewport's, not rounded). */
	w: number;
	h: number;
}

/**
 * The image for a plot of `w` × `h` device px: `margin` of it on each side
 * of an axis that pans, none on one that does not. The texture is whole
 * pixels, the margin what it adds, halved.
 */
export function imageRect(
	w: number,
	h: number,
	panX: boolean,
	panY: boolean,
	margin = IMAGE_MARGIN
): ImageRect {
	const texW = Math.max(1, Math.ceil(w * (panX ? 1 + 2 * margin : 1)));
	const texH = Math.max(1, Math.ceil(h * (panY ? 1 + 2 * margin : 1)));
	return { texW, texH, mx: (texW - w) / 2, my: (texH - h) / 2, w, h };
}

/**
 * The chart's immediates (`ChartScales`: x's p1..p4, y's, then the entrance
 * and rows) with each axis widened by the image's margin, into `out`: the
 * domain grows by the margin's share on both ends, in the scale's own units
 * (p1 the start, p2 the end, p3 one over the span; a log scale's in logs), so
 * the plot's pixels a unit are the image's. p4 (a symlog constant) stays.
 */
export function widenScales(out: Float32Array, now: Float32Array, rect: ImageRect): Float32Array {
	out.set(now);
	const widen = (at: number, plot: number, margin: number, tex: number) => {
		const p1 = now[at];
		const p3 = now[at + 2];
		const by = margin / (plot * p3);
		out[at] = p1 - by;
		out[at + 1] = now[at + 1] + by;
		out[at + 2] = (p3 * plot) / tex;
	};
	widen(0, rect.w, rect.mx, rect.texW);
	widen(4, rect.h, rect.my, rect.texH);
	return out;
}

/**
 * Whether this frame's scales are the image's moved along their axes only:
 * each axis's span (p3) the same to a part in a million (an f32 computed
 * from a moving domain), its constant (p4) the same, all finite. A zoom, a
 * symlog constant, an empty scale: not a pan.
 */
export function isTranslation(base: Float32Array, now: Float32Array): boolean {
	for (let at = 0; at < 8; at += 4) {
		const p3 = now[at + 2];
		if (!Number.isFinite(now[at]) || !Number.isFinite(p3) || p3 === 0) return false;
		if (Math.abs(p3 - base[at + 2]) > Math.abs(p3) * 1e-6) return false;
		if (!Object.is(now[at + 3], base[at + 3])) return false;
	}
	return true;
}

/**
 * Where a plot pixel's texel is in the image, per axis `q = a · p + b`: x
 * from the plot's left, y from its top (as the plot draws: y up the domain is
 * down the screen). `image` is the image's (widened) scales, `now` this
 * frame's. In the difference form the shader uses: (p1 − p1') scaled, not
 * each value, so the domain's distance from zero costs no precision of its
 * own.
 */
export function imageMap(
	image: Float32Array,
	now: Float32Array,
	rect: ImageRect
): { ax: number; bx: number; ay: number; by: number } {
	const kx = image[2] * rect.texW;
	const ky = image[6] * rect.texH;
	return {
		ax: kx / (now[2] * rect.w),
		bx: (now[0] - image[0]) * kx,
		ay: ky / (now[6] * rect.h),
		by: rect.texH - (now[4] - image[4]) * ky - ky / now[6]
	};
}

/** Whether the image covers the whole plot under `map`, to `slack` texels. */
export function imageCovers(
	map: { ax: number; bx: number; ay: number; by: number },
	rect: ImageRect,
	slack = 0.5
): boolean {
	const x0 = map.bx;
	const x1 = map.ax * rect.w + map.bx;
	const y0 = map.by;
	const y1 = map.ay * rect.h + map.by;
	const lo = -slack;
	return (
		Math.min(x0, x1) >= lo &&
		Math.max(x0, x1) <= rect.texW + slack &&
		Math.min(y0, y1) >= lo &&
		Math.max(y0, y1) <= rect.texH + slack
	);
}

/**
 * Whether the pan has used half the image's margin on a side (an axis with a
 * margin): when its renewal starts, so the next image is whole before the
 * pan reaches its edge.
 */
export function marginHalfUsed(
	map: { ax: number; bx: number; ay: number; by: number },
	rect: ImageRect
): boolean {
	const left = map.bx;
	const right = rect.texW - (map.ax * rect.w + map.bx);
	const top = map.by;
	const bottom = rect.texH - (map.ay * rect.h + map.by);
	return (
		(rect.mx > 0 && Math.min(left, right) < rect.mx / 2) ||
		(rect.my > 0 && Math.min(top, bottom) < rect.my / 2)
	);
}

/**
 * Whether a renewal should start now: half the margin used on a side, or
 * less margin left in the direction the pan moves than it will cover while a
 * renewal is drawn (`frames` frames at `dbx`, `dby` texels a frame: how far
 * the plot's place in the image moves), with half again to spare. A fast pan
 * starts its renewal early enough to land before the pan reaches the edge.
 */
export function renewalDue(
	map: { ax: number; bx: number; ay: number; by: number },
	rect: ImageRect,
	dbx: number,
	dby: number,
	frames: number
): boolean {
	if (marginHalfUsed(map, rect)) return true;
	const ahead = 1.5 * frames;
	if (rect.mx > 0 && Number.isFinite(dbx) && dbx !== 0) {
		const left = dbx > 0 ? rect.texW - (map.ax * rect.w + map.bx) : map.bx;
		if (left < Math.abs(dbx) * ahead) return true;
	}
	if (rect.my > 0 && Number.isFinite(dby) && dby !== 0) {
		const left = dby > 0 ? rect.texH - (map.ay * rect.h + map.by) : map.by;
		if (left < Math.abs(dby) * ahead) return true;
	}
	return false;
}

/** Bytes of the composite's uniform (IMAGE_COMPOSITE_WGSL's ImageParams). */
export const IMAGE_PARAMS_BYTES = 48;

/**
 * The image's uniform, written once when it is drawn: its widened scales
 * (p1, p3 per axis), the plot's origin on the canvas and size, the texture's
 * size. Into `out` (12 floats).
 */
export function imageParams<T extends Float32Array>(
	out: T,
	image: Float32Array,
	rect: ImageRect,
	plotX: number,
	plotY: number
): T {
	out[0] = image[0];
	out[1] = image[2];
	out[2] = image[4];
	out[3] = image[6];
	out[4] = plotX;
	out[5] = plotY;
	out[6] = rect.w;
	out[7] = rect.h;
	out[8] = rect.texW;
	out[9] = rect.texH;
	out[10] = 0;
	out[11] = 0;
	return out;
}

/**
 * The composite: one triangle over the plot's viewport, each fragment the
 * image's texel under it through this frame's scales (the chart's
 * immediates, set for the pass) and the image's (the uniform): imageMap, per
 * fragment. Linear sampling; past the image, nothing. Premultiplied, as every
 * layer draws, laid over what is beneath as the layer would have drawn there.
 */
export const IMAGE_COMPOSITE_WGSL = /* wgsl */ `
requires immediate_address_space;

struct ScaleParam { p1: f32, p2: f32, p3: f32, p4: f32 };
struct ChartScales { x: ScaleParam, y: ScaleParam, entrance: vec4<f32>, rows: vec4<u32> };
var<immediate> chartScales: ChartScales;

struct ImageParams {
  // The image's scales: (x p1, x p3, y p1, y p3).
  scales: vec4<f32>,
  // The plot's origin on the canvas and its size, device px.
  plot: vec4<f32>,
  // The texture's size.
  tex: vec2<f32>,
  _pad: vec2<f32>,
};
@group(0) @binding(0) var<uniform> image: ImageParams;
@group(0) @binding(1) var imageTex: texture_2d<f32>;
@group(0) @binding(2) var imageSampler: sampler;

@vertex fn imageVertex(@builtin(vertex_index) i: u32) -> @builtin(position) vec4<f32> {
  let p = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0);
}

@fragment fn imageFragment(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
  let p = pos.xy - image.plot.xy;
  let kx = image.scales.y * image.tex.x;
  let ky = image.scales.w * image.tex.y;
  let qx = (chartScales.x.p1 - image.scales.x) * kx + p.x * kx / (chartScales.x.p3 * image.plot.z);
  let qy = image.tex.y - (chartScales.y.p1 - image.scales.z) * ky - ky / chartScales.y.p3
    + p.y * ky / (chartScales.y.p3 * image.plot.w);
  let q = vec2<f32>(qx, qy);
  if (any(q < vec2<f32>(0.0)) || any(q > image.tex)) { discard; }
  return textureSampleLevel(imageTex, imageSampler, q / image.tex, 0.0);
}
`;
