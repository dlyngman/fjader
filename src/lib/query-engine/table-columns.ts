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
	 * A category's identity id (the slot table's), as an f32; -1 for a value
	 * the dim does not hold. `keySql` is the field's value as its identity
	 * records it (`QueryEngine.identitySqlFor`), `dim` its dim table
	 * (`dimTableFor`). `field` names it in the key.
	 */
	| { encoding: 'id'; field: string; keySql: string; dim: string };

const quote = (name: string): string => `"${name.replace(/"/g, '""')}"`;

/** The part of a column's key that says what it holds: `encoding:expression`. */
export function tableColumnExpr(spec: TableColumnSpec): string {
	return spec.encoding === 'f32' ? `f32:${spec.expr}` : `id:${spec.field}`;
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
 */
export function tableColumnSql(table: string, spec: TableColumnSpec): string {
	if (spec.encoding === 'f32') {
		return (
			`SELECT COALESCE(CAST((${spec.expr}) AS REAL), 'NaN'::REAL) AS v ` +
			`FROM ${quote(table)} ORDER BY rowid`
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
