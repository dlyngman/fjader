import type { ValueFormat } from './LinearScaleState.svelte';

/**
 * The two rows a time axis is written in: the tick (`Feb`, `14`, `08:00`), and
 * the period it is in (`2024`, `Mar 2024`, `Mar 5, 2024`), said under the first
 * tick in it. All in UTC, as the ticks are.
 */

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** The specifiers of the two rows; no second where the first says it all. */
export interface RowFormat {
	readonly first: string;
	readonly second: string | null;
}

const FULL_DATE = '%b %-d, %Y';
const YEARS: RowFormat = { first: '%Y', second: null };
const MONTHS: RowFormat = { first: '%b', second: '%Y' };
const DAYS: RowFormat = { first: '%-d', second: '%b %Y' };
const MINUTES: RowFormat = { first: '%H:%M', second: FULL_DATE };
const SECONDS: RowFormat = { first: '%H:%M:%S', second: FULL_DATE };
const FRACTIONS: RowFormat = { first: '%H:%M:%S.%L', second: FULL_DATE };

/** The rows for ticks `step` ms apart: a month is 28 days at the least, a year 365. */
export function rowsForStep(step: number): RowFormat {
	if (step >= 365 * DAY) return YEARS;
	if (step >= 28 * DAY) return MONTHS;
	if (step >= DAY) return DAYS;
	if (step >= MINUTE) return MINUTES;
	return step >= SECOND ? SECONDS : FRACTIONS;
}

/** An author's two rows (`"%b\n%Y"`); null for a specifier of one. */
export function rowsOfSpecifier(specifier: string): RowFormat | null {
	const at = specifier.indexOf('\n');
	if (at < 0) return null;
	return { first: specifier.slice(0, at), second: specifier.slice(at + 1) };
}

/** What two rows and the title take of the bottom margin, and two rows alone, in CSS px. */
const ROOM_WITH_TITLE = 47;
const ROOM = 35;

/**
 * Whether an x time axis is written in two rows. Unless `rows` is 1, or its
 * format is its author's and has one: a function, or a specifier with no `\n`.
 * Nor by default where the bottom margin (`margin`) is too small for them, as
 * one given for a single row is; `rows` 2 draws them there too.
 */
export function hasDateRows(axis: {
	rows: 1 | 2 | undefined;
	format: ValueFormat | null;
	/** Null: the chart makes room itself. */
	margin: number | null;
	titled: boolean;
}): boolean {
	const { rows, format, margin, titled } = axis;
	if (rows === 1) return false;
	if (format !== null && (typeof format === 'function' || !rowsOfSpecifier(format))) return false;
	return rows === 2 || margin === null || margin >= (titled ? ROOM_WITH_TITLE : ROOM);
}
