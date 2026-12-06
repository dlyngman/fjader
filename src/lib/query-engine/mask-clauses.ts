import type { Clause } from './CrossfilterSelection.svelte';

/**
 * Which of a selection's clauses the GPU can evaluate over a table's resident
 * rows, and with what numbers: an interval on a numeric column, as a brush
 * writes it. A row passes when `lo <= value <= hi`, both ends included, as
 * SQL's BETWEEN.
 *
 * AGREEMENT WITH THE DATABASE. The GPU holds each value as an f32 and
 * compares it with f32 bounds; the bounds are rounded INWARDS (`lo` up, `hi`
 * down, to the nearest f32), so for a value that is itself an f32 `value >=
 * lo` says what it says of the brush's doubles. The brush's own SQL
 * (`intervalPredicate`, interactors/brush-utils.ts) rounds the same way for a
 * REAL column, with these functions, and compares every other type at its
 * own. So the two agree exactly for a REAL column and for integers below
 * 2^24. A DOUBLE (or a larger integer) is rounded on its way to the GPU, and
 * a row within one f32 step of a brush edge can land on the other side.
 */
export interface MaskInterval {
	/** Names the interval within its mask: the clause's source, and its axis for a 2D brush. */
	readonly id: string;
	/** The column brushed: a column of the table, by name. */
	readonly column: string;
	/** The bounds as the GPU compares them: f32, rounded inwards. */
	readonly lo: number;
	readonly hi: number;
}

const predicates = new WeakMap<Clause, string>();

/**
 * A clause's predicate as SQL, for a mask the database computes. Kept by the
 * clause: every mark under it asks, on every change, and an expression is
 * turned into text once.
 */
export function predicateSql(clause: Clause): string {
	let sql = predicates.get(clause);
	if (sql === undefined) {
		sql = String(clause.predicate);
		predicates.set(clause, sql);
	}
	return sql;
}

const scratch = new Float32Array(1);
const scratchBits = new Uint32Array(scratch.buffer);

/** The f32 next to `value`, away from zero (`up`) or towards it, by its bits. */
function stepF32(value: number, up: boolean): number {
	if (value === 0) {
		scratchBits[0] = up ? 0x00000001 : 0x80000001;
		return scratch[0];
	}
	scratch[0] = value;
	// Larger bits are a larger magnitude: up for a positive, down for a negative.
	scratchBits[0] += up === value > 0 ? 1 : -1;
	return scratch[0];
}

/**
 * An f32 as a REAL constant in SQL, exactly: read from text, which DuckDB
 * parses as a float is parsed. NOT `CAST(<number> AS REAL)`: the number is a
 * DECIMAL literal there, and DuckDB 1.4's conversion of a DECIMAL to REAL is
 * a step off the nearest f32 for about one many-digit literal in twelve
 * (0.699999988079071, which IS an f32, becomes 0.70000005).
 */
export function realLiteral(value: number): string {
	return `CAST('${value}' AS REAL)`;
}

/** The smallest f32 that is not below `value`. */
export function f32AtLeast(value: number): number {
	const near = Math.fround(value);
	return near >= value || Number.isNaN(near) ? near : stepF32(near, true);
}

/** The largest f32 that is not above `value`. */
export function f32AtMost(value: number): number {
	const near = Math.fround(value);
	return near <= value || Number.isNaN(near) ? near : stepF32(near, false);
}

const isBound = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isPair = (values: unknown): values is [number, number] =>
	Array.isArray(values) && values.length === 2 && isBound(values[0]) && isBound(values[1]);

/**
 * Whether the GPU can evaluate `clause`: an interval (`maskIntervals` would
 * not be null), or a set of ONE field's categories whose ids the mask can
 * test. Allocates nothing for an interval: asked of every clause on every
 * brush move.
 *
 * `hasIds(key, values)` says whether a category clause can be a set of ids
 * over the mark's table: the field has identity there, and every selected
 * value has an id. Without it, or when it says no (a field of another table,
 * a dim not registered, a synthetic Other bucket), the clause is the
 * database's. A toggle over several fields writes no `categorical` and is the
 * database's too.
 */
export function isMaskable(
	clause: Clause,
	isNumeric: (column: string) => boolean,
	hasIds?: (key: string, values: ReadonlySet<unknown>) => boolean
): boolean {
	const categorical = clause.categorical;
	if (categorical) return !!hasIds?.(categorical.key, categorical.values);
	const schema = clause.schema;
	if (!schema || schema.kind !== 'range') return false;
	if ('xColumn' in schema || 'yColumn' in schema) {
		return (
			typeof schema.xColumn === 'string' &&
			typeof schema.yColumn === 'string' &&
			isPair(schema.xValues) &&
			isPair(schema.yValues) &&
			isNumeric(schema.xColumn) &&
			isNumeric(schema.yColumn)
		);
	}
	return typeof schema.column === 'string' && isPair(schema.values) && isNumeric(schema.column);
}

function interval(id: string, column: unknown, values: unknown): MaskInterval | null {
	if (typeof column !== 'string' || !Array.isArray(values) || values.length !== 2) return null;
	const [lo, hi] = values;
	if (typeof lo !== 'number' || typeof hi !== 'number') return null;
	if (!Number.isFinite(lo) || !Number.isFinite(hi)) return null;
	return { id, column, lo: f32AtLeast(lo), hi: f32AtMost(hi) };
}

/**
 * The intervals a clause is, or null when the GPU cannot evaluate it (it is
 * then the database's: the mark is a query result).
 *
 * - A 1D brush: `schema.kind === 'range'` with a `column` and two `values`.
 * - A 2D brush: the same kind with `xColumn`/`xValues` and `yColumn`/
 *   `yValues`: two intervals, both of which a row must pass.
 * - `isNumeric` says whether a column is a number in the mark's table: a time
 *   column is compared in SQL at an origin the GPU does not hold, a name that
 *   is not a column (an expression's text) has nothing resident.
 * - Anything else (a category set, a bin, a hand-written predicate): null.
 */
export function maskIntervals(
	sourceId: string,
	clause: Clause,
	isNumeric: (column: string) => boolean
): MaskInterval[] | null {
	const schema = clause.schema;
	if (!schema || schema.kind !== 'range' || clause.categorical) return null;
	const out: MaskInterval[] = [];
	if ('xColumn' in schema || 'yColumn' in schema) {
		const x = interval(`${sourceId}/x`, schema.xColumn, schema.xValues);
		const y = interval(`${sourceId}/y`, schema.yColumn, schema.yValues);
		if (!x || !y) return null;
		out.push(x, y);
	} else {
		const one = interval(sourceId, schema.column, schema.values);
		if (!one) return null;
		out.push(one);
	}
	for (const { column } of out) if (!isNumeric(column)) return null;
	return out;
}

/** A column of the table, quoted for SQL. */
const quoted = (column: string): string => `"${column.replace(/"/g, '""')}"`;

/**
 * An interval as SQL that passes exactly the rows the GPU's mask does: the
 * column as the GPU holds it (REAL), against the interval's f32 bounds as
 * exact REAL constants (`realLiteral`), and
 * no NaN (DuckDB orders NaN above every number; the GPU passes none). A NULL
 * passes neither. For a DOUBLE column the database's own `BETWEEN` can differ
 * from the mask by a row within one f32 step of an edge; this cannot.
 */
export function f32IntervalSql(interval: MaskInterval): string {
	const value = `CAST(${quoted(interval.column)} AS REAL)`;
	return (
		`NOT isnan(${value}) AND ${value} >= ${realLiteral(interval.lo)}` +
		` AND ${value} <= ${realLiteral(interval.hi)}`
	);
}

/**
 * A clause as SQL that selects the rows a mark's mask passes for it: an
 * interval the GPU evaluates as the GPU does (f32IntervalSql, both axes of a
 * 2D brush); a set of categories (ids on the GPU, values in SQL: the same
 * rows) and a clause the database evaluates as its own predicate. For a
 * lookup that must find what a masked mark draws (a hover's).
 */
export function maskedClauseSql(
	clause: Clause,
	isNumeric: (column: string) => boolean,
	hasIds?: (key: string, values: ReadonlySet<unknown>) => boolean
): string {
	if (clause.categorical || !isMaskable(clause, isNumeric, hasIds)) return predicateSql(clause);
	const intervals = maskIntervals('', clause, isNumeric);
	if (!intervals) return predicateSql(clause);
	return intervals.map(f32IntervalSql).join(' AND ');
}
