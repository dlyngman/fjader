/**
 * Bidirectional conversion between FieldSpec (JSON) and FieldRef (runtime).
 *
 * resolveFieldSpec: spec → runtime (used by PlotFromSpec)
 * fieldRefToSpec:   runtime → spec (used by spec export)
 */

import {
	count,
	sum,
	avg,
	min,
	max,
	median,
	column,
	isColumnRef,
	isNode,
	sql,
	frameRows,
	frameRange,
	interval,
	preceding,
	following,
	currentRow
} from '@uwdata/mosaic-sql';
import { bin, isBinExpression, type AutoBinNode } from '$lib/sql/bin';
import { quantile, QUANTILE_FN } from '$lib/sql/quantile';
import { isRollingAvgExpression, type RollingAvgNode, type SmoothMode } from '$lib/sql/rolling-avg';
import type { FieldRef } from '$lib/types';
import type {
	FieldSpec,
	AggregateFieldSpec,
	BinFieldSpec,
	WindowFieldSpec,
	RawSqlFieldSpec,
	RangeBound,
	LabeledTipFieldSpec,
	TipFieldSpec
} from './types';

const AGG_PATTERN = /^(count|sum|avg|min|max|median)\(([^)]*)\)$/;

/** `"quantile(field, 0.25)"`: the field up to the last comma. */
const QUANTILE_PATTERN = /^quantile\(([^()]*),\s*([^(),]*)\)$/;

const AGG_FUNCTIONS = { count, sum, avg, min, max, median } as const;

/** Resolved field: a column name, expression node, or auto-bin node. */
export type ResolvedField = FieldRef | AutoBinNode;

/**
 * Resolve a FieldSpec from a JSON spec into a value that Fjader marks accept.
 *
 * - Plain string without parens → column name (pass through)
 * - `"count()"` / `"sum(field)"` / `"quantile(field, 0.25)"` → aggregate expression node
 * - `{ aggregate: "count" }` → same, object form
 * - `{ bin: "field", steps: 30 }` → AutoBinNode from $lib/sql/bin
 */
export function resolveFieldSpec(spec: FieldSpec): ResolvedField {
	// Numbers are constants (e.g. r=3), pass through unchanged
	if (typeof spec === 'number') return spec as unknown as ResolvedField;
	if (typeof spec === 'string') {
		const match = spec.match(AGG_PATTERN);
		if (match) {
			const fnName = match[1] as keyof typeof AGG_FUNCTIONS;
			const argStr = match[2].trim();
			return resolveAggregate(fnName, argStr || undefined);
		}
		const q = spec.match(QUANTILE_PATTERN);
		if (q) return resolveQuantile(q[1].trim(), q[2].trim() === '' ? undefined : Number(q[2]));
		// Plain column name
		return spec;
	}

	if (isAggregateFieldSpec(spec)) {
		return spec.aggregate === 'quantile'
			? resolveQuantile(spec.field, spec.p)
			: resolveAggregate(spec.aggregate, spec.field);
	}

	if (isBinFieldSpec(spec)) {
		return bin(spec.bin, {
			...(spec.steps != null && { steps: spec.steps }),
			...(spec.step != null && { step: spec.step }),
			...(spec.interval != null && { interval: spec.interval })
		} as Parameters<typeof bin>[1]);
	}

	if (isWindowFieldSpec(spec)) {
		return resolveWindowSpec(spec);
	}

	if (isRawSqlFieldSpec(spec)) {
		return rawSql(spec.sql) as unknown as ResolvedField;
	}

	// Fallback: treat as string
	return String(spec);
}

function resolveAggregate(fnName: keyof typeof AGG_FUNCTIONS, fieldName?: string): ResolvedField {
	const fn = AGG_FUNCTIONS[fnName];
	if (fnName === 'count') {
		return fieldName ? (fn as typeof count)(column(fieldName)) : (fn as typeof count)();
	}
	if (!fieldName) {
		throw new Error(`Aggregate "${fnName}" requires a field argument`);
	}
	return fn(column(fieldName));
}

function resolveQuantile(fieldName: string | undefined, p: number | undefined): ResolvedField {
	if (!fieldName) throw new Error('Aggregate "quantile" requires a field argument');
	return quantile(fieldName, p as number);
}

function isAggregateFieldSpec(spec: FieldSpec): spec is AggregateFieldSpec {
	return typeof spec === 'object' && 'aggregate' in spec;
}

function isBinFieldSpec(spec: FieldSpec): spec is BinFieldSpec {
	return typeof spec === 'object' && 'bin' in spec;
}

function isWindowFieldSpec(spec: FieldSpec): spec is WindowFieldSpec {
	return typeof spec === 'object' && 'window' in spec;
}

function isRawSqlFieldSpec(spec: FieldSpec): spec is RawSqlFieldSpec {
	return typeof spec === 'object' && 'sql' in spec;
}

/** Convert a raw SQL string into a Mosaic SQL expression node. */
function rawSql(str: string) {
	const strings = Object.assign([str], { raw: [str] }) as TemplateStringsArray;
	return sql(strings);
}

/**
 * Convert a frame boundary integer to a Mosaic frame boundary.
 * Negative = preceding(|n|), 0 = currentRow(), positive = following(n).
 */
function frameBoundary(n: number) {
	if (n < 0) return preceding(-n);
	if (n > 0) return following(n);
	return currentRow();
}

/** A window range's units, each as long as a fixed count of seconds, or a calendar count of months. */
const RANGE_SECONDS: Record<string, number> = {
	second: 1,
	minute: 60,
	hour: 3600,
	day: 86400,
	week: 604800
};
const RANGE_MONTHS: Record<string, number> = { month: 1, year: 12 };
const RANGE_UNITS = 'second, minute, hour, day, week, month, year';
/** A signed whole number and a unit, plural allowed: "-7 days", "+1 month", "3 hours". */
const DURATION = /^([+-]?)\s*(\d+)\s*([a-z]+)$/i;

/** A bound of a window's range: its frame node, and where it lies, to tell a start after its end. */
interface RangeFrameBound {
	node: ReturnType<typeof currentRow>;
	/** Signed: seconds or months from the current row, or ±Infinity unbounded. */
	at: number;
	/** What `at` counts; null for the current row and an unbounded bound, which compare with any. */
	family: 'seconds' | 'months' | null;
}

/**
 * One bound of `range` as a frame bound: a duration with a minus is
 * PRECEDING, without one FOLLOWING; 0 the current row; null unbounded (on
 * the side the bound is). Written as mosaic's interval(), never as SQL text.
 */
function rangeBound(bound: RangeBound, end: boolean): RangeFrameBound {
	if (bound === null) {
		return {
			node: end ? following(null) : preceding(null),
			at: end ? Infinity : -Infinity,
			family: null
		};
	}
	if (bound === 0) return { node: currentRow(), at: 0, family: null };
	if (typeof bound !== 'string') {
		throw new Error(
			`Window range bound ${JSON.stringify(bound)} is not a duration: write "-7 days" (back) or ` +
				`"7 days" (ahead), 0 for the current row, null for unbounded. For a count of rows, use frame.`
		);
	}
	const match = DURATION.exec(bound.trim());
	if (!match) {
		throw new Error(
			`Window range bound "${bound}" is not a duration: a whole number and a unit, signed, ` +
				`as "-7 days" or "3 hours". Units: ${RANGE_UNITS}.`
		);
	}
	const [, sign, digits, word] = match;
	const lower = word.toLowerCase();
	const unit = lower in RANGE_SECONDS || lower in RANGE_MONTHS ? lower : lower.replace(/s$/, '');
	const seconds = RANGE_SECONDS[unit];
	const months = RANGE_MONTHS[unit];
	if (seconds === undefined && months === undefined) {
		throw new Error(
			`Window range bound "${bound}" has an unknown unit "${word}": one of ${RANGE_UNITS}.`
		);
	}
	const steps = Number(digits);
	if (steps === 0) return { node: currentRow(), at: 0, family: null };
	// A week as seven days: one unit fewer for the database to know.
	const value = unit === 'week' ? interval('day', steps * 7) : interval(unit, steps);
	const back = sign === '-';
	return {
		node: back ? preceding(value) : following(value),
		at: (back ? -1 : 1) * steps * (seconds ?? months),
		family: seconds !== undefined ? 'seconds' : 'months'
	};
}

/**
 * A window's `range` as a RANGE frame. Refused with `frame` (one frame a
 * window), without `orderBy` (a range is over its values), and when it
 * starts after it ends, wherever that can be told: a month and some days of
 * the same sign cannot be, and are left to the database.
 */
function rangeFrame(spec: WindowFieldSpec) {
	const range = spec.range!;
	if (spec.frame) {
		throw new Error('A window takes one of frame (rows) and range (a span of time), not both.');
	}
	if (!spec.orderBy) {
		throw new Error('A window range needs orderBy: the date or timestamp column it spans.');
	}
	if (!Array.isArray(range) || range.length !== 2) {
		throw new Error(
			`Window range is [start, end], as ["-7 days", 0]; got ${JSON.stringify(range)}.`
		);
	}
	const start = rangeBound(range[0], false);
	const end = rangeBound(range[1], true);
	const comparable =
		start.family === null ||
		end.family === null ||
		start.family === end.family ||
		Math.sign(start.at) !== Math.sign(end.at);
	if (comparable && start.at > end.at) {
		throw new Error(`Window range ${JSON.stringify(range)} starts after it ends.`);
	}
	return frameRange([start.node, end.node]);
}

function resolveWindowSpec(spec: WindowFieldSpec): ResolvedField {
	const fnName = spec.window as keyof typeof AGG_FUNCTIONS;
	const fn = AGG_FUNCTIONS[fnName];
	if (!fn) throw new Error(`Unknown window aggregate: "${spec.window}"`);

	// Build the aggregate base
	let base;
	if (fnName === 'count') {
		base = spec.field ? (fn as typeof count)(column(spec.field)) : (fn as typeof count)();
	} else {
		if (!spec.field) throw new Error(`Window aggregate "${fnName}" requires a field`);
		base = fn(column(spec.field));
	}

	// Chain window clauses
	let windowed = base;
	if (spec.partitionBy) {
		windowed = windowed.partitionby(spec.partitionBy);
	}
	if (spec.orderBy) {
		windowed = windowed.orderby(spec.orderBy);
	}
	if (spec.range != null) {
		windowed = windowed.frame(rangeFrame(spec));
	} else if (spec.frame) {
		const [start, end] = spec.frame;
		windowed = windowed.frame(frameRows([frameBoundary(start), frameBoundary(end)]));
	}

	return windowed as unknown as ResolvedField;
}

// =============================================================================
// Runtime → Spec (inverse of resolveFieldSpec)
// =============================================================================

/** Known aggregate function names (same set as AGG_FUNCTIONS above). */
const AGG_NAMES = new Set(Object.keys(AGG_FUNCTIONS));

/**
 * Convert a RollingAvgNode to a WindowFieldSpec (or SQL string when fields are
 * expressions), folding optional window/mode overrides in.
 */
export function rollingAvgToSpec(
	node: RollingAvgNode,
	windowOverride?: number,
	modeOverride?: SmoothMode
): FieldSpec {
	const w = windowOverride ?? node.windowSize;
	const m = modeOverride ?? node.mode;
	if (
		typeof node.inner === 'string' &&
		typeof node.orderByField === 'string' &&
		(node.partitionByField == null || typeof node.partitionByField === 'string')
	) {
		const spec: WindowFieldSpec = {
			window: 'avg',
			field: node.inner,
			orderBy: node.orderByField,
			frame: m === 'trailing' ? [-w, 0] : m === 'leading' ? [0, w] : [-w, w]
		};
		if (typeof node.partitionByField === 'string') spec.partitionBy = node.partitionByField;
		return spec;
	}
	// As SQL: a bare string would be read back as a column's name.
	return { sql: node.resolve(w, m).toString() };
}

/** A column a spec can name: a plain column ref, of no table. */
function plainColumn(value: unknown): string | null {
	if (!isNode(value) || !isColumnRef(value)) return null;
	const ref = value as unknown as { table?: unknown; column: string };
	return ref.table ? null : ref.column;
}

/**
 * An aggregate as `{ aggregate, field }`, where that says all of it: one of
 * the spec's aggregates, of a plain column or of nothing (count), with no
 * DISTINCT, FILTER or order. Null for anything more, which only its SQL says.
 */
function plainAggregate(value: unknown): AggregateFieldSpec | null {
	if (!isNode(value)) return null;
	const node = value as {
		type?: string;
		name?: string;
		args?: unknown[];
		isDistinct?: boolean;
		filter?: unknown;
		order?: unknown[];
	};
	if (node.type !== 'AGGREGATE' || !node.name) return null;
	const aggregate = node.name.toLowerCase() as AggregateFieldSpec['aggregate'];
	const args = node.args ?? [];
	if (node.isDistinct || node.filter || (node.order?.length ?? 0) > 0) return null;
	if (node.name.toLowerCase() === QUANTILE_FN) {
		const field = plainColumn(args[0]);
		const p = (args[1] as { value?: unknown } | undefined)?.value;
		// What quantile() makes, and no other: DuckDB takes a negative p too, which import refuses.
		const ours = args.length === 2 && typeof p === 'number' && p >= 0 && p <= 1;
		return field != null && ours ? { aggregate: 'quantile', field, p } : null;
	}
	if (!AGG_NAMES.has(aggregate)) return null;
	if (args.length === 0) return aggregate === 'count' ? { aggregate } : null;
	if (args.length !== 1) return null;
	const field = plainColumn(args[0]);
	return field == null ? null : { aggregate, field };
}

/**
 * An expression as a spec, read back as the same SQL (`resolveFieldSpec`):
 * a plain column by its name, a plain aggregate as `{ aggregate, field }`,
 * anything else as `{ sql }`. Never a bare string of SQL: a string is a
 * column's name.
 */
function exprToSpec(value: unknown): string | AggregateFieldSpec | RawSqlFieldSpec {
	return plainColumn(value) ?? plainAggregate(value) ?? { sql: String(value) };
}

/**
 * Convert a runtime FieldRef (or AutoBinNode / RollingAvgNode) back to a FieldSpec for JSON export.
 *
 * - string → pass through (column name)
 * - number → pass through (constant)
 * - RollingAvgNode → WindowFieldSpec (or `{ sql }`)
 * - AutoBinNode → { bin, steps?, step?, interval? }
 * - a plain aggregate → "count()" / "sum(field)" shorthand, or
 *   `{ aggregate, field }` where the column's name would not parse back
 * - any other ExprNode → `{ sql }`
 */
export function fieldRefToSpec(value: unknown): FieldSpec | null {
	if (value == null) return null;
	if (typeof value === 'string') return value;
	if (typeof value === 'number') return value as unknown as FieldSpec;
	if (typeof value === 'function') return null; // can't serialize functions

	if (isRollingAvgExpression(value)) {
		return rollingAvgToSpec(value);
	}

	// AutoBinNode → { bin, steps?, step?, interval? }
	if (isBinExpression(value)) {
		const fieldName = typeof value.field === 'string' ? value.field : String(value.field);
		const spec: BinFieldSpec = { bin: fieldName };
		const { steps, step, interval: unit } = value.options;
		if (steps != null) spec.steps = steps;
		if (step != null) spec.step = step;
		if (unit != null) spec.interval = unit;
		return spec;
	}

	if (isNode(value)) {
		const spec = exprToSpec(value);
		// The shorthand, where the importer's pattern reads the name back whole.
		if (typeof spec === 'object' && 'aggregate' in spec) {
			const field = spec.field ?? '';
			if (SHORTHAND_FIELD.test(field)) {
				const p = spec.p === undefined ? '' : `, ${spec.p}`;
				return `${spec.aggregate}(${field}${p})`;
			}
		}
		return spec;
	}

	return null;
}

/** A column name the `"sum(name)"` shorthand carries: AGG_PATTERN reads it back, trimmed. */
const SHORTHAND_FIELD = /^(?:[^()\s](?:[^()]*[^()\s])?)?$/;

/**
 * A mark's tip entry as a spec: a field or `'*'` as it is, an expression as
 * `exprToSpec` writes it (never the shorthand: in a tip a string is a field),
 * a labelled entry with its value so.
 */
export function tipToSpec(entry: unknown): TipFieldSpec | null {
	if (typeof entry === 'string') return entry;
	if (entry == null || typeof entry !== 'object') return null;
	if (!isNode(entry) && 'value' in entry && 'label' in entry) {
		const { value, label } = entry as { value: unknown; label: string };
		return { value: typeof value === 'string' ? value : exprToSpec(value), label };
	}
	return isNode(entry) ? exprToSpec(entry) : null;
}

/** A spec's tip entry as a mark takes it: the inverse of `tipToSpec`. */
export function resolveTipSpec(entry: TipFieldSpec): unknown {
	if (typeof entry !== 'object' || entry === null) return entry;
	if ('value' in entry && 'label' in entry) {
		const { value, label } = entry as LabeledTipFieldSpec;
		return { value: typeof value === 'string' ? value : resolveFieldSpec(value), label };
	}
	return resolveFieldSpec(entry as FieldSpec);
}
