import { AggregateNode, column, isNode, literal, type ExprNode } from '@uwdata/mosaic-sql';

/** DuckDB's aggregate behind `quantile()`: between two values, a point on the line joining them. */
export const QUANTILE_FN = 'quantile_cont';

/**
 * The `p` quantile of a column or an expression (0 the smallest value, 1 the
 * largest), interpolated between values: `quantile(v, 0.5)` is `median(v)`.
 *
 * Not mosaic-sql's `quantile()`, whose SQL DuckDB reads as `quantile_disc`: a
 * value of the column, never one between two, so a box of its quartiles and a
 * `median()` would follow two rules.
 *
 *   <BarMarkY table="t" x="species" y1={quantile('mass', 0.25)} y2={quantile('mass', 0.75)} />
 */
export function quantile(field: string | ExprNode, p: number): AggregateNode {
	if (typeof p !== 'number' || !(p >= 0 && p <= 1)) {
		throw new Error(`quantile() takes a p from 0 to 1, as 0.25; got ${JSON.stringify(p)}.`);
	}
	return new AggregateNode(QUANTILE_FN, [isNode(field) ? field : column(field), literal(p)]);
}
