import { categoryLabel } from '$lib/query-engine/categorical-identity';
import { formatInstant, formatTimeOfDay, utcFormatter } from './format-date';
import type { ValueFormat } from './LinearScaleState.svelte';
import { pointFormat } from './point-format';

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

/** A category as itself: with no format, or one that cannot write it. */
const plain: Formatter = (value) => String(categoryLabel(value));

const byText = new Map<string, Formatter>();
const byFunction = new WeakMap<Formatter, Map<string, Formatter>>();

/**
 * What writes a category of a column of `type` (FieldIdentity.type) for a
 * reader: axis and facet labels, legend entries, the crosshair and tooltips.
 *
 * In the axis's `format` where it has one. A string is a d3 specifier: of
 * time for a date or a time, of numbers for a number; text has none, and reads
 * as itself. A function is handed the value, a date or a time as a Date, as on
 * a time axis. A format that cannot write the value (`%b %d` once the axis's
 * column is a number) leaves it as it is, and says so once.
 *
 * With no format a date or a time is written in full, in UTC, with no detail
 * left out, and anything else as itself. So is every value while the type is
 * not known: a format could be handed a date as a number. NULL never reaches a
 * format; nor should an Other bucket, which only its id tells from a category
 * of that name (BandScaleState.formatCategory).
 *
 * The same function for the same type and format, so a holder of labels made
 * with it can tell by it whether they still hold.
 */
export function categoryFormatter(
	type: string | null,
	format: ValueFormat | null = null
): Formatter {
	const kind = temporalKind(type) ?? 'value';
	if (type === null || (kind === 'value' && !format)) return plain;
	let made: Map<string, Formatter> = byText;
	let key = `${kind} ${format ?? ''}`;
	if (typeof format === 'function') {
		made = byFunction.get(format) ?? new Map();
		byFunction.set(format, made);
		key = kind;
	}
	let formatter = made.get(key);
	if (!formatter) {
		formatter = kind === 'value' ? ofValues(format!) : ofInstants(kind, format);
		made.set(key, formatter);
	}
	return formatter;
}

function ofInstants(kind: 'instant' | 'time', format: ValueFormat | null): Formatter {
	const inFull = kind === 'time' ? formatTimeOfDay : formatInstant;
	const ownFormat = typeof format === 'string' && format ? utcFormatter(format) : format || null;
	const written = ownFormat && guarded(ownFormat as Formatter, format!);
	return (value) => {
		// A Date from an engine that reads one as that.
		const at = value instanceof Date ? value.getTime() : value;
		if (typeof at !== 'number') return plain(value);
		if (!written) return inFull(at);
		return written(new Date(kind === 'time' ? at / 1000 : at)) ?? inFull(at);
	};
}

function ofValues(format: ValueFormat): Formatter {
	if (typeof format === 'function') {
		const written = guarded(format, format);
		return (value) => (value === null ? null : written(value)) ?? plain(value);
	}
	// Compiled as a number is written: a specifier d3 refuses throws there.
	const written = guarded((value) => pointFormat(format)(value as number), format);
	return (value) =>
		(typeof value === 'number' || typeof value === 'bigint' ? written(Number(value)) : null) ??
		plain(value);
}

/** `write`, or null where it throws: a label must not take the chart down. Warns the first time. */
function guarded(write: Formatter, format: ValueFormat): (value: unknown) => string | null {
	let warned = false;
	return (value) => {
		try {
			return String(write(value));
		} catch (error) {
			if (!warned) {
				warned = true;
				const which = typeof format === 'string' ? `"${format}"` : 'function';
				console.warn(
					`fjader: the tickFormat ${which} cannot write the category ${String(value)}, ` +
						`which is shown as it is.`,
					error
				);
			}
			return null;
		}
	};
}
