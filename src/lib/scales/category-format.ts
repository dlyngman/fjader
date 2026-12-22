import { categoryLabel } from '$lib/query-engine/categorical-identity';
import { formatInstant, formatTimeOfDay, utcFormatter } from './format-date';
import type { ValueFormat } from './LinearScaleState.svelte';

/**
 * How a value of a type that is a date or a time reaches JS: an instant as
 * milliseconds since 1970, a time of day as microseconds since midnight. Null
 * for every other type, whose values are text or numbers as they are.
 */
function temporalKind(type: string | null): 'instant' | 'time' | null {
	if (type === null) return null;
	if (type === 'DATE' || type.startsWith('TIMESTAMP')) return 'instant';
	return type === 'TIME' || type === 'TIME WITH TIME ZONE' ? 'time' : null;
}

/** Whether a column of `type` holds dates or times. */
export function isTemporalType(type: string | null | undefined): type is string {
	return temporalKind(type ?? null) !== null;
}

type Formatter = (value: unknown) => string;

/** Every other type's, whatever its format: a category reads as itself. */
const plain: Formatter = (value) => String(categoryLabel(value));

const byText = new Map<string, Formatter>();
const byFunction = new WeakMap<Formatter, Map<string, Formatter>>();

/**
 * What writes a category of a column of `type` (FieldIdentity.type) for a
 * reader: axis and facet labels, legend entries, the crosshair and tooltips.
 *
 * A date or a time in the axis's `format` where it has one: a d3 time
 * specifier, or a function, handed a Date as on a time axis. Else in full, in
 * UTC, with no detail left out. NULL and an Other bucket (whose value is its
 * label) are no dates, and never reach a format.
 *
 * The same function for the same type and format, so a holder of labels made
 * with it can tell by it whether they still hold.
 */
export function categoryFormatter(
	type: string | null,
	format: ValueFormat | null = null
): Formatter {
	const kind = temporalKind(type);
	if (kind === null) return plain;
	let made: Map<string, Formatter> = byText;
	let key = `${kind} ${format ?? ''}`;
	if (typeof format === 'function') {
		made = byFunction.get(format) ?? new Map();
		byFunction.set(format, made);
		key = kind;
	}
	let formatter = made.get(key);
	if (!formatter) made.set(key, (formatter = make(kind, format)));
	return formatter;
}

function make(kind: 'instant' | 'time', format: ValueFormat | null): Formatter {
	const inFull = kind === 'time' ? formatTimeOfDay : formatInstant;
	const ownFormat = typeof format === 'string' && format ? utcFormatter(format) : format || null;
	return (value) => {
		// A Date from an engine that reads one as that.
		const at = value instanceof Date ? value.getTime() : value;
		if (typeof at !== 'number') return plain(value);
		if (!ownFormat) return inFull(at);
		return String((ownFormat as Formatter)(new Date(kind === 'time' ? at / 1000 : at)));
	};
}
