/**
 * A table's columns, resident on the GPU: one buffer a `(table, tableVersion,
 * expression, order)`, uploaded once and bound by every mark that draws it.
 *
 * A mark ACQUIRES a column by its key and RELEASES it when it stops drawing
 * it. The first to ask starts the read; the others share it, in flight or
 * done. At no holder the buffer is given up. A table reloaded is another
 * `tableVersion`, so another key: the old columns go as their marks let go.
 *
 * The store reads nothing itself. Whoever acquires says how the column is
 * read (`QueryEngine.readTableColumn`): batches of f32, written to the buffer
 * one `writeBuffer` each at their row offset. No row is touched in JS and the
 * batches are never joined up.
 */

import type { GpuColumn } from './gpu-column';

/** Which column: the contract's `ColumnKey` of kind `'table'`. */
export interface TableColumnKey {
	table: string;
	/** `QueryEngine.tableVersion(table)` when the mark asked. */
	tableVersion: number;
	/** What it holds, with its encoding (`tableColumnExpr`). */
	expr: string;
	/** The order of its rows. One value today. */
	order: 'rowid';
	/**
	 * What it holds apart from the origin it counts from, for a time column
	 * (a `time` spec's `expr`, TableColumnSpec): two columns with the same base are the
	 * same instants re-based, which a column switch swaps rather than morphs.
	 * Not part of the store's key: `expr` holds the origin.
	 */
	base?: string;
}

/** A column's values as they are read: f32 batches, in row order. */
export type ColumnRead = (signal: AbortSignal) => Promise<Float32Array[]>;

/** What the store needs of the GPU (`GPUCoordinator` is one). */
export interface TableColumnsHost {
	readonly device: GPUDevice | null;
	/** Give up a buffer a frame not yet submitted may still read. */
	retire(buffer: GPUBuffer): void;
}

const keyOf = (k: TableColumnKey): string =>
	`${k.table}\u0000${k.tableVersion}\u0000${k.order}\u0000${k.expr}`;

/** A buffer is never empty, and a storage binding of f32 is whole elements. */
const MIN_BYTES = 4;

/**
 * One resident column, as a mark holds it. `buffer` is null until its rows
 * are on the GPU; `version` moves when they are (reactive: a driver's commit
 * effect reads it and binds).
 */
export class TableColumn implements GpuColumn {
	readonly resident = true;
	readonly key: TableColumnKey;
	/** Its rows on the GPU, or null: not yet, failed, or given up. */
	buffer: GPUBuffer | null = null;
	/** Rows. 0 until loaded. */
	length = 0;
	/** Bumped when `buffer` changes. */
	version = $state(0);
	/** Why the read failed, or null. */
	error: string | null = $state(null);
	/** Resolves when the rows are on the GPU or the read has failed; never rejects. */
	readonly ready: Promise<void>;

	/** How many marks hold it (the store's). */
	holders = 0;
	/** Stops the read when the last holder lets go first (the store's). */
	readonly abort = new AbortController();

	#store: Pick<TableColumns, 'retain' | 'release'>;

	constructor(
		key: TableColumnKey,
		ready: (column: TableColumn) => Promise<void>,
		store: Pick<TableColumns, 'retain' | 'release'>
	) {
		this.key = key;
		this.#store = store;
		this.ready = ready(this);
	}

	/** One more holder, through its store (TableColumns.retain). */
	hold(): boolean {
		return this.#store.retain(this);
	}

	release(): void {
		this.#store.release(this);
	}
}

export class TableColumns {
	/** Moves with any column's rows: what a pan image of a resident layer depends on (GPUCoordinator). */
	writes = 0;
	#host: TableColumnsHost;
	#columns = new Map<string, TableColumn>();

	constructor(host: TableColumnsHost) {
		this.#host = host;
	}

	/**
	 * The column for `key`, held by one more mark. `read` is used only when
	 * nobody holds it yet. Pair every call with a `release`.
	 */
	acquire(key: TableColumnKey, read: ColumnRead): TableColumn {
		const id = keyOf(key);
		let column = this.#columns.get(id);
		if (!column) {
			column = new TableColumn(key, (c) => this.#load(c, read), this);
			this.#columns.set(id, column);
		}
		column.holders++;
		return column;
	}

	/**
	 * One more holder of a column already held: one who keeps it past the mark
	 * that acquired it (a driver holding the column it draws while its mark's
	 * lifecycle is replaced). Pair with a `release`. False, and nothing held,
	 * for a column the store has let go of: it cannot be brought back.
	 */
	retain(column: TableColumn): boolean {
		if (column.holders === 0 || this.#columns.get(keyOf(column.key)) !== column) return false;
		column.holders++;
		return true;
	}

	/** One mark lets go. At none, the buffer is given up and a read in flight stopped. */
	release(column: TableColumn): void {
		if (column.holders === 0) return;
		if (--column.holders > 0) return;
		this.#columns.delete(keyOf(column.key));
		column.abort.abort();
		this.#drop(column);
	}

	/**
	 * The columns held, as they are: for a test page's instrument. Reading
	 * one takes no hold and starts no read (`acquire` would do both).
	 */
	held(): IterableIterator<TableColumn> {
		return this.#columns.values();
	}

	/** Columns held, and their bytes on the GPU: for a test page's counts. */
	stats(): { columns: number; bytes: number } {
		let bytes = 0;
		for (const column of this.#columns.values()) bytes += column.buffer?.size ?? 0;
		return { columns: this.#columns.size, bytes };
	}

	/** Give up every column: the coordinator is going. */
	destroy(): void {
		for (const column of this.#columns.values()) {
			column.holders = 0;
			column.abort.abort();
			this.#drop(column);
		}
		this.#columns.clear();
	}

	async #load(column: TableColumn, read: ColumnRead): Promise<void> {
		try {
			const batches = await read(column.abort.signal);
			// Let go of while it was read: there is nobody to bind it.
			if (column.holders === 0) return;
			const device = this.#host.device;
			if (!device) throw new Error('no WebGPU device');
			let rows = 0;
			for (const batch of batches) rows += batch.length;
			const buffer = device.createBuffer({
				label: `table-column ${column.key.table} ${column.key.expr}`,
				size: Math.max(MIN_BYTES, rows * 4),
				// VERTEX too: a facet id is an instance attribute for the marks
				// that take their facet that way, and the same buffer serves both.
				// COPY_SRC: a morph copies a column into its own buffers.
				usage:
					GPUBufferUsage.STORAGE |
					GPUBufferUsage.VERTEX |
					GPUBufferUsage.COPY_DST |
					GPUBufferUsage.COPY_SRC
			});
			let row = 0;
			for (const batch of batches) {
				device.queue.writeBuffer(buffer, row * 4, batch as Float32Array<ArrayBuffer>);
				row += batch.length;
			}
			column.buffer = buffer;
			column.length = rows;
			column.version++;
			this.writes++;
		} catch (error) {
			// Stopped because nobody holds it: not a failure to report.
			if (column.holders === 0) return;
			column.error = error instanceof Error ? error.message : String(error);
			column.version++;
			this.writes++;
		}
	}

	#drop(column: TableColumn): void {
		const buffer = column.buffer;
		if (!buffer) return;
		column.buffer = null;
		column.length = 0;
		// A frame already recorded may read it: destroyed after the next submit.
		this.#host.retire(buffer);
	}
}
