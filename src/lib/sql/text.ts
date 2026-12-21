/**
 * SQL text written by hand: quoted names, quoted strings, and the condition
 * every join to a categorical dim uses. One place each, so a name with a
 * quote in it, or the dim join's NULL handling, cannot differ between
 * queries.
 */

/** A SQL identifier, double-quoted, with any double quote in it doubled. A dotted name stays one name. */
export function ident(name: string): string {
	return `"${name.replaceAll('"', '""')}"`;
}

/** A SQL string literal, single-quoted, with any single quote in it doubled. */
export function str(value: string): string {
	return `'${value.replaceAll("'", "''")}'`;
}

/**
 * The condition that joins `key` to a categorical dim under `alias`: its
 * value, NULL included, and none of its synthetic rows (an Other bucket,
 * whose value is NULL too, has a label).
 *
 * IS NOT DISTINCT FROM, so a NULL source value joins the dim's NULL row.
 * Measured free: it keeps the hash join. An `= OR (both NULL)` form falls
 * back to a nested loop, 73 s on 2 M rows x 10 000 categories — never write it.
 */
export function dimMatch(key: string, alias: string): string {
	return `${key} IS NOT DISTINCT FROM ${alias}.value AND ${alias}.label IS NULL`;
}
