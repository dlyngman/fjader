/**
 * The one place a time bin's exact edge becomes the f32 the GPU reads.
 *
 * A result carries each edge as a DOUBLE of seconds from the scale's origin
 * (sql/bin's BIN_EDGE_PREFIX). What reads edges on the CPU (the layout, a
 * rebin's map and cut, a fit, the bins' identity) reads those. What is
 * uploaded is made here, from them: the edge less `origin`, rounded once.
 * `origin` is where the GPU counts the scale's time from, in the same
 * seconds (0: the scale's own origin).
 *
 * One array a (edges, origin): the same object for as long as neither
 * changes, since a renderer skips an upload by the array's identity, and a
 * new one when the origin moves, which is what makes it upload again. Never
 * refilled in place.
 */

const made = new WeakMap<Float64Array, { origin: number; out: Float32Array }>();

export function edgesForGpu(exact: Float64Array, origin = 0): Float32Array {
	const kept = made.get(exact);
	if (kept && kept.origin === origin) return kept.out;
	const out = new Float32Array(exact.length);
	// A row a bin (times its series): bounded by the screen, not by the data.
	if (origin === 0) out.set(exact);
	else for (let i = 0; i < exact.length; i++) out[i] = exact[i] - origin;
	made.set(exact, { origin, out });
	return out;
}
