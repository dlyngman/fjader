/**
 * A query's column on its way to the GPU: a Float32Array, or nothing.
 *
 * A mark's own read casts every channel the GPU reads as a number to REAL,
 * and NULL to NaN, in SQL, so the column arrives as the Float32Array the GPU
 * takes: no copy and no work on it in JS. A column that arrives as anything
 * else (a DOUBLE, an INTEGER, a plain array) is NOT converted here: the mark
 * draws nothing, and it is said, once per place and kind. It is a channel its
 * query should have cast, and a conversion would hide that.
 */

/** One place a column was refused, and what arrived there. */
export interface F32Refusal {
	/** Where: the mark and its channel (`dot-1a2b3c4d:x`), or a scale's field. */
	readonly where: string;
	/** What arrived: the array's constructor (`Float64Array`, `Array`). */
	readonly arrived: string;
	/** A plain array that held a NULL. */
	readonly nulls: boolean;
	/** Times refused. */
	count: number;
}

const refusals = new Map<string, F32Refusal>();

/** Every place a column was refused since the page loaded (or `resetF32Refusals`). */
export function f32Refusals(): readonly F32Refusal[] {
	return [...refusals.values()];
}

export function resetF32Refusals(): void {
	refusals.clear();
}

/**
 * `data`, a query's column, for the GPU: itself where it is a Float32Array,
 * which is all a mark's own read gives. Null for anything else, said under
 * `where`: what reads it draws nothing.
 */
export function f32ForGpu(data: ArrayLike<unknown>, where: string): Float32Array | null {
	if (data instanceof Float32Array) return data;
	const arrived = (data as object).constructor?.name ?? typeof data;
	const key = where + ' | ' + arrived;
	const seen = refusals.get(key);
	if (seen) seen.count++;
	else {
		const nulls = Array.isArray(data) && data.includes(null);
		refusals.set(key, { where, arrived, nulls, count: 1 });
		console.error(
			`fjader: ${where} draws nothing: it reached the GPU as ${arrived}` +
				`${nulls ? ' holding NULLs' : ''}, not a Float32Array. Its query should cast it to REAL.`
		);
	}
	return null;
}
