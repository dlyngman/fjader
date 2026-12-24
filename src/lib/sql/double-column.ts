import { cast, coalesce, literal, type ExprNode } from '@uwdata/mosaic-sql';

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
