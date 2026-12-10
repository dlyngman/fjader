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
 * The margins of an image that holds `box` (plot px, past the plot: what a
 * gesture can reach, fixed at its start) around a plot of `w` × `h`, into
 * `out`: an image renewed during the gesture is of what the gesture can
 * reach, not of what the pointer can reach from where it has got to (which a
 * pan's lead and the springs' lag put short of it on the side left behind,
 * so that every renewal asked for the next). Cut back to `maxDim` as
 * reachMargins does.
 */
export function boxMargins(
	box: DataBox,
	w: number,
	h: number,
	maxDim: number,
	out: Margins
): Margins {
	out.left = Math.max(0, -box.x0);
	out.right = Math.max(0, box.x1 - w);
	out.top = Math.max(0, -box.y0);
	out.bottom = Math.max(0, box.y1 - h);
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
 * How near a zoom's end must be to where its next image would be drawn (as
 * a ratio of spans) for the image to be drawn at the end instead: the last
 * image of a zoom is then the view at rest.
 */
export const IMAGE_STRETCH_ZOOM = 1.05;
/** An image stretched past this is not exact: renewed, so that at rest it is. */
export const IMAGE_STRETCH_EXACT = 1 + 1e-4;

/**
 * How far `to` is zoomed from `from`, in logs of the span, on the axis where
 * that is more: positive zoomed in. 0 for a pan.
 */
export function zoomBetween(from: Float32Array, to: Float32Array): number {
	const x = Math.log(to[2] / from[2]);
	const y = Math.log(to[6] / from[6]);
	const z = Math.abs(x) >= Math.abs(y) ? x : y;
	return Number.isFinite(z) ? z : 0;
}

/**
 * How far from the view's zoom (logs of the span) an image has its full
 * share of a mix, and where it has none: 1.5× and 2.5×.
 */
export const IMAGE_MIX_NEAR = Math.log(1.5);
export const IMAGE_MIX_FAR = Math.log(2.5);

/** The share of a mix an image `z` from the view's zoom keeps: all within IMAGE_MIX_NEAR, none past IMAGE_MIX_FAR. */
export function mixShare(z: number): number {
	const d = Math.abs(z);
	return Math.min(1, Math.max(0, (IMAGE_MIX_FAR - d) / (IMAGE_MIX_FAR - IMAGE_MIX_NEAR)));
}

/**
 * A zoom out to a fixed end further than this (a ratio of spans; a reset by
 * double click is one) has its end's image drawn first, and kept: it is the
 * image the zoom rests on, and it reaches all the zoom will show.
 */
export const IMAGE_END_FIRST = 1.5;

/** An image within this of the view's zoom (logs of the span) is at it: exact, shown alone. */
export const IMAGE_AT_VIEW = 1e-4;

/**
 * How much of each of a chart's images is shown, into `out` (summing to 1,
 * or all 0 with none to show). `z[i]`: how far image i is zoomed from the
 * view (zoomBetween(now, its scales); NaN: not to be shown); `serial[i]`:
 * the order they became whole in; `skip`: one left out (−1: none).
 * - One at the view's zoom: that one alone (the newest of several: a pan's
 *   renewal replaces the image it renews).
 * - Else the nearest zoomed out and the nearest zoomed in, by where the view
 *   is between them in logs of the span: as mip levels are. One is a little
 *   large and one a little small, by amounts that cancel in the mix, so the
 *   dots keep their size through a zoom, to first order.
 * - Only one side: that one alone, stretched.
 * - One of the two far from the view (a fast zoom's images are far apart; a
 *   zoom out's end, drawn first, is far until the zoom is nearly there): it
 *   has less of the mix the further it is (mixShare), none past
 *   IMAGE_MIX_FAR, so that an image is not shown at twice its size as a
 *   ghost over the one beside it.
 */
export function imageWeights(
	out: Float32Array,
	z: ArrayLike<number>,
	serial: ArrayLike<number>,
	skip: number
): Float32Array {
	out.fill(0);
	let at = -1;
	let behind = -1;
	let ahead = -1;
	for (let i = 0; i < z.length; i++) {
		const zi = z[i];
		if (i === skip || Number.isNaN(zi)) continue;
		if (Math.abs(zi) <= IMAGE_AT_VIEW) {
			if (at < 0 || serial[i] > serial[at]) at = i;
		} else if (zi < 0) {
			if (behind < 0 || zi > z[behind]) behind = i;
		} else if (ahead < 0 || zi < z[ahead]) {
			ahead = i;
		}
	}
	if (at >= 0) out[at] = 1;
	else if (behind >= 0 && ahead >= 0) {
		const t = -z[behind] / (z[ahead] - z[behind]);
		const a = t * mixShare(z[ahead]);
		const b = (1 - t) * mixShare(z[behind]);
		if (a + b > 0) {
			out[ahead] = a / (a + b);
			out[behind] = b / (a + b);
		} else out[t >= 0.5 ? ahead : behind] = 1;
	} else if (behind >= 0) out[behind] = 1;
	else if (ahead >= 0) out[ahead] = 1;
	return out;
}

/** The most zoomAhead goes past a zoom's end, as a multiple of the way there. */
const ZOOM_AHEAD_MOST = 16;

/**
 * The scales an image is drawn at ahead of a zoom, into `out` (`now`, with
 * each axis's p1, p2 and p3 moved on): `lead` (logs of the span, on the axis
 * zooming most) along the way from `now` to the zoom's `end` ([p1, p2, p3]
 * for x then y, in the scales' units), each axis's start moved as its span
 * changes, so the point the zoom is about stays where it is. At the end
 * itself when `lead` is the whole way; past it when more (a zoom whose end
 * is still moving). An axis that only pans goes toward its end, no further.
 */
export function zoomAhead(
	out: Float32Array,
	now: Float32Array,
	end: Float64Array,
	lead: number
): Float32Array {
	out.set(now);
	const dx = Math.log(end[2] / now[2]);
	const dy = Math.log(end[5] / now[6]);
	const d = Math.max(Math.abs(dx), Math.abs(dy));
	if (!Number.isFinite(d) || !Number.isFinite(lead)) return out;
	const f = d > 1e-6 ? Math.min(lead / d, ZOOM_AHEAD_MOST) : 1;
	for (let axis = 0; axis < 2; axis++) {
		const at = axis * 4;
		const e = axis * 3;
		if (f === 1) {
			out[at] = end[e];
			out[at + 1] = end[e + 1];
			out[at + 2] = end[e + 2];
			continue;
		}
		const span = 1 / now[at + 2];
		const endSpan = 1 / end[e + 2];
		const next = span * Math.pow(endSpan / span, f);
		const share =
			Math.abs(endSpan - span) > Math.abs(span) * 1e-9
				? (next - span) / (endSpan - span)
				: Math.min(f, 1);
		const p1 = now[at] + (end[e] - now[at]) * share;
		out[at] = p1;
		out[at + 1] = p1 + next;
		out[at + 2] = 1 / next;
	}
	return out;
}

/** Frames after a zoom's end last moved that it counts as still moving (wheel steps come apart). */
export const IMAGE_END_MOVING_FRAMES = 6;

/**
 * How long after the image before it a zoom's next image is drawn for, as a
 * multiple of the frames a renewal takes: whole before the zoom reaches the
 * one before it, so the view is always between two whole images.
 */
export const IMAGE_ZOOM_AHEAD = 1.5;
/** The same while input goes on, by the zoom's speed now: more, since a zoom that has just begun is still gathering speed. */
export const IMAGE_ZOOM_AHEAD_INPUT = 2;

/**
 * How far ahead of a zoom its next image is drawn, in logs of the span, and
 * whether that is the zoom's end (`atEnd`, into `out`). `toAhead`: how far
 * the scales say the zoom will have gone IMAGE_ZOOM_AHEAD renewals after it
 * reaches the image before (the springs' own prediction, which holds while
 * no input follows). `toEnd`: how far the zoom's end is. `floor`: how far it
 * is at the least while the end still moves (input goes on, and the
 * prediction falls short): the image before, and what the zoom covers at
 * its speed now.
 * - The end within IMAGE_STRETCH_ZOOM of that, and fixed: at the end.
 */
export function zoomLead(
	toAhead: number,
	toEnd: number,
	floor: number,
	endMoving: boolean,
	out: { lead: number; atEnd: boolean }
): { lead: number; atEnd: boolean } {
	const d = Math.abs(toEnd);
	let lead = Math.abs(toAhead);
	if (endMoving) lead = Math.max(lead, floor);
	out.atEnd = !endMoving && d <= lead + Math.log(IMAGE_STRETCH_ZOOM);
	out.lead = out.atEnd ? d : lead;
	return out;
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
 * Frames an image that became whole is brought into the mix over
 * (imageWeights with it against without): a pan's renewal crossfades in over
 * the image it renews, the exact image at rest over a stretched one, and a
 * zoom's image that became whole late (the view already past the one before
 * it) does not appear at a step.
 */
export const IMAGE_FADE_FRAMES = 4;

/** The most images a chart keeps: two the view is between, and the next being drawn. */
export const IMAGE_FACES = 3;

/** Bytes of the composite's weights uniform (IMAGE_COMPOSITE_WGSL's Mix). */
export const IMAGE_FADE_BYTES = 16;

/**
 * The composite: one triangle over the plot's viewport, each fragment the
 * images' texels under it through this frame's scales (the chart's
 * immediates, set for the pass) and each image's (its uniform): imageMap,
 * per fragment. Up to three images, each by its weight (`mix.w`,
 * imageWeights): a sum of premultiplied colour is an exact mix, its coverage
 * kept. Where an image does not reach (a zoom's next image, drawn ahead, is
 * of less than the view), the others share its weight, taking it over toward
 * its edge. An image may lie under the mix instead (a negative weight): shown
 * where the mix does not reach, so that a zoom out that outruns its images
 * has its end's image around them, not an empty rim. Linear sampling; past
 * all that are shown, nothing. Premultiplied, as every layer draws, laid
 * over what is beneath as the layer would have drawn there.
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
struct Mix { w: vec4<f32> };
@group(0) @binding(0) var<uniform> imageA: ImageParams;
@group(0) @binding(1) var texA: texture_2d<f32>;
@group(0) @binding(2) var imageSampler: sampler;
@group(0) @binding(3) var<uniform> imageB: ImageParams;
@group(0) @binding(4) var texB: texture_2d<f32>;
@group(0) @binding(5) var<uniform> mixed: Mix;
@group(0) @binding(6) var<uniform> imageC: ImageParams;
@group(0) @binding(7) var texC: texture_2d<f32>;

@vertex fn imageVertex(@builtin(vertex_index) i: u32) -> @builtin(position) vec4<f32> {
  let p = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0);
}

// An image's texel coordinate under the fragment at pos (the plot's place
// is the image's own: one of another layout has no weight).
fn imageAt(params: ImageParams, pos: vec2<f32>) -> vec2<f32> {
  let p = pos - params.plot.xy;
  let kx = params.scales.y * params.bounds.x;
  let ky = params.scales.w * params.bounds.y;
  let qx = (chartScales.x.p1 - params.scales.x) * kx + p.x * kx / (chartScales.x.p3 * params.plot.z);
  let qy = params.bounds.y - (chartScales.y.p1 - params.scales.z) * ky - ky / chartScales.y.p3
    + p.y * ky / (chartScales.y.p3 * params.plot.w);
  return vec2<f32>(qx, qy);
}

// How much of an image there is at texel q: all within it, none past it,
// less toward its edge (over an eighth of its shorter side, FEATHER texels at
// least), so that where an image ends within the plot what is shown goes
// over to the others without an edge.
const FEATHER: f32 = 32.0;
fn presence(params: ImageParams, q: vec2<f32>) -> f32 {
  let inside = min(min(q.x, q.y), min(params.bounds.x - q.x, params.bounds.y - q.y));
  let width = max(FEATHER, 0.125 * min(params.bounds.x, params.bounds.y));
  return clamp(inside / width, 0.0, 1.0);
}

// All sampled in uniform control flow (the samples are taken, then mixed
// or dropped), as WGSL asks.
//
// A weight above 0: the image's share of the mix. Below 0: the image lies
// under the mix (by that much), shown where the mix does not reach. With
// nothing under it, the mix is shares of what is there (an image shown alone
// keeps its edge); with something, what the mix lacks toward its images'
// edges is the image under it.
@fragment fn imageFragment(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
  let qa = imageAt(imageA, pos.xy);
  let qb = imageAt(imageB, pos.xy);
  let qc = imageAt(imageC, pos.xy);
  let a = textureSampleLevel(texA, imageSampler, qa / imageA.tex, 0.0);
  let b = textureSampleLevel(texB, imageSampler, qb / imageB.tex, 0.0);
  let c = textureSampleLevel(texC, imageSampler, qc / imageC.tex, 0.0);
  let pa = presence(imageA, qa);
  let pb = presence(imageB, qb);
  let pc = presence(imageC, qc);
  let wa = max(mixed.w.x, 0.0) * pa;
  let wb = max(mixed.w.y, 0.0) * pb;
  let wc = max(mixed.w.z, 0.0) * pc;
  let ua = max(-mixed.w.x, 0.0) * pa;
  let ub = max(-mixed.w.y, 0.0) * pb;
  let uc = max(-mixed.w.z, 0.0) * pc;
  let sum = wa + wb + wc;
  let under = ua + ub + uc;
  let top = a * wa + b * wb + c * wc;
  let beneath = (a * ua + b * ub + c * uc) / max(under, 1e-6);
  let shares = top / max(sum, 1e-6);
  let filled = top + beneath * (1.0 - min(sum, 1.0));
  let colour = mix(shares, filled, clamp(under, 0.0, 1.0));
  if ((sum <= 0.0 && under <= 0.0) || colour.a <= 0.0) { discard; }
  return colour;
}
`;
