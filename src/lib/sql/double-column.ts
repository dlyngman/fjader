import { cast, coalesce, literal, sql, type ExprNode } from '@uwdata/mosaic-sql';

/**
 * A measure of a mark's query that JS reads and the GPU never does, kept as a
 * DOUBLE where every other measure is cast to REAL (query-builder's castReal).
 * For one that can be larger than a REAL holds: DuckDB does not round such a
 * value to infinity, it fails the whole query. `__dplot_`-prefixed, so no
 * tooltip shows it.
 */
export const DOUBLE_PREFIX = '__dplot_f64_';

export function isDoubleColumn(channel: string): boolean {
	return channel.startsWith(DOUBLE_PREFIX);
}

/** The measure as a DOUBLE, 0 over no values: with no NULL the column arrives as one Float64Array. */
export function castDouble(expr: unknown): ExprNode {
	return coalesce(cast(expr as ExprNode, 'DOUBLE'), literal(0)) as ExprNode;
}

/**
 * A measure a second time, as a DOUBLE beside the REAL its channel draws: what
 * a tooltip shows. A REAL holds about 7 digits, so a sum past 16.7 million
 * would show others than it has. DuckDB computes the aggregate once for the two
 * (docs/duckdb-upgrade.md), and a preagg table holds its parts once.
 */
const EXACT_PREFIX = '__dplot_exact_';

/** The column a channel's measure is kept exactly in. */
export function exactAlias(channel: string): string {
	return EXACT_PREFIX + channel;
}

export function isExactColumn(channel: string): boolean {
	return channel.startsWith(EXACT_PREFIX);
}

/** The measure as a DOUBLE, NaN over no values, as the REAL beside it is: no NULL, so one Float64Array. */
export function castExact(expr: unknown): ExprNode {
	return coalesce(cast(expr as ExprNode, 'DOUBLE'), sql`'NaN'::DOUBLE`) as ExprNode;
}
