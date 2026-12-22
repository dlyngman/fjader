import { cast, literal, sql, type ExprNode } from '@uwdata/mosaic-sql';

/**
 * The space a continuous scale is linear in: where equal steps are equal
 * pixels. What does arithmetic on an axis (a brush's pixel bins, a view's
 * width) does it here, not on the domain's data values, which are pixels only
 * on a linear axis.
 *
 * A plain descriptor, so the query engine takes it without knowing scales. The
 * JS and the SQL of a space stand together: a bin's index is worked out in SQL
 * for the rows and in JS for the brush.
 */
export type ScaleSpace =
	| { readonly kind: 'linear' | 'log' }
	| { readonly kind: 'symlog'; readonly constant: number };

export const LINEAR_SPACE: ScaleSpace = { kind: 'linear' };
export const LOG_SPACE: ScaleSpace = { kind: 'log' };

/**
 * A data value in the scale's space. Not clamped: on a log axis 0 is -Infinity
 * and a negative NaN, for the caller to see (a scale clamps for its springs).
 *
 * Symlog by log(1 + x), not log1p, as the SQL has it: they differ in the last
 * bit, and the two sides should not.
 */
export function toSpace(space: ScaleSpace, value: number): number {
	switch (space.kind) {
		case 'linear':
			return value;
		case 'log':
			return Math.log(value);
		case 'symlog':
			return Math.sign(value) * Math.log(1 + Math.abs(value / space.constant));
	}
}

/** The data value at a place in the scale's space: `toSpace`'s inverse. */
export function fromSpace(space: ScaleSpace, value: number): number {
	switch (space.kind) {
		case 'linear':
			return value;
		case 'log':
			return Math.exp(value);
		case 'symlog':
			return Math.sign(value) * space.constant * Math.expm1(Math.abs(value));
	}
}

/**
 * `toSpace` in SQL, of a DOUBLE expression. On a log axis `value` must be
 * positive: DuckDB's LN raises an error at 0 and below, for the whole query.
 */
export function toSpaceSql(space: ScaleSpace, value: ExprNode): ExprNode {
	switch (space.kind) {
		case 'linear':
			return value;
		case 'log':
			return sql`LN(${value})` as ExprNode;
		case 'symlog':
			return sql`SIGN(${value}) * LN(1 + ABS(${value} / ${doubleSql(space.constant)}))` as ExprNode;
	}
}

/** Whether two scales have one space. */
export function sameSpace(a: ScaleSpace, b: ScaleSpace): boolean {
	if (a === b) return true;
	if (a.kind !== b.kind) return false;
	return a.kind !== 'symlog' || a.constant === (b as { constant: number }).constant;
}

/** A space as text, for a key. */
export function spaceKey(space: ScaleSpace): string {
	return space.kind === 'symlog' ? `symlog:${space.constant}` : space.kind;
}

/**
 * A finite number as exactly that DOUBLE. Written bare it is a DECIMAL to
 * DuckDB, and about one in twenty comes back a bit off when cast.
 */
export function doubleSql(value: number): ExprNode {
	return cast(literal(String(value)), 'DOUBLE') as ExprNode;
}
