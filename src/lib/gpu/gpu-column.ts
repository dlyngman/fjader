/**
 * A channel's rows already on the GPU: a buffer of one f32 a row that some
 * store owns (a table's resident column), which a renderer binds where it
 * is, with no upload.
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
	 * Moves when the rows change under the same buffer. Left out: they never
	 * do.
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

/** What a column says of its rows (TableColumnKey, RowsKey): whose, in what order, and for a time column what it holds apart from its origin. */
interface KeyedRows {
	readonly table: string;
	readonly tableVersion: number;
	readonly order: string;
	readonly base?: string;
}

const keyOf = (column: GpuColumn | null): KeyedRows | undefined =>
	(column as { key?: KeyedRows } | null)?.key;

/**
 * Whether `after` holds `before`'s rows at another origin: a time column
 * read again (TableColumnKey.base), of the same table version, rows and
 * order. Its values name the same instants; only what they count from moved,
 * so they are swapped or bound, never travelled between.
 */
export function rebased(before: GpuColumn | null, after: GpuColumn): boolean {
	const a = keyOf(before);
	const b = keyOf(after);
	return (
		!!a &&
		!!b &&
		a.base !== undefined &&
		a.base === b.base &&
		a.table === b.table &&
		a.order === b.order &&
		a.tableVersion === b.tableVersion &&
		before!.length === after.length
	);
}
