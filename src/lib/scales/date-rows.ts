import type { ValueFormat } from './LinearScaleState.svelte';

/**
 * The two rows a time axis is written in: the tick (`Feb`, `14`, `08:00`), and
 * under it the period it is in, said once (`2024`, `Mar 2024`, `Mar 5, 2024`).
 * All in UTC, as the ticks are.
 */

/** What the second row says once for. */
export type PeriodUnit = 'year' | 'quarter' | 'month' | 'day' | 'hour' | 'minute' | 'second';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** How ticks some way apart are written: each row's specifier, and the second's period. */
export interface RowFormat {
	readonly first: string;
	readonly second: string;
	/** Null: the first row says it all, and the second is blank. */
	readonly unit: PeriodUnit | null;
}

const YEARS: RowFormat = { first: '%Y', second: '', unit: null };
const MONTHS: RowFormat = { first: '%b', second: '%Y', unit: 'year' };
const DAYS: RowFormat = { first: '%-d', second: '%b %Y', unit: 'month' };
const FULL_DATE = { second: '%b %-d, %Y', unit: 'day' } as const;
const MINUTES: RowFormat = { first: '%H:%M', ...FULL_DATE };
const SECONDS: RowFormat = { first: '%H:%M:%S', ...FULL_DATE };
const FRACTIONS: RowFormat = { first: '%H:%M:%S.%L', ...FULL_DATE };

/** The rows for ticks `step` ms apart: a month is 28 days at the least, a year 365. */
export function rowsForStep(step: number): RowFormat {
	if (step >= 365 * DAY) return YEARS;
	if (step >= 28 * DAY) return MONTHS;
	if (step >= DAY) return DAYS;
	if (step >= MINUTE) return MINUTES;
	return step >= SECOND ? SECONDS : FRACTIONS;
}

/** The finest period a specifier's directives tell apart, by directive, finest first. */
const DIRECTIVES: readonly [RegExp, PeriodUnit][] = [
	[/%[-_0]?[SLfsQcX]/, 'second'],
	[/%[-_0]?M/, 'minute'],
	[/%[-_0]?[HIp]/, 'hour'],
	[/%[-_0]?[adeAjuwxUVW]/, 'day'],
	[/%[-_0]?[bBm]/, 'month'],
	[/%[-_0]?q/, 'quarter']
];

/** An author's two rows (`"%b\n%Y"`), the second said once for its own finest unit; null for one row. */
export function rowsOfSpecifier(specifier: string): RowFormat | null {
	const at = specifier.indexOf('\n');
	if (at < 0) return null;
	const second = specifier.slice(at + 1);
	const unit = DIRECTIVES.find(([directive]) => directive.test(second))?.[1] ?? 'year';
	return { first: specifier.slice(0, at), second, unit: second.trim() ? unit : null };
}

/** The start of the period holding `ms`, moved on by `by` periods. */
function periodStart(ms: number, unit: PeriodUnit, by: number): number {
	const size = { day: DAY, hour: HOUR, minute: MINUTE, second: SECOND } as Partial<
		Record<PeriodUnit, number>
	>;
	const fixed = size[unit];
	if (fixed) return (Math.floor(ms / fixed) + by) * fixed;
	const date = new Date(ms);
	const year = date.getUTCFullYear();
	const month = date.getUTCMonth();
	// setUTCFullYear, not Date.UTC, which reads the years 0 to 99 as 1900 on.
	const start = new Date(0);
	if (unit === 'year') start.setUTCFullYear(year + by, 0, 1);
	else if (unit === 'quarter') start.setUTCFullYear(year, (Math.floor(month / 3) + by) * 3, 1);
	else start.setUTCFullYear(year, month + by, 1);
	return start.getTime();
}

/** More periods than this have no room for a label each: none is written. */
const MAX_PERIODS = 64;

/**
 * The starts of the periods over `[min, max]` (ms) and one on each side, and
 * the last one's end: period i is `[starts[i], starts[i + 1]]`. The one on each
 * side is there before it is in view, so a pan writes nothing until the ticks
 * change: they are closer together than the periods.
 */
export function periodStarts(min: number, max: number, unit: PeriodUnit): number[] {
	const starts: number[] = [];
	if (!(max >= min) || !Number.isFinite(min) || !Number.isFinite(max)) return starts;
	let start = periodStart(min, unit, -1);
	while (start <= max) {
		starts.push(start);
		if (starts.length > MAX_PERIODS) return [];
		start = periodStart(start, unit, 1);
	}
	starts.push(start, periodStart(start, unit, 1));
	return starts;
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
