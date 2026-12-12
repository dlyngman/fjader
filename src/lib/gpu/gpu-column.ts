/**
 * A channel's rows already on the GPU: a buffer of one f32 a row that some
 * store owns (a table's resident column, a time column derived from its exact
 * values), which a renderer binds where it is, with no upload.
 *
 * A renderer handed one in a commit holds it for as long as it is bound and
 * lets go when the channel becomes something else or the renderer goes
 * (BaseGPURenderer.commit), so a driver passes it through and keeps nothing.
 */
export interface GpuColumn {
	/** Its rows, or null: not on the GPU yet, or given up. */
	readonly buffer: GPUBuffer | null;
	/** Rows. */
	readonly length: number;
	/** Moves when `buffer` becomes another. */
	readonly version: number;
	/**
	 * Moves when the rows change under the same buffer (a derived column
	 * derived again). Left out: they never do.
	 */
	readonly contentVersion?: number;
	/** Whether it is a table's own rows, in the table's order: what a scatter culls and a column switch travels between. */
	readonly resident: boolean;
	/** One more holder. False, and nothing held, when its store has let go of it. Pair with `release`. */
	hold(): boolean;
	release(): void;
}

/**
 * Whether a column's rows are on the GPU, so a commit may bind it. Reading
 * `version` is what runs a driver's commit effect again when they land.
 */
export function columnReady(column: GpuColumn): boolean {
	return column.version > 0 && column.buffer !== null;
}

/** Whether a channel's data is a column on the GPU, not an array to upload. */
export function isGpuColumn(data: unknown): data is GpuColumn {
	return (
		typeof data === 'object' &&
		data !== null &&
		typeof (data as GpuColumn).hold === 'function' &&
		typeof (data as GpuColumn).release === 'function'
	);
}
