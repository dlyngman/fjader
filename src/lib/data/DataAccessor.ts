import type { Table } from '@uwdata/flechette';
import { timeMicrosAlias } from '$lib/sql/time-micros';
import { binEdgeAlias } from '$lib/sql/bin';

/** A time channel's exact values as a result holds them: a batch's microseconds since the epoch, an i64 a row. */
export interface TimeMicrosBatches {
	micros: BigInt64Array[];
	rows: number;
}

/** A column's batches as BigInt64Arrays, or null when it is not a BIGINT column without NULLs. */
function int64Batches(column: unknown): BigInt64Array[] | null {
	const data = (
		column as { data?: readonly { values: unknown; length: number; nullCount: number }[] } | null
	)?.data;
	if (!data) return null;
	const batches: BigInt64Array[] = [];
	for (const batch of data) {
		const values = batch.values;
		if (!(values instanceof BigInt64Array) || batch.nullCount) return null;
		if (batch.length) batches.push(values.subarray(0, batch.length));
	}
	return batches;
}

export class ArrowDataAccessor {
	arrowTable: Table;
	#aliasMap: Map<string, string> | null;
	type = 'arrow' as const;

	constructor(arrowTable: Table, aliasMap?: Map<string, string>) {
		this.arrowTable = arrowTable;
		this.#aliasMap = aliasMap ?? null;
	}

	get length(): number {
		return this.arrowTable.numRows;
	}

	get columnNames(): string[] {
		if (this.#aliasMap) return [...this.#aliasMap.keys()];
		return this.arrowTable.schema.fields.map((f) => f.name);
	}

	getColumn(name: string): Float32Array | ArrayLike<unknown> | null {
		const arrowName = this.#aliasMap?.get(name) ?? name;
		const col = this.arrowTable.getChild(arrowName);
		if (!col) return null;

		// Check if this is a string/dictionary column - must use toArray() for proper decoding
		const dtype = col.type;
		const isStringType =
			dtype?.typeId === 5 || // Utf8
			dtype?.typeId === 6 || // Binary
			dtype?.typeId === 13 || // Dictionary (often used for categorical strings)
			dtype?.toString?.().includes('Utf8') ||
			dtype?.toString?.().includes('Dictionary');

		// FAST PATH: Single chunk numeric - try to return underlying buffer directly.
		// NULL handling: Query-level COALESCE(CAST(expr AS REAL), 'NaN'::REAL)
		// converts SQL NULLs to the NaN float value, so Arrow columns from Fjader
		// queries have nullCount=0 and clean buffers. GPU shaders detect NaN by its bit pattern (NanShaderLib)
		// and discard those vertices to create gaps in lines/areas.
		if (!isStringType && col.data.length === 1) {
			const chunk = col.data[0];
			const raw = chunk.values;

			if (raw instanceof Float32Array) {
				return raw;
			}

			// Numeric typed array - convert to Float32
			if (
				raw instanceof Float64Array ||
				raw instanceof Int8Array ||
				raw instanceof Int16Array ||
				raw instanceof Int32Array ||
				raw instanceof Uint8Array ||
				raw instanceof Uint16Array ||
				raw instanceof Uint32Array
			) {
				return new Float32Array(raw);
			}
		}

		// SLOW PATH: Multi-chunk, string columns, or non-numeric - use toArray()
		const arr = col.toArray();
		if (!arr) return null;

		// Ensure Float32Array for numeric types
		if (arr instanceof Float32Array) {
			return arr;
		}

		if (arr instanceof Float64Array) {
			return new Float32Array(arr);
		}

		// Integer types → Float32
		if (
			arr instanceof Int8Array ||
			arr instanceof Int16Array ||
			arr instanceof Int32Array ||
			arr instanceof Uint8Array ||
			arr instanceof Uint16Array ||
			arr instanceof Uint32Array
		) {
			return new Float32Array(arr);
		}

		// Non-numeric (strings, dates) - return as-is
		return arr;
	}

	/**
	 * A time channel's exact values (sql/time-micros), as the result holds
	 * them: a BigInt64Array a record batch, in order, each exactly its rows.
	 * Views of the result's own memory: nothing copied, joined up or
	 * converted (getColumn would make one Float32Array of them), and no row
	 * touched. Null when the result has none for the channel.
	 */
	timeMicros(channel: string): TimeMicrosBatches | null {
		const micros = int64Batches(this.arrowTable.getChild(timeMicrosAlias(channel)));
		if (!micros) return null;
		let rows = 0;
		for (let i = 0; i < micros.length; i++) rows += micros[i].length;
		return { micros, rows };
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

	withOverlays(overlays: Record<string, Float32Array>): OverlayDataAccessor {
		return new OverlayDataAccessor(this, new Map(Object.entries(overlays)));
	}

	toString(): string {
		return `ObjectDataAccessor(${this.length} rows)`;
	}
}
