import type { Table } from '@uwdata/flechette';
import { binEdgeAlias } from '$lib/sql/bin';

export class ArrowDataAccessor {
	arrowTable: Table;
	type = 'arrow' as const;

	constructor(arrowTable: Table) {
		this.arrowTable = arrowTable;
	}

	get length(): number {
		return this.arrowTable.numRows;
	}

	get columnNames(): string[] {
		return this.arrowTable.schema.fields.map((f) => f.name);
	}

	/**
	 * A column as it arrived, by the Arrow reader's own reading
	 * (`Column.toArray`), which is the same for one batch and for several:
	 *
	 * - The buffer itself, no copy, for a numeric column of one batch with no
	 *   NULL. A mark's own read casts every measure to REAL and NULL to NaN in
	 *   SQL (castReal, assembleQuery's last projection), so its channels arrive
	 *   so: a Float32Array the GPU takes as it is.
	 * - A typed array of the column's own type otherwise (a DOUBLE is a
	 *   Float64Array, not rounded to f32 for what reads it here), joined into
	 *   one where the result came in several batches.
	 * - A plain array for what must be decoded (text, an ENUM, a DATE), and for
	 *   a column holding NULLs, as `null`.
	 *
	 * Nothing is converted here. What hands a column to the GPU says so when
	 * it is not a Float32Array (gpu/f32-fallback).
	 */
	getColumn(name: string): ArrayLike<unknown> | null {
		let column = this.#columns.get(name);
		if (column === undefined) {
			const col = this.arrowTable.getChild(name);
			column = col ? (col.toArray() as ArrayLike<unknown>) : null;
			this.#columns.set(name, column);
		}
		return column;
	}

	/** Whether the result has the column, without reading it. */
	hasColumn(name: string): boolean {
		return this.arrowTable.getChild(name) != null;
	}

	/**
	 * A time bin edge channel's exact values (sql/bin's BIN_EDGE_PREFIX): a
	 * DOUBLE of seconds from the scale's origin a row, as the result holds
	 * them (getColumn would round each to an f32, which is what they are
	 * here to avoid). Null when the result has none for the channel. A
	 * binned result is rows a bin, bounded by the screen, not by the data.
	 */
	binEdges(channel: string): Float64Array | null {
		const kept = this.#binEdges.get(channel);
		if (kept !== undefined) return kept;
		const column = this.arrowTable.getChild(binEdgeAlias(channel));
		const values = column && !column.nullCount ? column.toArray() : null;
		const edges = values instanceof Float64Array ? values : null;
		// The same array each time it is asked for: it is the bins' identity
		// (what a renderer compares to tell these rows from the last).
		this.#binEdges.set(channel, edges);
		return edges;
	}
	#binEdges = new Map<string, Float64Array | null>();

	/**
	 * The columns as read: a column of several record batches is joined into
	 * one array when it is read, and a result is read by many (a mark's
	 * channels, its transforms, its domain, every frame of a scrub). Read once
	 * an accessor, the same array to every reader, which is also what tells one
	 * result's rows from another's. Never written to: a reader that needs other
	 * values makes its own array (an overlay). Kept by the accessor, not the
	 * table: the query cache keeps tables for hours, and the joined arrays go
	 * with the accessor (the lifecycle makes one a result).
	 */
	#columns = new Map<string, ArrayLike<unknown> | null>();

	withOverlays(overlays: Record<string, Float32Array>): OverlayDataAccessor {
		return new OverlayDataAccessor(this, new Map(Object.entries(overlays)));
	}

	toString(): string {
		return `ArrowDataAccessor(${this.length} rows)`;
	}
}

export class OverlayDataAccessor {
	#base: DataAccessor;
	#overlays: Map<string, Float32Array>;
	type = 'overlay' as const;

	constructor(base: DataAccessor, overlays: Map<string, Float32Array>) {
		this.#base = base;
		this.#overlays = overlays;
	}

	get length(): number {
		return this.#base.length;
	}

	get columnNames(): string[] {
		const baseNames = this.#base.columnNames;
		const overlayNames = [...this.#overlays.keys()].filter((n) => !baseNames.includes(n));
		return [...baseNames, ...overlayNames];
	}

	getColumn(name: string): Float32Array | ArrayLike<unknown> | null {
		return this.#overlays.get(name) ?? this.#base.getColumn(name);
	}

	hasColumn(name: string): boolean {
		return this.#overlays.has(name) || this.#base.hasColumn(name);
	}

	/** The base's exact bin edges: an overlay adds channels and leaves the rows as they are. */
	binEdges(channel: string): Float64Array | null {
		const base = this.#base as { binEdges?: (channel: string) => Float64Array | null };
		return base.binEdges?.(channel) ?? null;
	}

	/** Merge new overlays with existing ones, keeping the same base. */
	withOverlays(overlays: Record<string, Float32Array>): OverlayDataAccessor {
		const merged = new Map(this.#overlays);
		for (const [k, v] of Object.entries(overlays)) {
			merged.set(k, v);
		}
		return new OverlayDataAccessor(this.#base, merged);
	}

	/** Access to underlying base accessor (for tooltip or other introspection). */
	get base(): DataAccessor {
		return this.#base;
	}

	toString(): string {
		return `OverlayDataAccessor(${this.length} rows, ${this.#overlays.size} overlays)`;
	}
}

export class ColumnDataAccessor {
	#columns: Map<string, Float32Array | unknown[]>;
	#length: number;
	type = 'columns' as const;

	constructor(columns: Record<string, Float32Array | unknown[]>, length: number) {
		this.#columns = new Map(Object.entries(columns));
		this.#length = length;
	}

	get length(): number {
		return this.#length;
	}

	get columnNames(): string[] {
		return [...this.#columns.keys()];
	}

	getColumn(name: string): Float32Array | unknown[] | null {
		return this.#columns.get(name) ?? null;
	}

	hasColumn(name: string): boolean {
		return this.#columns.has(name);
	}

	withOverlays(overlays: Record<string, Float32Array>): OverlayDataAccessor {
		return new OverlayDataAccessor(this, new Map(Object.entries(overlays)));
	}

	toString(): string {
		return `ColumnDataAccessor(${this.#length} rows, ${this.#columns.size} columns)`;
	}
}

export type DataAccessor =
	| ArrowDataAccessor
	| ObjectDataAccessor
	| OverlayDataAccessor
	| ColumnDataAccessor;

export class ObjectDataAccessor {
	data: Record<string, unknown>[];
	type = 'objects' as const;
	_columnTypes: Map<string, string> = new Map();

	constructor(data: Record<string, unknown>[]) {
		this.data = data;
	}

	get length(): number {
		return this.data.length;
	}

	get columnNames(): string[] {
		if (!this.data || this.data.length === 0) return [];
		return Object.keys(this.data[0]);
	}

	getColumn(name: string): Float32Array | unknown[] | null {
		if (!this.data || this.data.length === 0) return null;

		// Infer type from first non-null value
		let columnType = this._columnTypes.get(name);

		if (!columnType) {
			const firstValue = this.data.find((d) => d[name] != null)?.[name];
			if (firstValue === undefined) {
				// All values are null/undefined
				return new Float32Array(this.data.length); // Return zeros
			}
			columnType = typeof firstValue;
			this._columnTypes.set(name, columnType);
		}

		// Numeric columns → Float32Array
		if (columnType === 'number') {
			const arr = new Float32Array(this.data.length);
			for (let i = 0; i < this.data.length; i++) {
				const value = this.data[i]?.[name];
				arr[i] = typeof value === 'number' ? value : 0;
			}
			return arr;
		}

		// Non-numeric → plain array
		return this.data.map((d) => d?.[name] ?? null);
	}

	hasColumn(name: string): boolean {
		return this.data.length > 0 && name in this.data[0];
	}

	withOverlays(overlays: Record<string, Float32Array>): OverlayDataAccessor {
		return new OverlayDataAccessor(this, new Map(Object.entries(overlays)));
	}

	toString(): string {
		return `ObjectDataAccessor(${this.length} rows)`;
	}
}
