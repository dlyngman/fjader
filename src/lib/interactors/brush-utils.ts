import type { ExprNode } from '@uwdata/mosaic-sql';
import { column, isBetween, sql } from '@uwdata/mosaic-sql';
import { f32AtLeast, f32AtMost, realLiteral } from '$lib/query-engine/mask-clauses';

export const EPS_RELATIVE = 1e-10;
export const EPS_ABSOLUTE = 1e-12;
export const DRAG_THRESHOLD = 3;
export const WHEEL_SENSITIVITY = 0.001;

export function closeTo(a: number | null | undefined, b: number | null | undefined): boolean {
	if (a === b) return true;
	if (a == null || b == null) return false;

	const diff = Math.abs(a - b);

	const scale = Math.max(Math.abs(a), Math.abs(b));
	if (scale > 0) {
		return diff < EPS_RELATIVE * scale;
	}

	return diff < EPS_ABSOLUTE;
}

/**
 * Space-held pan mode for brushes, wired to <svelte:window> keydown, keyup and
 * blur. Each change calls `reroutePress` (the chart's), so a press already
 * under way switches between panning and brushing where the pointer is now:
 * with three-finger drag on a trackpad, one press can last seconds after the
 * fingers lift. Key repeats while Space is held change nothing. Blur ends pan
 * mode: a Space released while the window is unfocused sends no keyup.
 */
export function createPanModeHandlers(
	setActive: (active: boolean) => void,
	reroutePress: () => void
): {
	handleKeyDown: (event: KeyboardEvent) => void;
	handleKeyUp: (event: KeyboardEvent) => void;
	handleBlur: () => void;
} {
	let active = false;

	const set = (next: boolean) => {
		if (next === active) return;
		active = next;
		setActive(next);
		reroutePress();
	};

	const handleKeyDown = (event: KeyboardEvent) => {
		if (event.code === 'Space') set(true);
	};

	const handleKeyUp = (event: KeyboardEvent) => {
		if (event.code === 'Space') set(false);
	};

	return { handleKeyDown, handleKeyUp, handleBlur: () => set(false) };
}

/** The parts of a brush overlay a press can land on, from its `data-brush-handle`. */
export type BrushHandle = 'move' | 'left' | 'right' | 'top' | 'bottom' | 'nw' | 'ne' | 'sw' | 'se';

/**
 * The brush handle under a press, read from the overlay's DOM: its element's
 * `data-brush-handle`, and the `data-brush-owner` of its overlay (a parallel
 * axis's column), or null when the press is not on a brush.
 */
export function brushHandleAt(
	target: Element | null
): { handle: BrushHandle; owner: string | null } | null {
	const el = target?.closest?.('[data-brush-handle]');
	if (!el) return null;
	return {
		handle: el.getAttribute('data-brush-handle') as BrushHandle,
		owner: el.closest('[data-brush-owner]')?.getAttribute('data-brush-owner') ?? null
	};
}

export function scaleBrushExtent1D(
	min: number,
	max: number,
	scaleFactor: number
): [number, number] {
	const center = (min + max) / 2;
	const size = max - min;
	const newSize = size * scaleFactor;
	return [center - newSize / 2, center + newSize / 2];
}

export function scaleBrushExtent2D(
	xMin: number,
	xMax: number,
	yMin: number,
	yMax: number,
	scaleFactor: number
): { x: [number, number]; y: [number, number] } {
	const [newXMin, newXMax] = scaleBrushExtent1D(xMin, xMax, scaleFactor);
	const [newYMin, newYMax] = scaleBrushExtent1D(yMin, yMax, scaleFactor);
	return {
		x: [newXMin, newXMax],
		y: [newYMin, newYMax]
	};
}

export function buildColumnRef(
	field: string | ExprNode | null,
	scaleState: { originSeconds?: number | null } | null
): ExprNode | null {
	if (!field) return null;
	// A time scale with an origin: the column as offsets from it, in the
	// scale's own units (seconds), EXACTLY: a DOUBLE from the instant's
	// integer microseconds. An f32 of them steps by 32 s ten years from the
	// origin, and a brush would select on that grid while the marks are drawn
	// at their exact positions. What bins it (a preagg table's brush
	// dimension) bins this; a range of it is asked of the column itself
	// (intervalPredicate, through `timeRefs`).
	const origin = scaleState?.originSeconds;
	if (origin != null) {
		const expr = typeof field === 'string' ? column(field) : field;
		const originMicros = BigInt(Math.round(origin * 1e6));
		const offset = sql`CAST(epoch_us(${expr}) - ${raw(String(originMicros))} AS DOUBLE) / 1000000`;
		timeRefs.set(offset, { expr: expr as ExprNode, originMicros });
		return offset;
	}
	return typeof field === 'string' ? column(field) : field;
}

/** The time axis offsets this module made: each one's column and its origin, for a range asked of the column. */
const timeRefs = new WeakMap<object, { expr: ExprNode; originMicros: bigint }>();

/**
 * The least whole number of microseconds that, as seconds in a double, is at
 * least `seconds`, and the greatest that is at most: the bounds a range of
 * the DOUBLE offset (buildColumnRef) has in microseconds. Not `ceil(s * 1e6)`
 * alone: the product rounds, and 12.38 s times a million is a hair under
 * 12,380,000, which would leave out the row at exactly 12.38 s.
 *
 * Past 2^53 µs (about 285 years from the origin) a double holds no odd
 * integer, so `m + 1` is `m` and the steps would never end. The product is
 * taken as it is there: the DOUBLE offset cannot tell microseconds apart either.
 */
function microsAtLeast(seconds: number): number {
	let m = Math.ceil(seconds * 1e6);
	if (!Number.isSafeInteger(m)) return m;
	while (Number.isSafeInteger(m - 1) && (m - 1) / 1e6 >= seconds) m--;
	while (Number.isSafeInteger(m + 1) && m / 1e6 < seconds) m++;
	return m;
}
function microsAtMost(seconds: number): number {
	let m = Math.floor(seconds * 1e6);
	if (!Number.isSafeInteger(m)) return m;
	while (Number.isSafeInteger(m + 1) && (m + 1) / 1e6 <= seconds) m++;
	while (Number.isSafeInteger(m - 1) && m / 1e6 > seconds) m--;
	return m;
}

/**
 * A brush's predicate on a time axis: the rows whose instant is in
 * [min, max] seconds from the origin, both ends included, exactly.
 *
 * Asked of the COLUMN against timestamp bounds, not of its offset: no
 * function runs a row, and the database may use the column's statistics
 * (timings: docs/duckdb-upgrade.md).
 *
 * The bounds are whole microseconds, rounded inwards. A column WITH TIME
 * ZONE is compared by its microseconds: beside a plain TIMESTAMP bound it
 * would be read in the session's zone. `typeof` is known when the query is
 * planned, so the CASE folds to its one branch, as in intervalPredicate.
 */
function timeIntervalPredicate(
	time: { expr: ExprNode; originMicros: bigint },
	min: number,
	max: number
): ExprNode {
	const lo = time.originMicros + BigInt(microsAtLeast(min));
	const hi = time.originMicros + BigInt(microsAtMost(max));
	const col = time.expr;
	return sql`CASE WHEN typeof(${col}) = 'TIMESTAMP WITH TIME ZONE' THEN epoch_us(${col}) BETWEEN ${raw(String(lo))} AND ${raw(String(hi))} ELSE ${col} BETWEEN make_timestamp(${raw(String(lo))}) AND make_timestamp(${raw(String(hi))}) END`;
}

const raw = (text: string): ExprNode => sql([text] as unknown as TemplateStringsArray) as ExprNode;

/**
 * A brush's predicate: the rows whose `ref` is in [min, max], both ends
 * included, whatever the column's type.
 *
 * ONE RULE: the bounds are brought to the column's type, rounded inwards, and
 * the column is never cast. `ref BETWEEN min AND max` alone leaves that to the
 * database, which gets it wrong for a REAL column and slow for an integer one.
 *
 * - A REAL (FLOAT4) column. The database compares at the column's type, so it
 *   converts each bound to an f32, and not to one inside the interval: to the
 *   nearest at best (which lies outside half the time), and DuckDB 1.3 and
 *   1.4's conversion of a decimal literal lands a further step off for about
 *   one many-digit literal in twelve. A row holding exactly that f32 then
 *   passes the query, while the GPU's mask, whose bounds are rounded INWARDS
 *   (mask-clauses.ts), leaves it out: filtered in and dimmed out. Seen as a
 *   test failing about once in a thousand runs. So the bounds are rounded
 *   inwards here too, with the mask's own functions, and written as exact f32
 *   constants (`realLiteral`): for a value that is an f32, `value >= min` and
 *   `value >= f32AtLeast(min)` say the same.
 * - An integer column. The database casts the COLUMN to the literal's DECIMAL
 *   type on every row, wider and slower the more digits the bound has. For an
 *   integer, `value >= min` and `value >= ceil(min)` say the same, and against
 *   integer literals the column is compared as it is: 2 to 6 times faster
 *   (native DuckDB 1.4.4, 10M rows: 45 to 110 ms against 15 to 25). Exact for
 *   every width, since nothing is cast, and for integers below 2^24 the rows
 *   the mask passes. An unsigned column takes a lower bound of at least 0: a
 *   negative literal makes DuckDB widen it to a signed type per row, and a
 *   UHUGEINT past 2^63 then fails to convert.
 * - Every other type (DOUBLE, DECIMAL) keeps the comparison it had, text for
 *   text: an inward-rounded bound would drop rows that belong inside.
 *
 * The column's type is the database's to know, since one clause filters every
 * table of its selection, so the database chooses:
 *
 *   CASE WHEN typeof(ref) = 'FLOAT' THEN ref BETWEEN <f32 at least min> AND <f32 at most max>
 *        WHEN typeof(ref) IN (<signed integers>) THEN ref BETWEEN ceil(min) AND floor(max)
 *        WHEN typeof(ref) IN (<unsigned integers>) THEN ref BETWEEN max(ceil(min), 0) AND floor(max)
 *        ELSE ref BETWEEN min AND max END
 *
 * `typeof` of a column is known when the query is planned: DuckDB folds the
 * CASE to the branch that applies, and the filter it runs is the plain
 * two-sided comparison on the column, pushed into the scan. Checked in
 * DuckDB-WASM by `/test/query-load?bounds=1` (docs/measuring.md).
 *
 * A time axis's offsets (buildColumnRef) are asked of their column, exactly:
 * timeIntervalPredicate.
 */
export function intervalPredicate(ref: ExprNode, min: number, max: number): ExprNode {
	const plain = isBetween(ref, [min, max]) as ExprNode;
	if (!Number.isFinite(min) || !Number.isFinite(max)) return plain;
	const time = timeRefs.get(ref);
	if (time) return timeIntervalPredicate(time, min, max);
	const real = sql`${ref} BETWEEN ${raw(realLiteral(f32AtLeast(min)))} AND ${raw(realLiteral(f32AtMost(max)))}`;

	const lo = Math.ceil(min);
	const hi = Math.floor(max);
	// Past this a number prints with an exponent, which is no integer literal;
	// no integer type but HUGEINT reaches it, and that one keeps the plain form.
	if (Math.abs(lo) >= INTEGER_LITERAL_LIMIT || Math.abs(hi) >= INTEGER_LITERAL_LIMIT) {
		return sql`CASE WHEN typeof(${ref}) = 'FLOAT' THEN ${real} ELSE ${plain} END`;
	}
	if (lo > hi) {
		// No integer inside. Said the same for every integer type, and before
		// the split below: [-0.5, -0.2] rounds to [-0, -1], whose lower bound is
		// not below zero, and `BETWEEN 0 AND -1` would hand an unsigned column a
		// negative literal. A bare WHERE folds that to no rows; beside an OR (a
		// padded preagg table's read) or as a value (a mask the database
		// computes) each row is compared, and a UHUGEINT past 2^63 fails.
		return sql`CASE WHEN typeof(${ref}) = 'FLOAT' THEN ${real} WHEN typeof(${ref}) IN (${raw(SIGNED)}, ${raw(UNSIGNED)}) THEN ${ref} BETWEEN 1 AND 0 ELSE ${plain} END`;
	}
	// From here lo <= hi, so a lower bound of at least 0 means an upper one
	// too: the shared branch below never holds a negative literal.
	// String(-0) is '0': a bound just below zero rounds to it.
	const signed = sql`${ref} BETWEEN ${raw(String(lo))} AND ${raw(String(hi))}`;
	if (lo >= 0) {
		return sql`CASE WHEN typeof(${ref}) = 'FLOAT' THEN ${real} WHEN typeof(${ref}) IN (${raw(SIGNED)}, ${raw(UNSIGNED)}) THEN ${signed} ELSE ${plain} END`;
	}
	// No unsigned value is below zero: the same rows from 0, or none at all.
	const unsigned =
		hi < 0 ? sql`${ref} BETWEEN 1 AND 0` : sql`${ref} BETWEEN 0 AND ${raw(String(hi))}`;
	return sql`CASE WHEN typeof(${ref}) = 'FLOAT' THEN ${real} WHEN typeof(${ref}) IN (${raw(SIGNED)}) THEN ${signed} WHEN typeof(${ref}) IN (${raw(UNSIGNED)}) THEN ${unsigned} ELSE ${plain} END`;
}

/** DuckDB's integer types, as `typeof` names them. */
const SIGNED = "'TINYINT', 'SMALLINT', 'INTEGER', 'BIGINT', 'HUGEINT'";
const UNSIGNED = "'UTINYINT', 'USMALLINT', 'UINTEGER', 'UBIGINT', 'UHUGEINT'";
/** From here `String(number)` has an exponent. */
const INTEGER_LITERAL_LIMIT = 1e21;

export function isDragging(
	startX: number,
	currentX: number,
	startY: number = 0,
	currentY: number = 0
): boolean {
	const dx = Math.abs(currentX - startX);
	const dy = Math.abs(currentY - startY);
	return dx > DRAG_THRESHOLD || dy > DRAG_THRESHOLD;
}
