import { describe, it, expect } from 'vitest';
import { edgesForGpu } from './bin-edges';
import { alignmentKey } from './MorphedChannels';

/**
 * A time bin's exact edges (a double of seconds from the scale's origin, a
 * row each) are the bins' identity, and the one source of the f32 that is
 * uploaded for them.
 */

// One-second bins ten years from the origin: an f32 there steps by 32 s.
const FIRST = 315_619_200;
const far = (n: number) => Float64Array.from({ length: n }, (_, i) => FIRST + i);

describe('the f32 uploaded for exact edges', () => {
	it('is each edge rounded once, with no origin taken off', () => {
		const exact = far(4);
		expect(Array.from(edgesForGpu(exact))).toEqual(Array.from(exact, Math.fround));
		// What the scale's own f32 channel holds: here, one float for all four.
		expect(new Set(edgesForGpu(exact)).size).toBe(1);
	});

	it('is the edge less the origin: near the origin, every edge its own float', () => {
		const exact = far(4);
		expect(Array.from(edgesForGpu(exact, FIRST))).toEqual([0, 1, 2, 3]);
		const fine = Float64Array.of(FIRST + 0.000001, FIRST + 0.000002);
		const out = edgesForGpu(fine, FIRST);
		// A microsecond apart, to what a double of seconds holds ten years
		// out (its step there is 60 ns), where the f32 from the origin held 32 s.
		expect(out[1]).toBeGreaterThan(out[0]);
		expect(out[1] - out[0]).toBeCloseTo(1e-6, 7);
	});

	it('is the same array until the edges or the origin are others: an upload is skipped by identity', () => {
		const exact = far(3);
		const at0 = edgesForGpu(exact);
		expect(edgesForGpu(exact)).toBe(at0);
		expect(edgesForGpu(exact, 0)).toBe(at0);
		const stepped = edgesForGpu(exact, 64);
		expect(stepped).not.toBe(at0);
		expect(edgesForGpu(exact, 64)).toBe(stepped);
		// Never refilled in place: the array handed out before is as it was.
		expect(Array.from(at0)).toEqual(Array.from(exact, Math.fround));
		// Other edges with the same values: their own array.
		expect(edgesForGpu(far(3))).not.toBe(edgesForGpu(exact));
	});

	it('keeps a NULL bucket’s NaN', () => {
		expect(edgesForGpu(Float64Array.of(NaN, 1), 1)[0]).toBeNaN();
	});
});

describe('the bins’ identity from exact edges', () => {
	it('tells bins apart that share an f32', () => {
		const a = far(3);
		const b = Float64Array.of(FIRST + 1, FIRST + 2, FIRST + 3);
		// By their f32 they are the same three rows.
		expect(alignmentKey(Float32Array.from(a))).toBe(alignmentKey(Float32Array.from(b)));
		expect(alignmentKey(a)).not.toBe(alignmentKey(b));
	});

	it('is the same for doubles that are all f32s as for those f32s: a cut’s pieces, then the bins', () => {
		const f32 = Float32Array.of(0, 2.5, 5, 7.5, 0.1);
		expect(alignmentKey(Float64Array.from(f32))).toBe(alignmentKey(f32));
		// One that is not an f32 keeps the doubles' own hash.
		const exact = Float64Array.of(0, 2.5, 5, 7.5, 0.1);
		expect(alignmentKey(exact)).not.toBe(alignmentKey(Float32Array.from(exact)));
	});

	it('is the same for the same bins from another query, and whatever the GPU counts from', () => {
		expect(alignmentKey(far(5))).toBe(alignmentKey(far(5)));
		// The ids are from the scale's origin: an origin step uploads other
		// floats (edgesForGpu) and leaves these as they are.
		const exact = far(5);
		const key = alignmentKey(exact);
		edgesForGpu(exact, 4096);
		expect(alignmentKey(exact)).toBe(key);
	});

	it('reads both words of a double: bins a microsecond apart differ', () => {
		expect(alignmentKey(Float64Array.of(FIRST, FIRST + 1e-6))).not.toBe(
			alignmentKey(Float64Array.of(FIRST, FIRST + 2e-6))
		);
	});

	it('takes a NULL bucket’s NaN as one value whatever its bits', () => {
		const quiet = new Float64Array(2);
		const other = new Float64Array(2);
		new Uint32Array(quiet.buffer).set([0, 0x7ff80000], 0);
		new Uint32Array(other.buffer).set([1, 0xfff80000], 0);
		quiet[1] = other[1] = FIRST;
		expect(quiet[0]).toBeNaN();
		expect(other[0]).toBeNaN();
		expect(alignmentKey(quiet)).toBe(alignmentKey(other));
	});
});
