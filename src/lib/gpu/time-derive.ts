/**
 * A time column for the GPU: exact as two integers a row, drawn as one f32.
 *
 * One f32 of seconds from a scale's origin is too coarse far from it (32 s
 * ten years out). So a time value is held exactly, as whole seconds and
 * nanoseconds from the origin (two i32 a row, in one buffer: the seconds of
 * every row, then the nanoseconds), and what the shaders read is DERIVED from
 * it: seconds from a point `g` near the view, an f32, which is exact enough
 * there (a 2^-24th of how far the view is from `g`). Every reader of a time
 * value is as it was: it reads an f32, and the scale hands the GPU its
 * domain less `g`.
 *
 * The derivation is integer arithmetic until its last step, which is why it
 * is exact: a float sum `(hi - a) + (lo - b)` is rearranged by a compiler
 * (measured on an Apple GPU: every value came out the one-f32 result), an
 * integer difference is not a float operation and cannot be. The seconds'
 * difference is taken unsigned (a span past 2^31 s does not wrap); where a
 * row is within a second of `g` across a second's boundary the borrow keeps
 * the nanoseconds' difference small, so its conversion is exact too.
 *
 * `g` moves in steps (originDue, originFor): one dispatch a column, no
 * query. Whole seconds, on a grid of a power of two of them, so a grid of
 * cells whose step is a power of two (a culled scatter's) does not move
 * with it.
 */

import { NAN_BITS_HEX } from './NanShaderLib';

/** A row's nanoseconds when its time is NULL: derived as NaN, which every reader takes for missing. */
export const TIME_NULL_NS = -1;

/** Bytes of the kernel's params (TIME_DERIVE_WGSL's Params). */
export const TIME_DERIVE_PARAMS_BYTES = 16;

/** Rows a workgroup derives. */
export const TIME_DERIVE_WORKGROUP = 256;

/**
 * The kernel: `out[i]` = row i's seconds from `g`, an f32's bits (NaN's for
 * a NULL). `source` is `[seconds × n][nanoseconds × n]`; `out` is written as
 * bits, since a NaN cannot be written as a float constant.
 */
export const TIME_DERIVE_WGSL = /* wgsl */ `
struct Params { gSeconds: i32, gNanos: i32, n: u32, pad: u32 };
@group(0) @binding(0) var<storage, read> source: array<u32>;
@group(0) @binding(1) var<storage, read_write> derived: array<u32>;
@group(0) @binding(2) var<uniform> params: Params;

@compute @workgroup_size(${TIME_DERIVE_WORKGROUP})
fn derive(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = id.x;
  if (i >= params.n) { return; }
  let seconds = bitcast<i32>(source[i]);
  let nanos = bitcast<i32>(source[i + params.n]);
  if (nanos < 0) {
    derived[i] = ${NAN_BITS_HEX};
    return;
  }
  let whole = seconds - params.gSeconds;
  var ds = select(
    -f32(bitcast<u32>(params.gSeconds) - bitcast<u32>(seconds)),
    f32(bitcast<u32>(seconds) - bitcast<u32>(params.gSeconds)),
    seconds >= params.gSeconds
  );
  var dn = nanos - params.gNanos;
  if (whole == 1 && dn < 0) { ds = 0.0; dn = dn + 1000000000; }
  if (whole == -1 && dn > 0) { ds = 0.0; dn = dn - 1000000000; }
  derived[i] = bitcast<u32>(ds + f32(dn) * 1e-9);
}
`;

const f = Math.fround;

/**
 * The kernel's arithmetic in JS, each step an f32: what a row derives to.
 * For tests and for a check against a device.
 */
export function deriveReference(
	seconds: number,
	nanos: number,
	gSeconds: number,
	gNanos: number
): number {
	if (nanos < 0) return NaN;
	const whole = seconds - gSeconds;
	let ds = f(whole);
	let dn = nanos - gNanos;
	if (whole === 1 && dn < 0) {
		ds = 0;
		dn += 1e9;
	} else if (whole === -1 && dn > 0) {
		ds = 0;
		dn -= 1e9;
	}
	return f(ds + f(f(dn) * f(1e-9)));
}

/**
 * View-widths from `g` past which a new one is wanted once nothing is in
 * flight on the scale, and past which it is taken at once. An f32 a
 * view-width from `g` resolves a 2^-24th of the view: 64 widths out, 0.013
 * px of a 3400 px plot; 1000 out, 0.2 px.
 */
export const ORIGIN_SOFT_WIDTHS = 64;
export const ORIGIN_HARD_WIDTHS = 1000;

/**
 * Whether the view `[start, start + span]` (seconds from the scale's
 * origin) wants a new `g`: 'no', 'soft' (at the next rest: no gesture, morph
 * or transition running, so nothing in flight holds values at the old one)
 * or 'hard' (now: a zoom that never rests has outrun the soft margin).
 */
export function originDue(start: number, span: number, g: number): 'no' | 'soft' | 'hard' {
	if (!(span > 0) || !Number.isFinite(start) || !Number.isFinite(g)) return 'no';
	const away = Math.max(Math.abs(start - g), Math.abs(start + span - g)) / span;
	return away > ORIGIN_HARD_WIDTHS ? 'hard' : away > ORIGIN_SOFT_WIDTHS ? 'soft' : 'no';
}

/**
 * The `g` for a view: the multiple of 2^k whole seconds nearest its middle,
 * 2^k the largest power of two not past the span (and no less than a
 * second), so `g` is within half a view of the middle. A view under a second
 * has `g` up to half a second away: exact to 30 ns there, which shows below
 * about a millisecond (a `g` with nanoseconds is for later; the kernel takes
 * one).
 */
export function originFor(start: number, span: number): number {
	if (!(span > 0) || !Number.isFinite(start)) return 0;
	const step = Math.max(1, 2 ** Math.floor(Math.log2(span)));
	const g = Math.round((start + span / 2) / step) * step;
	return g === 0 ? 0 : g;
}
