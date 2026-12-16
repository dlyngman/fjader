import type { Table } from '@uwdata/flechette';

/**
 * A table's column as the GPU holds it resident: one value a row, in rowid
 * order, read once a table version and bound by every mark that draws it.
 *
 * This file is the SQL and its reading: what a column's statement is, whether
 * a table's rows can be addressed by rowid at all, and a result's batches as
 * they go to a buffer. The buffers are `TableColumns` (gpu/).
 */

/** What a resident column holds. */
export type TableColumnSpec =
	/** One row's own expression of the table's columns, as an f32 (NULL: NaN). */
	| { encoding: 'f32'; expr: string }
	/**
	 * A date or a timestamp (`expr`, one row's own) as its seconds from `from`,
	 * an origin near the view in epoch seconds, as an f32 (NULL: NaN): what
	 * the mark's query draws on a time axis (`epoch(col) - from`). Read again
	 * at another origin, it is another column of the same instants
	 * (TableColumnKey.base: a swap, not a morph).
	 */
	| { encoding: 'time'; expr: string; from: number }
	/**
	 * A category's identity id (the slot table's), as an f32; -1 for a value
	 * the dim does not hold. `keySql` is the field's value as its identity
	 * records it (`QueryEngine.identitySqlFor`), `dim` its dim table
	 * (`dimTableFor`). `field` names it in the key.
	 */
	| { encoding: 'id'; field: string; keySql: string; dim: string }
	/**
	 * The row's entity, as its slot: 0 to K − 1 over the distinct values of
	 * `expr` (one row's own SQL), in the order their first rows come in the
	 * table. A NULL is one entity. Nothing but the numbers leaves the
	 * database, so it takes as many entities as an f32 counts exactly (2^24);
	 * an identity's dim, which holds its values in JS, is for categories.
	 */
	| { encoding: 'slot'; expr: string };

const quote = (name: string): string => `"${name.replace(/"/g, '""')}"`;

/** The part of a column's key that says what it holds: `encoding:expression`. */
export function tableColumnExpr(spec: TableColumnSpec): string {
	if (spec.encoding === 'time') return `time:${spec.expr}@${spec.from}`;
	return spec.encoding === 'id' ? `id:${spec.field}` : `${spec.encoding}:${spec.expr}`;
}

/**
 * The statement that reads a resident column: one REAL a row, never NULL, in
 * rowid order.
 *
 * `ORDER BY rowid` is a sort although a plain scan returns the same order:
 * that order is a setting and a thread count away from changing, and the
 * column is read once a table version.
 *
 * An id is joined from the dim as the identity view joins it (`IS NOT
 * DISTINCT FROM`, so a NULL value finds the NULL row; synthetic rows, which
 * carry a label, are no value's). The key is computed in an inner SELECT,
 * where only the table is in scope, as the view computes it.
 *
 * A slot is numbered by its entity's first rowid, not by its value: dots
 * drawn by slot then overlap in about the order their rows do, and no value
 * is sorted (docs/duckdb-upgrade.md has the timings). A CTE's name hides a
 * table's of that name, so each has a prefix no table would.
 */
export function tableColumnSql(table: string, spec: TableColumnSpec): string {
	if (spec.encoding === 'time') {
		return (
			`SELECT COALESCE(CAST((epoch(${spec.expr}) - ${spec.from}) AS REAL), 'NaN'::REAL) AS v ` +
			`FROM ${quote(table)} ORDER BY rowid`
		);
	}
	if (spec.encoding === 'f32') {
		return (
			`SELECT COALESCE(CAST((${spec.expr}) AS REAL), 'NaN'::REAL) AS v ` +
			`FROM ${quote(table)} ORDER BY rowid`
		);
	}
	if (spec.encoding === 'slot') {
		return (
			`WITH __dplot_e AS (SELECT (${spec.expr}) AS __dplot_by, min(rowid) AS __dplot_first ` +
			`FROM ${quote(table)} GROUP BY 1), ` +
			`__dplot_s AS (SELECT __dplot_by, row_number() OVER (ORDER BY __dplot_first) - 1 AS __dplot_slot FROM __dplot_e) ` +
			`SELECT CAST(s.__dplot_slot AS REAL) AS v ` +
			`FROM (SELECT rowid AS __dplot_rowid, (${spec.expr}) AS __dplot_by FROM ${quote(table)}) t ` +
			`JOIN __dplot_s s ON t.__dplot_by IS NOT DISTINCT FROM s.__dplot_by ORDER BY t.__dplot_rowid`
		);
	}
	return (
		`SELECT CAST(COALESCE(d.id, -1) AS REAL) AS v ` +
		`FROM (SELECT rowid AS __dplot_rowid, (${spec.keySql}) AS __dplot_key FROM ${quote(table)}) t ` +
		`LEFT JOIN ${quote(spec.dim)} d ON t.__dplot_key IS NOT DISTINCT FROM d.value AND d.label IS NULL ` +
		`ORDER BY t.__dplot_rowid`
	);
}

/**
 * The statement that reads a predicate over a table as a MASK: one UINTEGER a
 * 32 rows, bit `rowid % 32` set where the predicate holds, in word order. A
 * NULL predicate is no bit, as a WHERE drops the row. The words are a mask's
 * own (`TableMasks`): the bits past the table's last row are 0, since no row
 * sets them.
 *
 * Packed in SQL, not read as a BOOLEAN a row: measured in DuckDB-WASM at about
 * half the time (a third of a second at 10M rows) and a thirtieth of the
 * record batches. `ELSE 0::UINTEGER` keeps the CASE a UINTEGER; without the
 * cast it widens and the words arrive as 64-bit.
 */
export function tableMaskSql(table: string, predicate: string): string {
	return (
		`SELECT bit_or(CASE WHEN (${predicate}) THEN (1::UINTEGER << (rowid % 32)::UINTEGER) ` +
		`ELSE 0::UINTEGER END) AS w FROM ${quote(table)} GROUP BY rowid // 32 ORDER BY rowid // 32`
	);
}

/**
 * A mask read's words as they arrived: one Uint32Array a record batch, in
 * order. Views of the result's own memory, as `columnBatches`.
 */
export function maskBatches(result: Table): Uint32Array[] {
	const column = result.getChildAt(0);
	const batches: Uint32Array[] = [];
	if (!column) return batches;
	for (const batch of column.data) {
		const values = batch.values as unknown;
		if (!(values instanceof Uint32Array)) {
			throw new Error('fjader: a mask must be read as UINTEGER');
		}
		if (batch.nullCount) throw new Error('fjader: a mask must have no NULL');
		if (batch.length) batches.push(values.subarray(0, batch.length));
	}
	return batches;
}

/**
 * Whether a table's rows can be resident: addressed by a rowid that is dense,
 * 0 to n − 1. `why` is said to the user once, as a transform's refusal is.
 */
export type TableRows = { ok: true; rows: number } | { ok: false; why: string };

/** One statement, shared by every mark on a table version. */
export function tableRowsSql(table: string): string {
	return `SELECT count(*)::DOUBLE AS n, max(rowid)::DOUBLE AS hi FROM ${quote(table)}`;
}

/** `tableRowsSql`'s answer. */
export function readTableRows(table: string, result: Table): TableRows {
	const row = result.get(0) as { n: number; hi: number | null } | undefined;
	const rows = Number(row?.n ?? 0);
	if (rows === 0) return { ok: true, rows: 0 };
	// A table deleted from keeps its gaps, and rows inserted after go past the
	// old maximum: its rowids are not row numbers. Not renumbered here: that
	// would be a copy of the table.
	if (Number(row!.hi) + 1 !== rows) {
		return {
			ok: false,
			why: `"${table}" has had rows deleted: its rowids are not 0 to ${rows - 1}`
		};
	}
	return { ok: true, rows };
}

/**
 * Why a table that failed `tableRowsSql` cannot be resident. A view, a
 * parquet scan and a table function have no rowid: the statement does not
 * bind.
 */
export function tableRowsRefusal(table: string, error: unknown): TableRows {
	const message = error instanceof Error ? error.message : String(error);
	// The binder's words for a relation with no such column. A table that is
	// not there fails on its name first.
	if (/column "?rowid"? not found/i.test(message)) {
		return {
			ok: false,
			why: `"${table}" has no rowid: it is a view or a file scan, not a table`
		};
	}
	return { ok: false, why: `"${table}" could not be read: ${message.split('\n')[0]}` };
}

/**
 * How many entities a table's rows are of: the distinct values of `expr`, a
 * NULL being one, as a slot column numbers them. With the table's rows: as
 * many entities as rows is a row an entity, whatever filters them.
 */
export function entityCountSql(table: string, expr: string): string {
	return (
		`SELECT count(*)::DOUBLE AS n, ` +
		`(count(DISTINCT v) + CASE WHEN count(*) > count(v) THEN 1 ELSE 0 END)::DOUBLE AS k ` +
		`FROM (SELECT (${expr}) AS v FROM ${quote(table)})`
	);
}

/** `entityCountSql`'s answer. */
export interface TableEntities {
	/** K: the slots a slot column of the same expression holds. */
	readonly count: number;
	/** Whether no entity has two rows. */
	readonly unique: boolean;
}

export function readEntityCount(result: Table): TableEntities {
	const row = result.get(0) as { n: number; k: number };
	return { count: Number(row.k), unique: Number(row.k) === Number(row.n) };
}

/**
 * The statement that makes a table's slot table: a row an entity, its value
 * and its slot, for a query that groups by the entity and joins the slot to
 * its groups. The shape of a category's dim (`value`, `label`, `id`), so it
 * joins as one does (`QueryParts.idJoins`).
 *
 * Numbered as a slot column is, by first rowid, where the source is a table
 * (`rowids`); a view or a file scan has none, and is numbered by value, so
 * the same data gives the same slots each time.
 */
export function slotTableSql(name: string, table: string, expr: string, rowids: boolean): string {
	const [first, order] = rowids
		? [', min(rowid) AS __dplot_first', '__dplot_first']
		: ['', '__dplot_by NULLS LAST'];
	return (
		`CREATE OR REPLACE TABLE ${quote(name)} AS SELECT __dplot_by AS value, NULL::VARCHAR AS label, ` +
		`(row_number() OVER (ORDER BY ${order}) - 1)::INT AS id ` +
		`FROM (SELECT (${expr}) AS __dplot_by${first} FROM ${quote(table)} GROUP BY 1)`
	);
}

/**
 * The values of `table`'s first `limit` entities by `expr`, in slot order:
 * by first rowid, as a slot column numbers them (`tableColumnSql`), the
 * value of entity i in row i. Read, not made into a table: labels drawn one
 * an entity need these and nothing else. A NULL entity is one, its value
 * NULL. `min(rowid)` is one a group, so the order is total. A table with
 * rowids only, as a slot column is.
 */
export function entityLabelsSql(table: string, expr: string, limit: number): string {
	return (
		`SELECT __dplot_by AS value FROM (SELECT (${expr}) AS __dplot_by, min(rowid) AS __dplot_first ` +
		`FROM ${quote(table)} GROUP BY 1) ORDER BY __dplot_first LIMIT ${Math.max(0, Math.floor(limit))}`
	);
}

/** `entityLabelsSql`'s answer: the values, entity i's at i. */
export function readEntityLabels(result: Table): unknown[] {
	const values = new Array<unknown>(result.numRows);
	for (let i = 0; i < result.numRows; i++) values[i] = (result.get(i) as { value: unknown }).value;
	return values;
}

/**
 * For each of `others`, how many pairs of entity and value there are, beside
 * the entities: as many where every entity has one value of it. NULLs count
 * as a value on both sides.
 */
export function entityAttributesSql(
	table: string,
	expr: string,
	others: readonly string[]
): string {
	const pairs = others.map((_, i) => `count(DISTINCT (e, o${i}))::DOUBLE AS k${i}`);
	return (
		`SELECT ${['count(DISTINCT row(e))::DOUBLE AS n', ...pairs].join(', ')} FROM (SELECT (${expr}) AS e` +
		`${others.map((other, i) => `, (${other}) AS o${i}`).join('')} FROM ${quote(table)})`
	);
}

/** `entityAttributesSql`'s answer: for each, whether every entity has one value of it. */
export function readEntityAttributes(result: Table, count: number): boolean[] {
	const row = result.get(0) as Record<string, number>;
	return Array.from({ length: count }, (_, i) => Number(row[`k${i}`]) === Number(row.n));
}

/**
 * Whether no entity has two rows at one value of `at` (a period), NULLs
 * counted as a value on both sides: a filter that holds `at` to one value
 * then leaves at most one row an entity.
 */
export function entityUniqueSql(table: string, expr: string, at: string): string {
	return (
		`SELECT count(*)::DOUBLE AS n, count(DISTINCT (e, p))::DOUBLE AS k ` +
		`FROM (SELECT (${expr}) AS e, (${at}) AS p FROM ${quote(table)})`
	);
}

/**
 * A column read's values as they arrived: one Float32Array a record batch, in
 * order, each exactly its rows. Views of the result's own memory: nothing is
 * copied or joined up, and no row is touched.
 */
export function columnBatches(result: Table): Float32Array[] {
	const column = result.getChildAt(0);
	const batches: Float32Array[] = [];
	if (!column) return batches;
	for (const batch of column.data) {
		const values = batch.values as unknown;
		if (!(values instanceof Float32Array)) {
			throw new Error('fjader: a resident column must be read as REAL');
		}
		if (batch.nullCount) throw new Error('fjader: a resident column must have no NULL');
		if (batch.length) batches.push(values.subarray(0, batch.length));
	}
	return batches;
}
