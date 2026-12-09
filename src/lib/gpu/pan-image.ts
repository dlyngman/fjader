/**
 * A layer's image for panning: while a chart pans, a heavy layer that can be
 * translated is not drawn; an image of it, drawn when the pan began, is laid
 * where the layer stands, through the chart's scales as each frame draws them
 * (GPUCoordinator). A pan frame then costs a texture read a pixel, not the
 * layer's draw.
 *
 * The image is the plot plus what a drag can still bring into view, as far
 * as there is data (reachMargins), so a pan uncovers image, not nothing. It is drawn with the chart's scales WIDENED by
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

/** How far beyond the plot an image reaches on each side, device px. */
export interface Margins {
	left: number;
	right: number;
	top: number;
	bottom: number;
}

/** An image's texture and the plot's place in it, device px. */
export interface ImageRect extends Margins {
	/** The texture's size: whole pixels (`right` and `bottom` take the rounding). */
	texW: number;
	texH: number;
	/** The plot's size, device px (the viewport's, not rounded). */
	w: number;
	h: number;
}

/**
 * The image for a plot of `w` × `h` device px reaching `margins` beyond it.
 * The texture is whole pixels; the right and bottom margins take what
 * rounding up adds.
 */
export function imageRect(w: number, h: number, margins: Margins): ImageRect {
	const texW = Math.max(1, Math.ceil(w + margins.left + margins.right));
	const texH = Math.max(1, Math.ceil(h + margins.top + margins.bottom));
	return {
		texW,
		texH,
		left: margins.left,
		top: margins.top,
		right: texW - w - margins.left,
		bottom: texH - h - margins.top,
		w,
		h
	};
}

/** Device px beyond the data's extent an image takes in: a dot at the extent, whole. */
export const IMAGE_PAD_PX = 8;

/**
 * How far a drag can still take the pointer, CSS px: to the screen's edges
 * (with pointer capture a drag goes on past the window). A drag moves the
 * plot's content 1:1 with the pointer (the scales' springs smooth it, nothing
 * more), so this is how much of what lies beyond the plot it can bring into
 * view: dragging right shows what is to the left.
 */
export interface Reach {
	left: number;
	right: number;
	up: number;
	down: number;
}

/** Where the data's extent lies in plot pixels (x from the left, y from the top); may pass the plot. */
export interface DataBox {
	x0: number;
	x1: number;
	y0: number;
	y1: number;
}

/**
 * The data's extent (`ex`, `ey`: each axis's [lo, hi] in its scale's own
 * units, as p1 and p3 are) in plot pixels under this frame's scales `now`.
 * Into `out`.
 */
export function dataBox(
	now: Float32Array,
	ex: Float64Array,
	ey: Float64Array,
	w: number,
	h: number,
	out: DataBox
): DataBox {
	const ax = (u: number) => (u - now[0]) * now[2] * w;
	const ay = (u: number) => h - (u - now[4]) * now[6] * h;
	const a = ax(ex[0]);
	const b = ax(ex[1]);
	const c = ay(ey[0]);
	const d = ay(ey[1]);
	out.x0 = Math.min(a, b);
	out.x1 = Math.max(a, b);
	out.y0 = Math.min(c, d);
	out.y1 = Math.max(c, d);
	return out;
}

/**
 * The margins an image needs, device px, for a plot of `w` × `h`: what the
 * pointer can still drag into view (`reach`, CSS px, × `dpr`), and only as
 * far as there is data (`data`, plus IMAGE_PAD_PX): past the data's extent
 * there is nothing to draw. With no reach known (no pointer), IMAGE_MARGIN of
 * the plot each side. A side past `maxDim` (the device's texture limit) with
 * the plot is cut back, both sides alike.
 */
export function reachMargins(
	w: number,
	h: number,
	dpr: number,
	reach: Reach | null,
	data: DataBox | null,
	maxDim: number,
	out: Margins
): Margins {
	const pad = IMAGE_PAD_PX * dpr;
	out.left = reach ? reach.right * dpr : w * IMAGE_MARGIN;
	out.right = reach ? reach.left * dpr : w * IMAGE_MARGIN;
	out.top = reach ? reach.down * dpr : h * IMAGE_MARGIN;
	out.bottom = reach ? reach.up * dpr : h * IMAGE_MARGIN;
	if (data) {
		out.left = Math.min(out.left, Math.max(0, pad - data.x0));
		out.right = Math.min(out.right, Math.max(0, data.x1 - w + pad));
		out.top = Math.min(out.top, Math.max(0, pad - data.y0));
		out.bottom = Math.min(out.bottom, Math.max(0, data.y1 - h + pad));
	}
	const fit = (lo: number, hi: number, plot: number): number => {
		const room = Math.max(0, maxDim - Math.ceil(plot) - 1);
		return lo + hi > room ? room / (lo + hi) : 1;
	};
	const fx = fit(out.left, out.right, w);
	out.left *= fx;
	out.right *= fx;
	const fy = fit(out.top, out.bottom, h);
	out.top *= fy;
	out.bottom *= fy;
	return out;
}

/**
 * The chart's immediates (`ChartScales`: x's p1..p4, y's, then the entrance
 * and rows) with each axis widened to the image, into `out`: the domain grows
 * by each margin at its own end, in the scale's own units (p1 the start, p2
 * the end, p3 one over the span; a log scale's in logs), so the plot's pixels
 * a unit are the image's. Above the plot is the y domain's high end. p4 (a
 * symlog constant) stays.
 */
export function widenScales(out: Float32Array, now: Float32Array, rect: ImageRect): Float32Array {
	out.set(now);
	const widen = (at: number, plot: number, lo: number, hi: number, tex: number) => {
		const p3 = now[at + 2];
		out[at] = now[at] - lo / (plot * p3);
		out[at + 1] = now[at + 1] + hi / (plot * p3);
		out[at + 2] = (p3 * plot) / tex;
	};
	widen(0, rect.w, rect.left, rect.right, rect.texW);
	widen(4, rect.h, rect.bottom, rect.top, rect.texH);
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
 * Whether an image drawn at `base` can be shown at `now` at all, moved and
 * stretched (imageMap maps any span): each axis finite, its direction (the
 * sign of p3) and its constant (p4, symlog's) the same. A zoom keeps an image
 * compatible; an axis flipped or a symlog constant changed does not.
 */
export function isCompatible(base: Float32Array, now: Float32Array): boolean {
	for (let at = 0; at < 8; at += 4) {
		const p3 = now[at + 2];
		if (!Number.isFinite(now[at]) || !Number.isFinite(p3) || p3 === 0) return false;
		if (Math.sign(p3) !== Math.sign(base[at + 2])) return false;
		if (!Object.is(now[at + 3], base[at + 3])) return false;
	}
	return true;
}

/**
 * How far an image is stretched (or shrunk) under `map`: the larger of each
 * axis's scale and its inverse; 1 for a pure pan.
 */
export function imageStretch(map: { ax: number; ay: number }): number {
	const a = Math.abs(map.ax);
	const b = Math.abs(map.ay);
	return Math.max(a, 1 / a, b, 1 / b);
}

/**
 * An image stretched past this during a zoom is renewed (its dots grow or
 * shrink with it until then); once the zoom stops, any stretch past
 * IMAGE_STRETCH_EXACT is: the image is exact again at rest.
 */
export const IMAGE_STRETCH_ZOOM = 1.25;
export const IMAGE_STRETCH_EXACT = 1 + 1e-4;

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

/**
 * Whether the image covers what must be shown under `map`: the plot, or only
 * the part of it within `need` (plot px: where the data is, or where a drag
 * can take the view), to `slack` texels. Nothing to cover covers.
 */
export function imageCovers(
	map: { ax: number; bx: number; ay: number; by: number },
	rect: ImageRect,
	need: DataBox | null = null,
	slack = 0.5
): boolean {
	const nx0 = need ? Math.max(0, need.x0) : 0;
	const nx1 = need ? Math.min(rect.w, need.x1) : rect.w;
	const ny0 = need ? Math.max(0, need.y0) : 0;
	const ny1 = need ? Math.min(rect.h, need.y1) : rect.h;
	if (nx0 >= nx1 || ny0 >= ny1) return true;
	const x0 = map.ax * nx0 + map.bx;
	const x1 = map.ax * nx1 + map.bx;
	const y0 = map.ay * ny0 + map.by;
	const y1 = map.ay * ny1 + map.by;
	return (
		Math.min(x0, x1) >= -slack &&
		Math.max(x0, x1) <= rect.texW + slack &&
		Math.min(y0, y1) >= -slack &&
		Math.max(y0, y1) <= rect.texH + slack
	);
}

/**
 * Whether the image holds `box` (plot px, past the plot too: where a drag can
 * still take the view, as far as there is data) under `map`, to `slack`
 * texels: else a renewal is due. An empty box is held.
 */
export function imageHolds(
	map: { ax: number; bx: number; ay: number; by: number },
	rect: ImageRect,
	box: DataBox,
	slack = 0.5
): boolean {
	if (box.x0 >= box.x1 || box.y0 >= box.y1) return true;
	const x0 = map.ax * box.x0 + map.bx;
	const x1 = map.ax * box.x1 + map.bx;
	const y0 = map.ay * box.y0 + map.by;
	const y1 = map.ay * box.y1 + map.by;
	return (
		Math.min(x0, x1) >= -slack &&
		Math.max(x0, x1) <= rect.texW + slack &&
		Math.min(y0, y1) >= -slack &&
		Math.max(y0, y1) <= rect.texH + slack
	);
}

/**
 * Whether the pan has used half the image's margin on a side (one with a
 * margin): when a renewal starts, when no pointer says how far a pan can go,
 * so the next image is whole before the pan reaches the edge.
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
		(rect.left > 0 && left < rect.left / 2) ||
		(rect.right > 0 && right < rect.right / 2) ||
		(rect.top > 0 && top < rect.top / 2) ||
		(rect.bottom > 0 && bottom < rect.bottom / 2)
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
	if (rect.left + rect.right > 0 && Number.isFinite(dbx) && dbx !== 0) {
		const left = dbx > 0 ? rect.texW - (map.ax * rect.w + map.bx) : map.bx;
		if (left < Math.abs(dbx) * ahead) return true;
	}
	if (rect.top + rect.bottom > 0 && Number.isFinite(dby) && dby !== 0) {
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
 * size (which may be larger: it is kept as it grows) and the image's within
 * it. Into `out` (12 floats).
 */
export function imageParams<T extends Float32Array>(
	out: T,
	image: Float32Array,
	rect: ImageRect,
	plotX: number,
	plotY: number,
	texW: number = rect.texW,
	texH: number = rect.texH
): T {
	out[0] = image[0];
	out[1] = image[2];
	out[2] = image[4];
	out[3] = image[6];
	out[4] = plotX;
	out[5] = plotY;
	out[6] = rect.w;
	out[7] = rect.h;
	out[8] = texW;
	out[9] = texH;
	out[10] = rect.texW;
	out[11] = rect.texH;
	return out;
}

/**
 * Frames a swap of images crossfades over (the composite's `fade`): a
 * renewal's image replaces a stretched one without a step. No renewal starts
 * while one runs (its first slice would clear the image fading out).
 */
export const IMAGE_FADE_FRAMES = 4;

/** Bytes of the composite's fade uniform (IMAGE_COMPOSITE_WGSL's Fade). */
export const IMAGE_FADE_BYTES = 16;

/**
 * The composite: one triangle over the plot's viewport, each fragment the
 * image's texel under it through this frame's scales (the chart's
 * immediates, set for the pass) and the image's (its uniform): imageMap, per
 * fragment. Two images, the one shown and the one it replaced, mixed by
 * `fade.t` (1: the shown alone): a mix of premultiplied colour is an exact
 * crossfade, its coverage kept. Linear sampling; past an image, nothing.
 * Premultiplied, as every layer draws, laid over what is beneath as the layer
 * would have drawn there.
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
  // The texture's size, and the image's within it (from its top left).
  tex: vec2<f32>,
  bounds: vec2<f32>,
};
struct Fade { t: f32, _a: f32, _b: f32, _c: f32 };
@group(0) @binding(0) var<uniform> image: ImageParams;
@group(0) @binding(1) var imageTex: texture_2d<f32>;
@group(0) @binding(2) var imageSampler: sampler;
@group(0) @binding(3) var<uniform> before: ImageParams;
@group(0) @binding(4) var beforeTex: texture_2d<f32>;
@group(0) @binding(5) var<uniform> fade: Fade;

@vertex fn imageVertex(@builtin(vertex_index) i: u32) -> @builtin(position) vec4<f32> {
  let p = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0);
}

// An image's colour at plot pixel p, or nothing past it. Sampled in uniform
// control flow (the sample is taken, then dropped), as WGSL asks.
fn sampleImage(params: ImageParams, tex: texture_2d<f32>, p: vec2<f32>) -> vec4<f32> {
  let kx = params.scales.y * params.bounds.x;
  let ky = params.scales.w * params.bounds.y;
  let qx = (chartScales.x.p1 - params.scales.x) * kx + p.x * kx / (chartScales.x.p3 * params.plot.z);
  let qy = params.bounds.y - (chartScales.y.p1 - params.scales.z) * ky - ky / chartScales.y.p3
    + p.y * ky / (chartScales.y.p3 * params.plot.w);
  let q = vec2<f32>(qx, qy);
  let c = textureSampleLevel(tex, imageSampler, q / params.tex, 0.0);
  let inside = all(q >= vec2<f32>(0.0)) && all(q <= params.bounds);
  return select(vec4<f32>(0.0), c, inside);
}

@fragment fn imageFragment(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
  let p = pos.xy - image.plot.xy;
  let shown = sampleImage(image, imageTex, p);
  let replaced = sampleImage(before, beforeTex, p);
  let c = mix(replaced, shown, clamp(fade.t, 0.0, 1.0));
  if (c.a <= 0.0) { discard; }
  return c;
}
`;
