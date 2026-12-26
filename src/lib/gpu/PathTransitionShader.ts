import { CURVE_CONFIGS, getCurveResolution, getCurveWGSL } from './CurveShaderLib';
import { MAX_WORKGROUPS } from './device-limits';
import { NAN_WGSL } from './NanShaderLib';
import type { FoldScaleKind } from './ScaleNormalize';
import type { CurveType } from '$lib/types';

/**
 * The two kernels that start a path's transition: a line's or an area's drawn
 * SHAPE travels from what was on screen to the new result, whatever happened
 * to its rows (a rebin, a moved window, a filter on a raw line).
 *
 *   EXTRACT  one side's rows  →  a polyline per slot, as drawn
 *   MERGE    two polylines    →  samples at every vertex of either, each with
 *                                where it starts (`from`) and where it ends (`to`)
 *
 * A SLOT is one (facet, series): slot `f · S + s`, `S` the series slots of
 * the transition (the union of both sides' series; which series a slot is, is
 * a lookup the caller writes). A side's polyline for slot `k` is vertices
 * `[k·M, (k+1)·M)`; the merged samples of slot `k` are `[k·2M, (k+1)·2M)`.
 * A NaN dim ends a slot's vertices. `M`, the stride, is decided on the CPU
 * (`transitionBudget`): nothing is read back.
 *
 * A VERTEX is `vec4f(dim, a, b, colour)`: `a` a line's value or an area's
 * top, `b` an area's bottom. An area's two edges share their vertices: where
 * a curve puts a vertex along the dim depends on the four dims around the
 * segment only, never on the values (CurveShaderLib), so one walk emits both.
 * A vertex whose `a` is NaN is a GAP: the path breaks there.
 *
 * COORDINATES. Dim and values are SCALE-LINEARIZED (`linearize`): they depend
 * on the scale's kind only, never its domain, so two sides extracted under
 * different domains stay comparable, and a straight line between two
 * vertices is straight on screen on every scale kind. A curve is evaluated
 * in PIXELS, under the side's own scale, as the path shader evaluates it, so
 * its subdivision (one vertex per 4 px of chord) and the monotone curve's
 * thresholds mean what they mean when drawn. Merge writes data units again.
 *
 * ONE INVOCATION PER SLOT, walking its rows in order, in both kernels: how
 * many vertices a segment takes depends on its length, so where a vertex
 * lands depends on every segment before it, and a merge is a two-pointer
 * walk. The references below are the kernels line for line, in f64.
 *
 * Params are a uniform buffer, not immediates: they are fixed per dispatch,
 * and the kernels run once per transition.
 */

/**
 * A slot's vertices never pass this, whatever the curve. Sized for what a
 * decimated line draws at rest: four points a device-pixel bin, twice that
 * for a curve that reads its neighbours.
 */
export const TRANSITION_SLOT_MAX = 32_768;
/**
 * What a slot is REFINED up to: a curve's subdivisions, and a restart's
 * doubling, stop here. A slot is longer only when its rows alone need it.
 */
export const TRANSITION_REFINE_MAX = 4096;
/** Nor a transition's vertices over all its slots: a facet grid of hundreds stays small. */
export const TRANSITION_TOTAL_MAX = 262_144;

/** Floats per extracted vertex: dim, a, b, colour. */
export const VERTEX_FLOATS = 4;

/** The curves the kernels evaluate: CurveShaderLib's, by the names it compiles. */
export type PathCurve = keyof typeof CURVE_CONFIGS & CurveType;

/** Whether a curve's segment reads the points before and after it. */
function usesNeighbours(curve: CurveType): boolean {
	return curve === 'catmull-rom' || curve === 'monotone-x' || curve === 'monotone-y';
}

/**
 * The stride and the cap on a segment's subdivisions for a transition whose
 * busiest slot has `points` rows on either side, or null when it cannot be
 * drawn within the limits and snaps.
 *
 * A slot emits at most `segments · cap + 1` vertices, gaps included. When the
 * curve's own resolution fits, the cap is that resolution and the polyline
 * is the curve as drawn; when it does not, every segment is subdivided less.
 * Never truncated: a transition drawn coarser than its rest states, not a
 * cut one.
 */
export function transitionBudget(
	points: number,
	slots: number,
	curve: CurveType
): { stride: number; segCap: number } | null {
	// A workgroup a slot.
	if (points < 1 || slots < 1 || slots > MAX_WORKGROUPS) return null;
	const resolution = getCurveResolution(curve);
	const limit = Math.min(TRANSITION_SLOT_MAX, Math.floor(TRANSITION_TOTAL_MAX / slots));
	// The fewest vertices a slot may need. A point before a gap is two (itself,
	// then the gap), and the gap's own row none: a vertex a row. But a curve
	// that reads its neighbours breaks on BOTH sides of a gap's neighbour, so
	// with gaps among them most of its points can be two.
	const least = usesNeighbours(curve) ? points * 2 + 1 : points + 1;
	if (least > limit) return null;
	// The curve as drawn up to the refinement's limit; past it, what the rows need.
	const refined = Math.min(limit, TRANSITION_REFINE_MAX, points * resolution + 1);
	const stride = Math.max(least, refined);
	const segCap = Math.min(resolution, Math.floor((stride - 1) / Math.max(1, points - 1)));
	return { stride, segCap };
}

// ===== COORDINATES =====

/**
 * A value on a scale of `kind`, linearized: where it sits along the scale
 * before the domain is applied. Ascends with the value on every kind, so a
 * reversed domain reverses nothing here. `c` is a symlog scale's constant.
 */
export function linearize(kind: FoldScaleKind, value: number, c: number): number {
	switch (kind) {
		case 'linear':
			return value;
		case 'log':
			return Math.log(Math.max(value, 1e-38));
		case 'symlog':
			return Math.sign(value) * Math.log(1 + Math.abs(value) / c);
	}
}

/** `linearize`'s inverse. */
export function delinearize(kind: FoldScaleKind, lin: number, c: number): number {
	switch (kind) {
		case 'linear':
			return lin;
		case 'log':
			return Math.exp(lin);
		case 'symlog':
			return Math.sign(lin) * c * (Math.exp(Math.abs(lin)) - 1);
	}
}

function linearizeExpr(kind: FoldScaleKind, v: string, c: string): string {
	switch (kind) {
		case 'linear':
			return `(${v})`;
		case 'log':
			return `log(max(${v}, 1e-38))`;
		case 'symlog':
			return `(sign(${v}) * log(1.0 + abs(${v}) / ${c}))`;
	}
}

function delinearizeExpr(kind: FoldScaleKind, v: string, c: string): string {
	switch (kind) {
		case 'linear':
			return `(${v})`;
		case 'log':
			return `exp(${v})`;
		case 'symlog':
			return `(sign(${v}) * ${c} * (exp(abs(${v})) - 1.0))`;
	}
}

/**
 * A scale as a side was drawn under it: its kind, its packed params (`p1` the
 * linearized domain's start, `p3` one over its length, `p4` a symlog's
 * constant: ScaleNormalize), and the pixels its range spans (`px0` where the
 * domain starts, `pxLen` signed).
 */
export interface PathScale {
	kind: FoldScaleKind;
	p: ArrayLike<number>;
	px0: number;
	pxLen: number;
}

/** A linearized value in pixels under `scale`. */
function toPx(scale: PathScale, lin: number): number {
	return scale.px0 + (lin - scale.p[0]) * scale.p[2] * scale.pxLen;
}

/** `toPx`'s inverse. */
function fromPx(scale: PathScale, px: number): number {
	return scale.p[0] + (px - scale.px0) / scale.pxLen / scale.p[2];
}

// ===== CURVES, IN JS =====

type Point = readonly [number, number];

/** CurveShaderLib's monotoneInterp, transcribed: [independent, dependent]. */
function monotoneReference(
	i0: number,
	d0: number,
	i1: number,
	d1: number,
	i2: number,
	d2: number,
	i3: number,
	d3: number,
	t: number
): Point {
	const h0 = i1 - i0;
	const h1 = i2 - i1;
	const h2 = i3 - i2;
	if (Math.abs(h1) < 0.001) return [i1 + (i2 - i1) * t, d1 + (d2 - d1) * t];
	const s0 = Math.abs(h0) < 0.001 ? 0 : (d1 - d0) / h0;
	const s1 = (d2 - d1) / h1;
	const s2 = Math.abs(h2) < 0.001 ? 0 : (d3 - d2) / h2;
	const m1 =
		Math.abs(h0) < 0.001
			? s1
			: s0 * s1 <= 0
				? 0
				: (3 * (h0 + h1)) / ((h0 + 2 * h1) / s0 + (2 * h0 + h1) / s1);
	const m2 =
		Math.abs(h2) < 0.001
			? s1
			: s1 * s2 <= 0
				? 0
				: (3 * (h1 + h2)) / ((h1 + 2 * h2) / s1 + (2 * h1 + h2) / s2);
	const t2 = t * t;
	const t3 = t2 * t;
	const dep =
		(2 * t3 - 3 * t2 + 1) * d1 +
		(t3 - 2 * t2 + t) * (m1 * h1) +
		(-2 * t3 + 3 * t2) * d2 +
		(t3 - t2) * (m2 * h1);
	return [i1 + (i2 - i1) * t, dep];
}

/** CurveShaderLib's bumpInterp, transcribed: [independent, dependent]. */
function bumpReference(i1: number, d1: number, i2: number, d2: number, t: number): Point {
	const mid = (i1 + i2) * 0.5;
	const u = 1 - t;
	return [
		u * u * u * i1 + 3 * u * t * mid + t * t * t * i2,
		u * u * (1 + 2 * t) * d1 + t * t * (3 - 2 * t) * d2
	];
}

/**
 * CurveShaderLib's `evaluateCurve` for `curve`, in JS: the point at `t` on
 * the segment from `p1` to `p2`, in whatever space the points are in (the
 * kernels pass pixels).
 */
export function evaluateCurveReference(
	curve: CurveType,
	p0: Point,
	p1: Point,
	p2: Point,
	p3: Point,
	t: number
): Point {
	const mix = (a: number, b: number, k: number) => a + (b - a) * k;
	switch (curve) {
		case 'step-after':
			return t < 0.5
				? [mix(p1[0], p2[0], t * 2), p1[1]]
				: [p2[0], mix(p1[1], p2[1], (t - 0.5) * 2)];
		case 'step-before':
			return t < 0.5
				? [p1[0], mix(p1[1], p2[1], t * 2)]
				: [mix(p1[0], p2[0], (t - 0.5) * 2), p2[1]];
		case 'step': {
			const midX = mix(p1[0], p2[0], 0.5);
			const third = 1 / 3;
			if (t < third) return [mix(p1[0], midX, t * 3), p1[1]];
			if (t < third * 2) return [midX, mix(p1[1], p2[1], (t - third) * 3)];
			return [mix(midX, p2[0], (t - third * 2) * 3), p2[1]];
		}
		case 'catmull-rom': {
			const t2 = t * t;
			const t3 = t2 * t;
			const at = (i: 0 | 1) => {
				const a = -0.5 * p0[i] + 1.5 * p1[i] - 1.5 * p2[i] + 0.5 * p3[i];
				const b = p0[i] - 2.5 * p1[i] + 2 * p2[i] - 0.5 * p3[i];
				const c = -0.5 * p0[i] + 0.5 * p2[i];
				return a * t3 + b * t2 + c * t + p1[i];
			};
			return [at(0), at(1)];
		}
		case 'monotone-x':
			return monotoneReference(p0[0], p0[1], p1[0], p1[1], p2[0], p2[1], p3[0], p3[1], t);
		case 'monotone-y': {
			const r = monotoneReference(p0[1], p0[0], p1[1], p1[0], p2[1], p2[0], p3[1], p3[0], t);
			return [r[1], r[0]];
		}
		case 'bump-x':
			return bumpReference(p1[0], p1[1], p2[0], p2[1], t);
		case 'bump-y': {
			const r = bumpReference(p1[1], p1[0], p2[1], p2[0], t);
			return [r[1], r[0]];
		}
		default:
			return [mix(p1[0], p2[0], t), mix(p1[1], p2[1], t)];
	}
}

// ===== EXTRACT =====

/** How a side's rows are laid out (row-layout.ts): runs, or a padded grid's bins and series per facet. */
export type ExtractLayout = { kind: 'runs' } | { kind: 'grid'; bins: number; series: number };

/** What both extract's WGSL and its reference are built from. */
export interface ExtractVariant {
	curve: CurveType;
	/** The path runs along y: its points are (value, dim). */
	swap: boolean;
	dimKind: FoldScaleKind;
	valueKind: FoldScaleKind;
	layout: ExtractLayout['kind'];
	/** Two edges (`a` the top, `b` the bottom), or a line's one. */
	area: boolean;
	colour: boolean;
	faceted: boolean;
}

/** One side's rows, as its renderer has them. */
export interface ExtractSide {
	count: number;
	layout: ExtractLayout;
	dim: ArrayLike<number>;
	a: ArrayLike<number>;
	b?: ArrayLike<number>;
	series: ArrayLike<number>;
	colour?: ArrayLike<number>;
	facet?: ArrayLike<number>;
	/** The scales this side was drawn under. */
	dimScale: PathScale;
	valueScale: PathScale;
}

/** A transition's slots and budget: the same for both sides and for merge. */
export interface TransitionShape {
	/** The series id of each series slot (slot 0 the NULL series, -1). */
	slotSeries: ArrayLike<number>;
	facets: number;
	stride: number;
	segCap: number;
}

export const EXTRACT_BINDINGS = {
	PARAMS: 0,
	OUT: 1,
	SLOT_SERIES: 2,
	DIM: 3,
	A: 4,
	SERIES: 5,
	B: 6,
	COLOUR: 7,
	FACET: 8
} as const;

/** Bytes of extract's params uniform. */
export const EXTRACT_PARAMS_BYTES = 80;

const NONE = 0xffffffff;

export function extractShader(v: ExtractVariant): string {
	const B = EXTRACT_BINDINGS;
	const resolution = getCurveResolution(v.curve);
	const point = v.swap ? 'vec2<f32>(value, dim)' : 'vec2<f32>(dim, value)';
	const dimOf = v.swap ? 'q.y' : 'q.x';
	const valueOf = v.swap ? 'q.x' : 'q.y';
	// A grid's facet is in its row arithmetic: only runs read the column. A
	// binding nothing reads is dropped from an automatic layout, and takes one
	// of the eight storage buffers either way.
	const readsFacet = v.faceted && v.layout === 'runs';
	return /* wgsl */ `
${NAN_WGSL}
${getCurveWGSL(v.curve)}

struct ScaleParam {
  p1: f32,
  p2: f32,
  p3: f32,
  p4: f32,
};

struct Params {
  pointCount: u32,
  seriesSlots: u32,
  facets: u32,
  stride: u32,
  gridBins: u32,
  gridSeries: u32,
  segCap: u32,
  _pad: u32,
  dimScale: ScaleParam,
  valueScale: ScaleParam,
  // Where each scale's domain starts, in pixels, and its signed length.
  dimPx: vec2<f32>,
  valuePx: vec2<f32>,
};

@group(0) @binding(${B.PARAMS}) var<uniform> params: Params;
// Written as bits, through a u32 view: a NaN is then a bit pattern put in
// the buffer, never a float the shader has to make. Chrome's WGSL compiler
// refuses \`bitcast<f32>(NAN_BITS)\` as a constant ("nan cannot be represented
// as f32"); naga accepts it.
@group(0) @binding(${B.OUT}) var<storage, read_write> vertices: array<vec4<u32>>;

/** A vertex, a gap at a dim (its values NaN), and the end of a slot (its dim NaN too). */
fn vertexBits(u: f32, a: f32, b: f32, c: f32) -> vec4<u32> {
  return bitcast<vec4<u32>>(vec4<f32>(u, a, b, c));
}
fn gapBits(u: f32, c: f32) -> vec4<u32> {
  return vec4<u32>(bitcast<u32>(u), NAN_BITS, NAN_BITS, bitcast<u32>(c));
}
const END_BITS: vec4<u32> = vec4<u32>(NAN_BITS, NAN_BITS, NAN_BITS, 0u);
@group(0) @binding(${B.SLOT_SERIES}) var<storage, read> slotSeries: array<f32>;
@group(0) @binding(${B.DIM}) var<storage, read> dimValues: array<f32>;
@group(0) @binding(${B.A}) var<storage, read> aValues: array<f32>;
@group(0) @binding(${B.SERIES}) var<storage, read> seriesValues: array<f32>;
${v.area ? `@group(0) @binding(${B.B}) var<storage, read> bValues: array<f32>;` : ''}
${v.colour ? `@group(0) @binding(${B.COLOUR}) var<storage, read> colourValues: array<f32>;` : ''}
${readsFacet ? `@group(0) @binding(${B.FACET}) var<storage, read> facetValues: array<f32>;` : ''}

const NONE: u32 = 0xffffffffu;
const USES_NEIGHBOURS: bool = ${usesNeighbours(v.curve)};

/** A row as a vertex: linearized dim and values, its colour, whether it can be drawn. */
struct Row {
  u: f32,
  a: f32,
  b: f32,
  c: f32,
  valid: bool,
};

fn readRow(r: u32) -> Row {
  var row: Row;
  let dim = dimValues[r];
  let a = aValues[r];
  ${v.area ? 'let b = bValues[r];' : 'let b = 0.0;'}
  row.valid = !(isNaN(dim) || isNaN(a) || isNaN(b));
  row.u = ${linearizeExpr(v.dimKind, 'dim', 'params.dimScale.p4')};
  row.a = ${linearizeExpr(v.valueKind, 'a', 'params.valueScale.p4')};
  row.b = ${v.area ? linearizeExpr(v.valueKind, 'b', 'params.valueScale.p4') : '0.0'};
  row.c = ${v.colour ? 'colourValues[r]' : '0.0'};
  return row;
}

fn dimPx(u: f32) -> f32 {
  return params.dimPx.x + (u - params.dimScale.p1) * params.dimScale.p3 * params.dimPx.y;
}
fn valuePx(lin: f32) -> f32 {
  return params.valuePx.x + (lin - params.valueScale.p1) * params.valueScale.p3 * params.valuePx.y;
}
fn dimFromPx(px: f32) -> f32 {
  return params.dimScale.p1 + (px - params.dimPx.x) / params.dimPx.y / params.dimScale.p3;
}
fn valueFromPx(px: f32) -> f32 {
  return params.valueScale.p1 + (px - params.valuePx.x) / params.valuePx.y / params.valueScale.p3;
}
fn pointPx(u: f32, lin: f32) -> vec2<f32> {
  let dim = dimPx(u);
  let value = valuePx(lin);
  return ${point};
}

fn inSlot(r: u32, facet: u32, seriesId: f32) -> bool {
  ${readsFacet ? 'let f = facetValues[r];\n  if (isNaN(f) || f < 0.0 || u32(f) != facet) { return false; }' : ''}
  // A row of no series (the tail a decimator pads each series' block with)
  // is in no slot. Said on the bits: a comparison with NaN may be folded.
  let s = seriesValues[r];
  if (isNaN(s)) { return false; }
  return s == seriesId;
}

/** The slot's first row, or NONE when this side has no row of it. */
fn firstRow(facet: u32, seriesId: f32) -> u32 {
  ${
		v.layout === 'grid'
			? `// A grid: row (f·B + b)·S + s. Which s the series is, is read at bin 0.
  let base = facet * params.gridBins * params.gridSeries;
  for (var s = 0u; s < params.gridSeries; s++) {
    let r = base + s;
    if (r < params.pointCount && seriesValues[r] == seriesId) { return r; }
  }
  return NONE;`
			: `// Runs: found by looking, whatever order the series and facets are in.
  for (var r = 0u; r < params.pointCount; r++) {
    if (inSlot(r, facet, seriesId)) { return r; }
  }
  return NONE;`
	}
}

/** The slot's row after \`r\`, or NONE at its end. */
fn nextRow(r: u32, facet: u32, seriesId: f32) -> u32 {
  ${
		v.layout === 'grid'
			? `let bin = (r / params.gridSeries) % params.gridBins;
  let next = r + params.gridSeries;
  if (bin + 1u >= params.gridBins || next >= params.pointCount) { return NONE; }
  return next;`
			: `for (var n = r + 1u; n < params.pointCount; n++) {
    if (inSlot(n, facet, seriesId)) { return n; }
  }
  return NONE;`
	}
}

@compute @workgroup_size(1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let slot = gid.x;
  if (slot >= params.seriesSlots * params.facets) {
    return;
  }
  let facet = slot / params.seriesSlots;
  let seriesId = slotSeries[slot % params.seriesSlots];
  let start = slot * params.stride;
  let end = start + params.stride;
  var w = start;
  // The dim of the vertex before: a vertex never goes back along the dim.
  var prevU = -3.0e38;
  // True at the start: a gap before the slot's first point is not a vertex.
  var lastWasGap = true;

  var r1 = firstRow(facet, seriesId);
  if (r1 != NONE) {
    var r0 = r1;
    var r2 = nextRow(r1, facet, seriesId);
    loop {
      if (r2 == NONE) { break; }
      let r3 = nextRow(r2, facet, seriesId);
      var after = r3;
      if (after == NONE) { after = r2; }

      let p1 = readRow(r1);
      let p2 = readRow(r2);
      var whole = p1.valid && p2.valid;
      if (whole && USES_NEIGHBOURS) {
        // A curve through a neighbour that is a gap is not drawn.
        whole = readRow(r0).valid && readRow(after).valid;
      }

      if (!p1.valid) {
        if (!lastWasGap && w < end) {
          vertices[w] = gapBits(prevU, p1.c);
          w++;
          lastWasGap = true;
        }
      } else if (!whole) {
        // The point, then the break after it.
        let u = max(p1.u, prevU);
        if (w < end) { vertices[w] = vertexBits(u, p1.a, p1.b, p1.c); w++; }
        if (w < end) {
          vertices[w] = gapBits(u, p1.c);
          w++;
        }
        prevU = u;
        lastWasGap = true;
      } else {
        let p0 = readRow(r0);
        let p3 = readRow(after);
        let a0 = pointPx(p0.u, p0.a);
        let a1 = pointPx(p1.u, p1.a);
        let a2 = pointPx(p2.u, p2.a);
        let a3 = pointPx(p3.u, p3.a);
        ${
					v.area
						? `let b0 = pointPx(p0.u, p0.b);
        let b1 = pointPx(p1.u, p1.b);
        let b2 = pointPx(p2.u, p2.b);
        let b3 = pointPx(p3.u, p3.b);`
						: ''
				}
        // One vertex per 4 px of chord, as the path shader subdivides; an
        // area by the longer of its edges, so both share their steps.
        var n = ${resolution}u;
        ${
					resolution > 3
						? `var chord = length(a2 - a1);
        ${v.area ? 'chord = max(chord, length(b2 - b1));' : ''}
        n = clamp(u32(ceil(chord / 4.0)), 1u, ${resolution}u);`
						: ''
				}
        n = min(n, params.segCap);
        for (var j = 0u; j < n; j++) {
          var u = p1.u;
          var a = p1.a;
          var b = p1.b;
          if (j > 0u) {
            let t = f32(j) / f32(n);
            var q = evaluateCurve(a0, a1, a2, a3, t);
            u = dimFromPx(${dimOf});
            a = valueFromPx(${valueOf});
            ${
							v.area
								? `q = evaluateCurve(b0, b1, b2, b3, t);
            b = valueFromPx(${valueOf});`
								: ''
						}
          }
          u = max(u, prevU);
          if (w < end) { vertices[w] = vertexBits(u, a, b, p1.c); w++; }
          prevU = u;
        }
        lastWasGap = false;
      }

      r0 = r1;
      r1 = r2;
      r2 = r3;
    }

    // The last point of the slot.
    let last = readRow(r1);
    if (last.valid) {
      let u = max(last.u, prevU);
      if (w < end) { vertices[w] = vertexBits(u, last.a, last.b, last.c); w++; }
      lastWasGap = false;
    }
  }
  // No gap after the last point, as none before the first: a slot that ends
  // in NaN rows ends at its last point. Left in, a merge would read it as a
  // gap OPENING there, and break a stretch the other side continues with.
  if (lastWasGap && w > start) { w--; }

  // The tail: a NaN dim ends the slot.
  for (; w < end; w++) {
    vertices[w] = END_BITS;
  }
}
`;
}

/**
 * Extract in JS, as the kernel does it: `side`'s rows as a polyline per slot,
 * `VERTEX_FLOATS` floats a vertex, `shape.stride` vertices a slot.
 */
export function extractReference(
	variant: Pick<ExtractVariant, 'curve' | 'swap' | 'area'>,
	side: ExtractSide,
	shape: TransitionShape,
	out?: Float32Array
): Float32Array {
	const { curve, swap, area } = variant;
	const seriesSlots = shape.slotSeries.length;
	const slots = seriesSlots * shape.facets;
	const stride = shape.stride;
	const vertices = out ?? new Float32Array(slots * stride * VERTEX_FLOATS);
	const resolution = getCurveResolution(curve);
	const neighbours = usesNeighbours(curve);
	const { dimScale, valueScale, layout } = side;
	const grid = layout.kind === 'grid' ? layout : null;

	const readRow = (r: number) => {
		const dim = side.dim[r];
		const a = side.a[r];
		const b = area ? side.b![r] : 0;
		return {
			valid: !(Number.isNaN(dim) || Number.isNaN(a) || Number.isNaN(b)),
			u: linearize(dimScale.kind, dim, dimScale.p[3]),
			a: linearize(valueScale.kind, a, valueScale.p[3]),
			b: area ? linearize(valueScale.kind, b, valueScale.p[3]) : 0,
			c: side.colour ? side.colour[r] : 0
		};
	};
	const pointPx = (u: number, lin: number): Point => {
		const dim = toPx(dimScale, u);
		const value = toPx(valueScale, lin);
		return swap ? [value, dim] : [dim, value];
	};
	const dimOf = (q: Point) => fromPx(dimScale, swap ? q[1] : q[0]);
	const valueOf = (q: Point) => fromPx(valueScale, swap ? q[0] : q[1]);

	for (let slot = 0; slot < slots; slot++) {
		const facet = Math.floor(slot / seriesSlots);
		const seriesId = shape.slotSeries[slot % seriesSlots];
		const inSlot = (r: number) => {
			if (side.facet) {
				const f = side.facet[r];
				if (Number.isNaN(f) || f < 0 || Math.trunc(f) !== facet) return false;
			}
			const s = side.series[r];
			if (Number.isNaN(s)) return false;
			return s === seriesId;
		};
		const firstRow = (): number => {
			if (grid) {
				const base = facet * grid.bins * grid.series;
				for (let s = 0; s < grid.series; s++) {
					const r = base + s;
					if (r < side.count && side.series[r] === seriesId) return r;
				}
				return NONE;
			}
			for (let r = 0; r < side.count; r++) if (inSlot(r)) return r;
			return NONE;
		};
		const nextRow = (r: number): number => {
			if (grid) {
				const bin = Math.floor(r / grid.series) % grid.bins;
				const next = r + grid.series;
				return bin + 1 >= grid.bins || next >= side.count ? NONE : next;
			}
			for (let n = r + 1; n < side.count; n++) if (inSlot(n)) return n;
			return NONE;
		};

		const start = slot * stride;
		const end = start + stride;
		let w = start;
		let prevU = -3.0e38;
		// True at the start: a gap before the slot's first point is not a vertex.
		let lastWasGap = true;
		const emit = (u: number, a: number, b: number, c: number) => {
			if (w >= end) return;
			vertices.set([u, a, b, c], w * VERTEX_FLOATS);
			w++;
		};

		let r1 = firstRow();
		if (r1 !== NONE) {
			let r0 = r1;
			let r2 = nextRow(r1);
			while (r2 !== NONE) {
				const r3 = nextRow(r2);
				const after = r3 === NONE ? r2 : r3;
				const p1 = readRow(r1);
				const p2 = readRow(r2);
				let whole = p1.valid && p2.valid;
				if (whole && neighbours) whole = readRow(r0).valid && readRow(after).valid;

				if (!p1.valid) {
					if (!lastWasGap) {
						emit(prevU, NaN, NaN, p1.c);
						lastWasGap = true;
					}
				} else if (!whole) {
					const u = Math.max(p1.u, prevU);
					emit(u, p1.a, p1.b, p1.c);
					emit(u, NaN, NaN, p1.c);
					prevU = u;
					lastWasGap = true;
				} else {
					const p0 = readRow(r0);
					const p3 = readRow(after);
					const a = [p0, p1, p2, p3].map((p) => pointPx(p.u, p.a));
					const b = area ? [p0, p1, p2, p3].map((p) => pointPx(p.u, p.b)) : null;
					let n = resolution;
					if (resolution > 3) {
						let chord = Math.hypot(a[2][0] - a[1][0], a[2][1] - a[1][1]);
						if (b) chord = Math.max(chord, Math.hypot(b[2][0] - b[1][0], b[2][1] - b[1][1]));
						n = Math.min(Math.max(Math.ceil(chord / 4), 1), resolution);
					}
					n = Math.min(n, shape.segCap);
					for (let j = 0; j < n; j++) {
						let u = p1.u;
						let va = p1.a;
						let vb = p1.b;
						if (j > 0) {
							const t = j / n;
							const q = evaluateCurveReference(curve, a[0], a[1], a[2], a[3], t);
							u = dimOf(q);
							va = valueOf(q);
							if (b) vb = valueOf(evaluateCurveReference(curve, b[0], b[1], b[2], b[3], t));
						}
						u = Math.max(u, prevU);
						emit(u, va, vb, p1.c);
						prevU = u;
					}
					lastWasGap = false;
				}
				r0 = r1;
				r1 = r2;
				r2 = r3;
			}
			const last = readRow(r1);
			if (last.valid) {
				emit(Math.max(last.u, prevU), last.a, last.b, last.c);
				lastWasGap = false;
			}
		}
		// No gap after the last point, as none before the first.
		if (lastWasGap && w > start) w--;
		for (; w < end; w++) vertices.set([NaN, NaN, NaN, 0], w * VERTEX_FLOATS);
	}
	return vertices;
}

// ===== MERGE =====

/** What merge's WGSL is built from. */
export interface MergeVariant {
	dimKind: FoldScaleKind;
	valueKind: FoldScaleKind;
	area: boolean;
	/**
	 * The slots of a facet are a STACK, in slot order: each band's bottom is
	 * the top of the one below. A band one side has no vertex of then has
	 * both its edges on that side's SEAM: the edge where it would sit with no
	 * thickness (see `seamShader`). Areas only. Off, such a slot keeps its
	 * place on screen.
	 */
	seam?: boolean;
}

export const MERGE_BINDINGS = {
	PARAMS: 0,
	OLD: 1,
	NEW: 2,
	FROM_DIM: 3,
	FROM_A: 4,
	TO_A: 5,
	COLOUR: 6,
	FROM_B: 7,
	TO_B: 8,
	TO_DIM: 9
} as const;

/**
 * Merge runs as TWO dispatches of one walk, each writing some of a sample's
 * columns: with both edges of an area, where a sample starts and ends along
 * the dim, and its colour, a single dispatch would bind nine storage buffers,
 * one past the default limit.
 *
 * - `dims`: where each sample starts and ends ALONG THE DIM, and its colour;
 * - `values`: where each edge starts and ends.
 */
export type MergePart = 'dims' | 'values';

/** Bytes of merge's params uniform. */
export const MERGE_PARAMS_BYTES = 48;

/**
 * The seam's two functions for one side, `old` or `new` (WGSL takes no
 * storage array as an argument, so each side has its own).
 *
 * THE SEAM of a band a side has no vertex of: on that side the stack is whole
 * without it, so the top of what is below it IS the bottom of what is above,
 * and that edge is where a band of no thickness sits, in that side's own
 * units and under every offset (a running sum, a share of the total, a
 * stack centred on zero). So:
 *  1. the TOP edge of the nearest slot below, in its facet, that the side has;
 *  2. else the BOTTOM edge of the nearest slot above that it has (the stack's
 *     base, which is not zero for a centred stack);
 *  3. else none, and the band keeps its place on screen.
 * Not the band's own bottom on the other side: that is where its neighbour
 * WILL be, and at the first frame the neighbour is not there yet.
 *
 * `seamAt` is that edge at a dim, with a cursor the walk keeps: the dims
 * asked for ascend. A vertex AT the dim is taken once and passed, so of two
 * at one dim (a step's vertical) the left meets the left. Past the
 * neighbour's ends it is the end, its dim too (`between`): a band entering
 * beside a neighbour whose stretch is folded onto its end is folded with it.
 * A gap of the neighbour's is a gap here, and is then treated as any gap.
 */
function seamShader(side: 'old' | 'new'): string {
	const S = side === 'old' ? 'Old' : 'New';
	const V = `${side}Vertices`;
	return /* wgsl */ `
/** The seam slot of \`slot\` on this side and which of its edges (1: top, 0: bottom), or NO_SEAM. */
fn seam${S}(slot: u32) -> vec2<u32> {
  let first = (slot / params.seriesSlots) * params.seriesSlots;
  var below = slot;
  loop {
    if (below == first) { break; }
    below--;
    if (!isNaN(${V}[below * params.stride].x)) { return vec2<u32>(below, 1u); }
  }
  for (var above = slot + 1u; above < first + params.seriesSlots; above++) {
    if (!isNaN(${V}[above * params.stride].x)) { return vec2<u32>(above, 0u); }
  }
  return vec2<u32>(NO_SEAM, 0u);
}

fn seam${S}At(seam: vec2<u32>, count: u32, cursor: ptr<function, u32>, u: f32) -> At {
  let start = seam.x * params.stride;
  var k = *cursor;
  loop {
    if (k >= count || !(${V}[start + k].x < u)) { break; }
    k++;
  }
  var at: At;
  if (k < count && ${V}[start + k].x == u) {
    at = vertexAt(${V}[start + k]);
    k++;
  } else {
    var before = ${V}[start];
    var after = ${V}[start];
    if (k > 0u) { before = ${V}[start + k - 1u]; }
    if (k < count) { after = ${V}[start + k]; } else { after = before; }
    at = between(before, after, k, count, u);
  }
  *cursor = k;
  // Both edges on the neighbour's one.
  let edge = select(at.b, at.a, seam.y == 1u);
  at.a = edge;
  at.b = edge;
  return at;
}
`;
}

/** Merge's columns: `2 · stride` samples a slot, in data units. */
export interface MergedSamples {
	/**
	 * Each sample's own place along the dim: the vertex it was made at. What
	 * the samples are ordered by. The kernel does not write it: it writes
	 * where each sample starts and ends, below.
	 */
	dim: Float32Array;
	/**
	 * Where each sample starts and ends along the dim. Its own place, but
	 * for a stretch past the other side's extent: that starts FOLDED onto the
	 * old side's end and opens out of it, or closes onto the new side's end.
	 * A shape's end then slides to where it is going; it does not stand as a
	 * level run that appears, or one that vanishes at the landing.
	 */
	fromDim: Float32Array;
	toDim: Float32Array;
	fromA: Float32Array;
	toA: Float32Array;
	/** An area's bottom edge; absent for a line. */
	fromB?: Float32Array;
	toB?: Float32Array;
	colour: Float32Array;
}

// What a side has at a sample's dim.
const VALID = 0;
/** A gap: inside the side's extent, between or at vertices the path breaks at. */
const GAP = 1;
/** Nothing: a slot the side has no vertex of. Past its ends it has its end's values. */
const OUTSIDE = 2;

export function mergeShader(v: MergeVariant, part: MergePart): string {
	const B = MERGE_BINDINGS;
	const delinDim = delinearizeExpr(v.dimKind, 'u', 'params.dimC');
	const delinValue = delinearizeExpr(v.valueKind, 'lin', 'params.valueC');
	const seam = v.area && (v.seam ?? false);
	return /* wgsl */ `
${NAN_WGSL}

struct Params {
  slots: u32,
  stride: u32,
  // The symlog constants of the dim's and the value's scale.
  dimC: f32,
  valueC: f32,
  // The value scale's domain as each side is drawn under it: where it
  // starts and one over its length, linearized (a ScaleParam's p1 and p3).
  oldValue: vec2<f32>,
  newValue: vec2<f32>,
  // The series slots of a facet: a seam is looked for among them only.
  seriesSlots: u32,
  _pad0: u32,
  _pad1: u32,
  _pad2: u32,
};

@group(0) @binding(${B.PARAMS}) var<uniform> params: Params;
@group(0) @binding(${B.OLD}) var<storage, read> oldVertices: array<vec4<f32>>;
@group(0) @binding(${B.NEW}) var<storage, read> newVertices: array<vec4<f32>>;
${
	part === 'dims'
		? `@group(0) @binding(${B.FROM_DIM}) var<storage, read_write> fromDim: array<u32>;
@group(0) @binding(${B.TO_DIM}) var<storage, read_write> toDim: array<u32>;
@group(0) @binding(${B.COLOUR}) var<storage, read_write> sampleColour: array<u32>;`
		: `@group(0) @binding(${B.FROM_A}) var<storage, read_write> fromA: array<u32>;
@group(0) @binding(${B.TO_A}) var<storage, read_write> toA: array<u32>;
${
	v.area
		? `@group(0) @binding(${B.FROM_B}) var<storage, read_write> fromB: array<u32>;
@group(0) @binding(${B.TO_B}) var<storage, read_write> toB: array<u32>;`
		: ''
}`
}

const VALID: u32 = 0u;
const GAP: u32 = 1u;
const OUTSIDE: u32 = 2u;
const NO_SEAM: u32 = 0xffffffffu;

/** What a side has at a dim: its values there, where along the dim they are from, and whether it has any. */
struct At {
  a: f32,
  b: f32,
  // The dim the values are the side's AT: the dim asked for, but past the
  // side's extent, where they are its end's.
  x: f32,
  status: u32,
};

fn vertexAt(p: vec4<f32>) -> At {
  var at: At;
  at.x = p.x;
  at.a = p.y;
  at.b = p.z;
  at.status = select(VALID, GAP, isNaN(p.y));
  return at;
}

fn nothing(status: u32) -> At {
  var at: At;
  // Not read: an end that is not VALID is written as NaN bits.
  at.a = 0.0;
  at.b = 0.0;
  at.x = 0.0;
  at.status = status;
  return at;
}

/**
 * A side at \`u\`, between the vertex before \`q\` and vertex \`q\`: \`q\` is the
 * side's first vertex past \`u\`, or its count when none is.
 */
fn between(before: vec4<f32>, after: vec4<f32>, q: u32, count: u32, u: f32) -> At {
  // A slot this side has no vertex of: nothing.
  if (count == 0u) { return nothing(OUTSIDE); }
  // Past either end: the END, its values AND its dim. A stretch the other
  // side has beyond this one's extent is folded onto this side's end: it
  // opens out of it, or closes onto it, along the dim as well as in value.
  // So the shape is one piece at every frame, and its end slides to where
  // it is going. (Its own value there stood apart from a neighbour that
  // travels; the end's value at its own dim was a level run that appeared
  // at once, or stood until the landing and vanished.)
  if (q == 0u) { return vertexAt(after); }
  if (q >= count) { return vertexAt(before); }
  if (before.x == u) { return vertexAt(before); }
  if (isNaN(before.y) || isNaN(after.y)) { return nothing(GAP); }
  let t = (u - before.x) / (after.x - before.x);
  var at: At;
  at.x = u;
  at.a = mix(before.y, after.y, t);
  at.b = mix(before.z, after.z, t);
  at.status = VALID;
  return at;
}

/**
 * A value of the NEW side as the old side's domain would have to hold it to
 * be drawn where the new one draws it, and the other way round. An end that
 * only one side has "stays where it is", and where it is, is a place on
 * screen: the start is read under the old domain and the end under the new,
 * so the same number in both would be two places whenever the value axis
 * changed between the sides (a rebin's counts, a refit).
 */
fn underOld(lin: f32) -> f32 {
  if (params.oldValue.y == 0.0 || params.newValue.y == 0.0) { return lin; }
  return params.oldValue.x + ((lin - params.newValue.x) * params.newValue.y) / params.oldValue.y;
}
fn underNew(lin: f32) -> f32 {
  if (params.oldValue.y == 0.0 || params.newValue.y == 0.0) { return lin; }
  return params.newValue.x + ((lin - params.oldValue.x) * params.oldValue.y) / params.newValue.y;
}

fn dimOut(u: f32) -> f32 {
  return ${delinDim};
}
/** A value in data units, as the bits written; NaN's own bits for an end that has none. */
fn valueBits(lin: f32, valid: bool) -> u32 {
  if (!valid) { return NAN_BITS; }
  return bitcast<u32>(${delinValue});
}

/** How many vertices a slot has: up to its first NaN dim. */
fn countOld(start: u32) -> u32 {
  for (var n = 0u; n < params.stride; n++) {
    if (isNaN(oldVertices[start + n].x)) { return n; }
  }
  return params.stride;
}
fn countNew(start: u32) -> u32 {
  for (var n = 0u; n < params.stride; n++) {
    if (isNaN(newVertices[start + n].x)) { return n; }
  }
  return params.stride;
}

${seam ? seamShader('old') + seamShader('new') : ''}
@compute @workgroup_size(1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let slot = gid.x;
  if (slot >= params.slots) {
    return;
  }
  let at = slot * params.stride;
  let oldCount = countOld(at);
  let newCount = countNew(at);
  var w = slot * params.stride * 2u;
  let end = w + params.stride * 2u;
  var i = 0u;
  var j = 0u;
  ${
		seam
			? `// A band one side has no vertex of: that side's seam, if it has one.
  var oldSeam = vec2<u32>(NO_SEAM, 0u);
  var newSeam = vec2<u32>(NO_SEAM, 0u);
  var oldSeamCount = 0u;
  var newSeamCount = 0u;
  var oldSeamCursor = 0u;
  var newSeamCursor = 0u;
  if (oldCount == 0u) {
    oldSeam = seamOld(slot);
    if (oldSeam.x != NO_SEAM) { oldSeamCount = countOld(oldSeam.x * params.stride); }
  }
  if (newCount == 0u) {
    newSeam = seamNew(slot);
    if (newSeam.x != NO_SEAM) { newSeamCount = countNew(newSeam.x * params.stride); }
  }`
			: ''
	}

  loop {
    if (i >= oldCount && j >= newCount) { break; }
    var u: f32;
    // A sample's two ends (the word 'from' is reserved): where it starts, where it lands.
    var head: At;
    var tail: At;
    var colour: f32;
    var takeOld = j >= newCount;
    var takeNew = i >= oldCount;
    if (!takeOld && !takeNew) {
      let uo = oldVertices[at + i].x;
      let un = newVertices[at + j].x;
      takeOld = uo <= un;
      takeNew = un <= uo;
    }
    if (takeOld && takeNew) {
      // The same dim on both: paired, in order, so of two vertices at one dim
      // (a step's vertical) the left meets the left.
      let o = oldVertices[at + i];
      let n = newVertices[at + j];
      u = n.x;
      head = vertexAt(o);
      tail = vertexAt(n);
      colour = n.w;
      i++;
      j++;
    } else if (takeOld) {
      let o = oldVertices[at + i];
      u = o.x;
      head = vertexAt(o);
      var before = o;
      var after = o;
      if (j > 0u) { before = newVertices[at + j - 1u]; }
      if (j < newCount) { after = newVertices[at + j]; }
      tail = between(before, after, j, newCount, u);
      // The new side's colour where it has a sample, the old side's where it
      // has gone.
      colour = o.w;
      if (tail.status != OUTSIDE) { colour = before.w; }
      i++;
    } else {
      let n = newVertices[at + j];
      u = n.x;
      tail = vertexAt(n);
      var before = n;
      var after = n;
      if (i > 0u) { before = oldVertices[at + i - 1u]; }
      if (i < oldCount) { after = oldVertices[at + i]; }
      head = between(before, after, i, oldCount, u);
      colour = n.w;
      j++;
    }

    ${
			seam
				? `// A band of a stack that this side has not: on its seam, both edges.
    if (head.status == OUTSIDE && oldSeam.x != NO_SEAM) {
      head = seamOldAt(oldSeam, oldSeamCount, &oldSeamCursor, u);
    }
    if (tail.status == OUTSIDE && newSeam.x != NO_SEAM) {
      tail = seamNewAt(newSeam, newSeamCount, &newSeamCursor, u);
    }
`
				: ''
		}
    // Where one side has NO value for a sample (a slot it lacks, a gap of
    // its own), the sample starts (or ends) where it is ON SCREEN: a series
    // entering starts in place, a gap closing appears where it will be, a
    // series leaving stays until the landing. A gap OPENING keeps its NaN
    // end, so it opens at once. Past a side's extent is not this: there the
    // side has its end's values (between).
    var headValid = head.status == VALID;
    var tailValid = tail.status == VALID;
    if (tailValid && !headValid) {
      head.a = underOld(tail.a);
      head.b = underOld(tail.b);
      headValid = true;
    } else if (tail.status == OUTSIDE) {
      tail.a = underNew(head.a);
      tail.b = underNew(head.b);
      tailValid = headValid;
    }

    // Where the sample is along the dim at each end: its own place, but
    // where a side's values are its end's (between), that end's dim.
    var headX = u;
    var tailX = u;
    if (head.status == VALID) { headX = head.x; }
    if (tail.status == VALID) { tailX = tail.x; }

    if (w < end) {
      ${
				part === 'dims'
					? `fromDim[w] = bitcast<u32>(dimOut(headX));
      toDim[w] = bitcast<u32>(dimOut(tailX));
      sampleColour[w] = bitcast<u32>(colour);`
					: `fromA[w] = valueBits(head.a, headValid);
      toA[w] = valueBits(tail.a, tailValid);
      ${v.area ? 'fromB[w] = valueBits(head.b, headValid);\n      toB[w] = valueBits(tail.b, tailValid);' : ''}`
			}
      w++;
    }
  }

  for (; w < end; w++) {
    ${
			part === 'dims'
				? `fromDim[w] = NAN_BITS;
    toDim[w] = NAN_BITS;
    sampleColour[w] = 0u;`
				: `fromA[w] = NAN_BITS;
    toA[w] = NAN_BITS;
    ${v.area ? 'fromB[w] = NAN_BITS;\n    toB[w] = NAN_BITS;' : ''}`
		}
  }
}
`;
}

/**
 * What merge needs of the scales: the symlog constants, and the value
 * scale's domain as each side is drawn under it (`[p1, p3]` of its packed
 * params: where the linearized domain starts, one over its length). Left
 * out, the two sides are taken to be under one domain.
 */
export interface MergeScales {
	dimC: number;
	valueC: number;
	oldValue?: readonly [number, number];
	newValue?: readonly [number, number];
}

/** Merge in JS, as the kernel does it: two sides' vertices into samples, in data units. */
export function mergeReference(
	variant: MergeVariant,
	oldVertices: Float32Array,
	newVertices: Float32Array,
	shape: Pick<TransitionShape, 'stride'> & {
		slots: number;
		/** The series slots of a facet, for a seam; left out, one facet. */
		seriesSlots?: number;
	},
	scales: MergeScales
): MergedSamples {
	const { stride, slots } = shape;
	const seriesSlots = shape.seriesSlots ?? slots;
	const seam = variant.area && (variant.seam ?? false);
	const total = slots * stride * 2;
	const out: MergedSamples = {
		dim: new Float32Array(total),
		fromDim: new Float32Array(total),
		toDim: new Float32Array(total),
		fromA: new Float32Array(total),
		toA: new Float32Array(total),
		colour: new Float32Array(total)
	};
	if (variant.area) {
		out.fromB = new Float32Array(total);
		out.toB = new Float32Array(total);
	}
	type Vertex = { x: number; y: number; z: number; w: number };
	type At = { a: number; b: number; x: number; status: number };
	const read = (side: Float32Array, k: number): Vertex => ({
		x: side[k * VERTEX_FLOATS],
		y: side[k * VERTEX_FLOATS + 1],
		z: side[k * VERTEX_FLOATS + 2],
		w: side[k * VERTEX_FLOATS + 3]
	});
	const vertexAt = (p: Vertex): At => ({
		a: p.y,
		b: p.z,
		x: p.x,
		status: Number.isNaN(p.y) ? GAP : VALID
	});
	const nothing = (status: number): At => ({ a: NaN, b: NaN, x: 0, status });
	const between = (before: Vertex, after: Vertex, q: number, count: number, u: number): At => {
		if (count === 0) return nothing(OUTSIDE);
		// Past either end: the end's values (see the kernel).
		if (q === 0) return vertexAt(after);
		if (q >= count) return vertexAt(before);
		if (before.x === u) return vertexAt(before);
		if (Number.isNaN(before.y) || Number.isNaN(after.y)) return nothing(GAP);
		const t = (u - before.x) / (after.x - before.x);
		return {
			a: before.y + (after.y - before.y) * t,
			b: before.z + (after.z - before.z) * t,
			x: u,
			status: VALID
		};
	};
	const count = (side: Float32Array, start: number): number => {
		for (let n = 0; n < stride; n++) if (Number.isNaN(side[(start + n) * VERTEX_FLOATS])) return n;
		return stride;
	};
	// The seam of `slot` on `side`: its slot and whether its top edge (see `seamShader`).
	const has = (side: Float32Array, slot: number) =>
		!Number.isNaN(side[slot * stride * VERTEX_FLOATS]);
	const seamOf = (side: Float32Array, slot: number): { slot: number; top: boolean } | null => {
		const first = Math.floor(slot / seriesSlots) * seriesSlots;
		for (let below = slot - 1; below >= first; below--) {
			if (has(side, below)) return { slot: below, top: true };
		}
		for (let above = slot + 1; above < first + seriesSlots; above++) {
			if (has(side, above)) return { slot: above, top: false };
		}
		return null;
	};
	/** A side's seam at ascending dims: `at(u)` keeps the cursor. */
	const seamWalk = (side: Float32Array, slot: number) => {
		const found = seamOf(side, slot);
		if (!found) return null;
		const start = found.slot * stride;
		const n = count(side, start);
		let k = 0;
		return (u: number): At => {
			while (k < n && side[(start + k) * VERTEX_FLOATS] < u) k++;
			let at: At;
			if (k < n && side[(start + k) * VERTEX_FLOATS] === u) {
				at = vertexAt(read(side, start + k));
				k++;
			} else {
				const before = read(side, start + (k > 0 ? k - 1 : 0));
				const after = k < n ? read(side, start + k) : before;
				at = between(before, after, k, n, u);
			}
			const edge = found.top ? at.a : at.b;
			return { ...at, a: edge, b: edge };
		};
	};
	const valueOut = (lin: number) =>
		Number.isNaN(lin) ? NaN : delinearize(variant.valueKind, lin, scales.valueC);
	// The same place on screen under the other side's domain: see the kernel.
	const oldValue = scales.oldValue ?? [0, 0];
	const newValue = scales.newValue ?? [0, 0];
	const oneDomain = oldValue[1] === 0 || newValue[1] === 0;
	const underOld = (lin: number) =>
		oneDomain ? lin : oldValue[0] + ((lin - newValue[0]) * newValue[1]) / oldValue[1];
	const underNew = (lin: number) =>
		oneDomain ? lin : newValue[0] + ((lin - oldValue[0]) * oldValue[1]) / newValue[1];

	for (let slot = 0; slot < slots; slot++) {
		const at = slot * stride;
		const oldCount = count(oldVertices, at);
		const newCount = count(newVertices, at);
		let w = slot * stride * 2;
		const end = w + stride * 2;
		let i = 0;
		let j = 0;
		const oldSeam = seam && oldCount === 0 ? seamWalk(oldVertices, slot) : null;
		const newSeam = seam && newCount === 0 ? seamWalk(newVertices, slot) : null;
		while (i < oldCount || j < newCount) {
			let u: number;
			let from: At;
			let to: At;
			let colour: number;
			let takeOld = j >= newCount;
			let takeNew = i >= oldCount;
			if (!takeOld && !takeNew) {
				const uo = oldVertices[(at + i) * VERTEX_FLOATS];
				const un = newVertices[(at + j) * VERTEX_FLOATS];
				takeOld = uo <= un;
				takeNew = un <= uo;
			}
			if (takeOld && takeNew) {
				const o = read(oldVertices, at + i);
				const n = read(newVertices, at + j);
				u = n.x;
				from = vertexAt(o);
				to = vertexAt(n);
				colour = n.w;
				i++;
				j++;
			} else if (takeOld) {
				const o = read(oldVertices, at + i);
				u = o.x;
				from = vertexAt(o);
				const before = j > 0 ? read(newVertices, at + j - 1) : o;
				const after = j < newCount ? read(newVertices, at + j) : o;
				to = between(before, after, j, newCount, u);
				colour = to.status !== OUTSIDE ? before.w : o.w;
				i++;
			} else {
				const n = read(newVertices, at + j);
				u = n.x;
				to = vertexAt(n);
				const before = i > 0 ? read(oldVertices, at + i - 1) : n;
				const after = i < oldCount ? read(oldVertices, at + i) : n;
				from = between(before, after, i, oldCount, u);
				colour = n.w;
				j++;
			}
			if (from.status === OUTSIDE && oldSeam) from = oldSeam(u);
			if (to.status === OUTSIDE && newSeam) to = newSeam(u);
			if (to.status === VALID && from.status !== VALID) {
				from = { ...from, a: underOld(to.a), b: underOld(to.b) };
			} else if (to.status === OUTSIDE) {
				to = { ...to, a: underNew(from.a), b: underNew(from.b) };
			}
			// Along the dim: its own place, or the end's where a side's values are.
			const headX = from.status === VALID ? from.x : u;
			const tailX = to.status === VALID ? to.x : u;
			if (w < end) {
				out.dim[w] = delinearize(variant.dimKind, u, scales.dimC);
				out.fromDim[w] = delinearize(variant.dimKind, headX, scales.dimC);
				out.toDim[w] = delinearize(variant.dimKind, tailX, scales.dimC);
				out.fromA[w] = valueOut(from.a);
				out.toA[w] = valueOut(to.a);
				if (out.fromB && out.toB) {
					out.fromB[w] = valueOut(from.b);
					out.toB[w] = valueOut(to.b);
				}
				out.colour[w] = colour;
				w++;
			}
		}
		for (; w < end; w++) {
			out.dim[w] = out.fromDim[w] = out.toDim[w] = out.fromA[w] = out.toA[w] = NaN;
			if (out.fromB && out.toB) out.fromB[w] = out.toB[w] = NaN;
			out.colour[w] = 0;
		}
	}
	return out;
}

// ===== PACK =====

/**
 * The samples on screen, as an old side: a commit that arrives while a
 * transition runs starts the next one from where this one is.
 *
 * The samples are merge's columns with the resolve's on top: a dim, the
 * resolved edges, a colour, in data units, `inStride` a slot. Merge reads
 * packed, linearized vertices, `outStride` a slot. Pack is that conversion,
 * and three more things a copy would not do:
 *
 * - **It keeps merge's invariants.** No gap before a slot's first vertex or
 *   after its last, never two in a row. A gap that opened during the
 *   transition is a NaN the resolve wrote, at any sample.
 * - **It routes slots.** The next transition's series slots are not this
 *   one's when a series came or went: `slotMap` gives the old slot of each
 *   new slot, or NO_SLOT for a series this side never had.
 * - **It decimates when the samples do not fit.** A merge's samples are every
 *   vertex of either side, so each restart before a landing adds a side. With
 *   more samples than `outStride` holds, every k-th is kept, and always a
 *   slot's first and last and the samples beside a gap. The old side is a
 *   shape already in motion for a few frames more: the least visible place
 *   to lose detail, and the only way a gesture of many restarts stays inside
 *   the budget. When they fit, k is 1 and nothing is lost.
 *
 * One invocation per slot, as extract: what is kept depends on the samples
 * before.
 */
export interface PackVariant {
	dimKind: FoldScaleKind;
	valueKind: FoldScaleKind;
	area: boolean;
}

export const PACK_BINDINGS = {
	PARAMS: 0,
	OUT: 1,
	SLOT_MAP: 2,
	DIM: 3,
	A: 4,
	COLOUR: 5,
	B: 6
} as const;

/** Bytes of pack's params uniform. */
export const PACK_PARAMS_BYTES = 32;

/** In a slot map: this side has no slot for the series. */
export const NO_SLOT = 0xffffffff;

/** Every how many samples are kept, of `count` into `outStride`: 1 when they fit. */
function packStep(count: number, outStride: number): number {
	if (count <= outStride) return 1;
	// Half the room for the regular samples: the rest is for the ones always
	// kept (a slot's ends, the neighbours of its gaps).
	return Math.ceil((count * 2) / outStride);
}

export function packShader(v: PackVariant): string {
	const B = PACK_BINDINGS;
	return /* wgsl */ `
${NAN_WGSL}

struct Params {
  // The NEW transition's slots; the strides of the samples read and the vertices written.
  slots: u32,
  inStride: u32,
  outStride: u32,
  _pad: u32,
  // The symlog constants of the dim's and the value's scale.
  dimC: f32,
  valueC: f32,
  _pad1: f32,
  _pad2: f32,
};

@group(0) @binding(${B.PARAMS}) var<uniform> params: Params;
// As bits: see extract.
@group(0) @binding(${B.OUT}) var<storage, read_write> vertices: array<vec4<u32>>;
@group(0) @binding(${B.SLOT_MAP}) var<storage, read> slotMap: array<u32>;
@group(0) @binding(${B.DIM}) var<storage, read> sampleDim: array<f32>;
@group(0) @binding(${B.A}) var<storage, read> sampleA: array<f32>;
@group(0) @binding(${B.COLOUR}) var<storage, read> sampleColour: array<f32>;
${v.area ? `@group(0) @binding(${B.B}) var<storage, read> sampleB: array<f32>;` : ''}

const NO_SLOT: u32 = 0xffffffffu;
const END_BITS: vec4<u32> = vec4<u32>(NAN_BITS, NAN_BITS, NAN_BITS, 0u);

/** Whether sample \`j\` has no value: a gap. */
fn isGap(j: u32) -> bool {
  return isNaN(sampleA[j])${v.area ? ' || isNaN(sampleB[j])' : ''};
}

fn dimLin(d: f32) -> f32 {
  return ${linearizeExpr(v.dimKind, 'd', 'params.dimC')};
}
fn valueLin(x: f32) -> f32 {
  return ${linearizeExpr(v.valueKind, 'x', 'params.valueC')};
}

@compute @workgroup_size(1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let slot = gid.x;
  if (slot >= params.slots) {
    return;
  }
  let start = slot * params.outStride;
  let end = start + params.outStride;
  var w = start;
  // The old slot these vertices come from ('from' is a reserved word).
  let source = slotMap[slot];
  if (source != NO_SLOT) {
    let base = source * params.inStride;
    // The slot's samples: up to its first NaN dim.
    var count = 0u;
    for (; count < params.inStride; count++) {
      if (isNaN(sampleDim[base + count])) { break; }
    }
    var step = 1u;
    if (count > params.outStride) {
      step = (count * 2u + params.outStride - 1u) / params.outStride;
    }
    // True at the start: a gap before the slot's first vertex is not one.
    var lastWasGap = true;
    for (var i = 0u; i < count; i++) {
      let j = base + i;
      let c = sampleColour[j];
      if (isGap(j)) {
        if (!lastWasGap && w < end) {
          vertices[w] = vec4<u32>(bitcast<u32>(dimLin(sampleDim[j])), NAN_BITS, NAN_BITS, bitcast<u32>(c));
          w++;
          lastWasGap = true;
        }
        continue;
      }
      var keep = i == 0u || i + 1u == count || i % step == 0u;
      if (!keep && isGap(j - 1u)) { keep = true; }
      if (!keep && isGap(j + 1u)) { keep = true; }
      if (keep && w < end) {
        ${v.area ? 'let b = valueLin(sampleB[j]);' : 'let b = 0.0;'}
        vertices[w] = bitcast<vec4<u32>>(vec4<f32>(dimLin(sampleDim[j]), valueLin(sampleA[j]), b, c));
        w++;
        lastWasGap = false;
      }
    }
    // No gap after the last vertex.
    if (lastWasGap && w > start) { w--; }
  }
  for (; w < end; w++) {
    vertices[w] = END_BITS;
  }
}
`;
}

/** The samples pack reads: merge's columns, with the resolved edges for `a` and `b`. */
export interface PackSamples {
	dim: ArrayLike<number>;
	a: ArrayLike<number>;
	b?: ArrayLike<number>;
	colour: ArrayLike<number>;
}

/** Pack in JS, as the kernel does it: samples into vertices, `VERTEX_FLOATS` floats each. */
export function packReference(
	variant: PackVariant,
	samples: PackSamples,
	shape: {
		/** The old slot of each new slot, or NO_SLOT. */
		slotMap: ArrayLike<number>;
		inStride: number;
		outStride: number;
	},
	scales: { dimC: number; valueC: number }
): Float32Array {
	const { slotMap, inStride, outStride } = shape;
	const slots = slotMap.length;
	const vertices = new Float32Array(slots * outStride * VERTEX_FLOATS);
	const isGap = (j: number) =>
		Number.isNaN(samples.a[j]) || (variant.area && Number.isNaN(samples.b![j]));
	for (let slot = 0; slot < slots; slot++) {
		const start = slot * outStride;
		const end = start + outStride;
		let w = start;
		const emit = (u: number, a: number, b: number, c: number) => {
			vertices.set([u, a, b, c], w * VERTEX_FLOATS);
			w++;
		};
		const from = slotMap[slot];
		if (from !== NO_SLOT) {
			const base = from * inStride;
			let count = 0;
			for (; count < inStride; count++) if (Number.isNaN(samples.dim[base + count])) break;
			const step = packStep(count, outStride);
			let lastWasGap = true;
			for (let i = 0; i < count; i++) {
				const j = base + i;
				const c = samples.colour[j];
				const u = linearize(variant.dimKind, samples.dim[j], scales.dimC);
				if (isGap(j)) {
					if (!lastWasGap && w < end) {
						emit(u, NaN, NaN, c);
						lastWasGap = true;
					}
					continue;
				}
				let keep = i === 0 || i + 1 === count || i % step === 0;
				if (!keep && isGap(j - 1)) keep = true;
				if (!keep && isGap(j + 1)) keep = true;
				if (keep && w < end) {
					emit(
						u,
						linearize(variant.valueKind, samples.a[j], scales.valueC),
						variant.area ? linearize(variant.valueKind, samples.b![j], scales.valueC) : 0,
						c
					);
					lastWasGap = false;
				}
			}
			if (lastWasGap && w > start) w--;
		}
		for (; w < end; w++) vertices.set([NaN, NaN, NaN, 0], w * VERTEX_FLOATS);
	}
	return vertices;
}
