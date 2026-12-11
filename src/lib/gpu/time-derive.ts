/**
 * A time column for the GPU: exact as one 64-bit integer a row, drawn as one f32.
 *
 * One f32 of seconds from a scale's origin is too coarse far from it (32 s
 * ten years out). So a time value is held exactly, as the instant's
 * microseconds since the epoch (an i64 a row, as the database and Arrow hold
 * a timestamp: its low 32 bits, then its high), and what the shaders read is
 * DERIVED from it: seconds from a point `g` near the view, an f32, which is
 * exact enough there (a 2^-24th of how far the view is from `g`). Every
 * reader of a time value is as it was: it reads an f32, and the scale hands
 * the GPU its domain less `g`.
 *
 * The derivation is integer arithmetic until its last step, which is why it
 * is exact: a float sum `(hi - a) + (lo - b)` is rearranged by a compiler
 * (measured on an Apple GPU: every value came out the one-f32 result), an
 * integer difference is not a float operation and cannot be. WGSL has no
 * 64-bit integer, so the difference is taken in two 32-bit words with a
 * borrow, and its magnitude converted: within 2^32 µs of `g` (71 minutes)
 * that is one conversion of one word; further out, two words' floats are
 * added (the high word times 2^32 is exact, so fusing that multiply with
 * the add changes nothing). Then one multiply, to seconds.
 *
 * The database does no arithmetic for it (`epoch_us(ts)`, as it is): a split
 * into seconds and a fraction there cost a 64-bit division a row, three
 * times the row query (measured: 2M rows, 26 ms to 90; this form 40).
 *
 * `g` moves in steps (originDue, originFor): one dispatch a column, no
 * query. Whole seconds, on a grid of a power of two of them, so a grid of
 * cells whose step is a power of two (a culled scatter's) does not move
 * with it.
 */

import { NAN_BITS_HEX } from './NanShaderLib';

/** A row's microseconds when its time is NULL (the least i64): derived as NaN, which every reader takes for missing. */
export const TIME_NULL_MICROS = -(2n ** 63n);

/** Bytes of the kernel's params (TIME_DERIVE_WGSL's Params). */
export const TIME_DERIVE_PARAMS_BYTES = 16;

/** Rows a workgroup derives. */
export const TIME_DERIVE_WORKGROUP = 256;

/**
 * The kernel: `out[i]` = row i's seconds from `g`, an f32's bits (NaN's for
 * a NULL). `source` is an i64 of microseconds a row, low word first; `g` is
 * given the same way (the instant, in microseconds since the epoch). `out`
 * is written as bits, since a NaN cannot be written as a float constant.
 */
export const TIME_DERIVE_WGSL = /* wgsl */ `
struct Params { gLo: u32, gHi: u32, n: u32, pad: u32 };
@group(0) @binding(0) var<storage, read> source: array<u32>;
@group(0) @binding(1) var<storage, read_write> derived: array<u32>;
@group(0) @binding(2) var<uniform> params: Params;

@compute @workgroup_size(${TIME_DERIVE_WORKGROUP})
fn derive(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = id.x;
  if (i >= params.n) { return; }
  let lo = source[2u * i];
  let hi = source[2u * i + 1u];
  if (hi == 0x80000000u && lo == 0u) {
    derived[i] = ${NAN_BITS_HEX};
    return;
  }
  // row - g, in two words: the low words' difference, and a borrow.
  var dLo = lo - params.gLo;
  var dHi = hi - params.gHi - select(0u, 1u, lo < params.gLo);
  let negative = (dHi & 0x80000000u) != 0u;
  if (negative) {
    // Its magnitude: two's complement, the carry into the high word.
    dLo = ~dLo + 1u;
    dHi = ~dHi + select(0u, 1u, dLo == 0u);
  }
  var micros = f32(dLo);
  if (dHi != 0u) { micros = f32(dHi) * 4294967296.0 + micros; }
  // One multiply by the f32 nearest a millionth (2.5e-9 off, relatively):
  // a division is what a device replaces with a multiply of its own
  // choosing (measured: 3 % of rows a last bit off the same division in JS).
  let seconds = micros * 1e-6;
  derived[i] = bitcast<u32>(select(seconds, -seconds, negative));
}
`;

const f = Math.fround;
const WORD = 2n ** 32n;

/**
 * The kernel's arithmetic in JS, each step an f32: what a row derives to.
 * For tests and for a check against a device.
 */
export function deriveReference(micros: bigint, gMicros: bigint): number {
	if (micros === TIME_NULL_MICROS) return NaN;
	const d = micros - gMicros;
	const magnitude = d < 0n ? -d : d;
	const hi = Number(magnitude / WORD);
	const lo = Number(magnitude % WORD);
	let value = f(lo);
	if (hi !== 0) value = f(f(f(hi) * 4294967296) + value);
	const seconds = f(value * f(1e-6));
	return d < 0n ? -seconds : seconds;
}

/**
 * View-widths from `g` past which a new one is wanted once nothing is in
 * flight on the scale, and past which it is taken at once. An f32 a
 * view-width from `g` resolves a 2^-24th of the view, and the derivation
 * rounds more than once on the way (the conversion, the two words' sum past
 * 71 minutes, the multiply): through the reference, the worst of a view 64
 * widths out is 0.015 px of a 3400 px plot; 1000 out, 0.22 px.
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
 * about a millisecond (a `g` off a whole second is for later; the kernel
 * takes any instant).
 */
export function originFor(start: number, span: number): number {
	if (!(span > 0) || !Number.isFinite(start)) return 0;
	const step = Math.max(1, 2 ** Math.floor(Math.log2(span)));
	const g = Math.round((start + span / 2) / step) * step;
	return g === 0 ? 0 : g;
}
