/**
 * Where a column reached the GPU as something other than a Float32Array.
 *
 * A mark's own read casts every numeric channel to REAL, and NULL to NaN, in
 * SQL, so a channel arrives as the Float32Array the GPU takes: no copy and no
 * work on it in JS. Where one arrives as anything else (a DOUBLE, an INTEGER,
 * a BOOLEAN, a plain array with NULLs in it), it is still converted here so
 * the mark draws, and SAID, once per place and kind: each is a channel whose
 * query should cast it, and the conversion goes once none is left.
 */

/** One place a column was converted, and what arrived there. */
export interface F32Fallback {
	/** Where: the mark and its channel (`dot-1a2b3c4d:x`), or a scale's field. */
	readonly where: string;
	/** What arrived: the array's constructor (`Float64Array`, `Array`). */
	readonly arrived: string;
	/** A plain array that held a NULL: it draws as 0, where a mark's read has NaN. */
	readonly nulls: boolean;
	/** Times converted. */
	count: number;
}

const fallbacks = new Map<string, F32Fallback>();

/** Every place a column was converted since the page loaded (or `resetF32Fallbacks`). */
export function f32Fallbacks(): readonly F32Fallback[] {
	return [...fallbacks.values()];
}

export function resetF32Fallbacks(): void {
	fallbacks.clear();
}

/**
 * `data` as a Float32Array for the GPU: itself where it is one (the only
 * case a mark's own read should give); else converted, and noted under
 * `where`.
 */
export function f32ForGpu(data: ArrayLike<unknown>, where: string): Float32Array {
	if (data instanceof Float32Array) return data;
	const arrived = (data as object).constructor?.name ?? typeof data;
	const key = where + ' | ' + arrived;
	const seen = fallbacks.get(key);
	if (seen) seen.count++;
	else {
		const nulls = Array.isArray(data) && data.includes(null);
		fallbacks.set(key, { where, arrived, nulls, count: 1 });
		console.debug(
			`fjader: ${where} reached the GPU as ${arrived}${nulls ? ' holding NULLs' : ''}, ` +
				'not a Float32Array: converted in JS. Its query should cast it to REAL.'
		);
	}
	return new Float32Array(data as ArrayLike<number>);
}
