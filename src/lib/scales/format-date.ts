import { scaleUtc } from 'd3-scale';

/**
 * A date for display in a tooltip or readout, in UTC, at the precision the
 * value has: the day (`Mar 1, 2024`), with the time when it is not midnight
 * (`Mar 1, 2024, 08:30`), and the seconds when they are not zero. Never drops
 * detail the value holds.
 */
export function formatDate(date: Date): string {
	if (date.getUTCSeconds() !== 0) return dateTimeSec.format(date);
	if (date.getUTCHours() !== 0 || date.getUTCMinutes() !== 0) return dateTime.format(date);
	return dateOnly.format(date);
}

// Created once and reused: an Intl formatter is costly to build.
const dateOnly = new Intl.DateTimeFormat(undefined, {
	year: 'numeric',
	month: 'short',
	day: 'numeric',
	timeZone: 'UTC'
});
const dateTime = new Intl.DateTimeFormat(undefined, {
	year: 'numeric',
	month: 'short',
	day: 'numeric',
	hour: '2-digit',
	minute: '2-digit',
	timeZone: 'UTC'
});
const dateTimeSec = new Intl.DateTimeFormat(undefined, {
	year: 'numeric',
	month: 'short',
	day: 'numeric',
	hour: '2-digit',
	minute: '2-digit',
	second: '2-digit',
	timeZone: 'UTC'
});
const timeOnly = new Intl.DateTimeFormat(undefined, {
	hour: '2-digit',
	minute: '2-digit',
	timeZone: 'UTC'
});
const timeSec = new Intl.DateTimeFormat(undefined, {
	hour: '2-digit',
	minute: '2-digit',
	second: '2-digit',
	timeZone: 'UTC'
});

/**
 * An instant, in milliseconds since 1970, as formatDate writes it and with the
 * fraction of its second, to the microsecond, when it has one: a value from the
 * data, two of which may differ by no more. Not for a place on an axis, which
 * has a fraction whatever the data's precision.
 */
export function formatInstant(ms: number): string {
	const { date, fraction } = split(Math.round(ms * 1000));
	return fraction ? withFraction(dateTimeSec, date, fraction) : formatDate(date);
}

/** A time of day, in microseconds since midnight: `08:30`, with seconds and their fraction as formatInstant. */
export function formatTimeOfDay(us: number): string {
	const { date, fraction } = split(Math.round(us));
	if (fraction) return withFraction(timeSec, date, fraction);
	return (date.getUTCSeconds() !== 0 ? timeSec : timeOnly).format(date);
}

/** Microseconds since 1970 as their whole second and what is left of it (`.0015`, or nothing). */
function split(us: number): { date: Date; fraction: string } {
	const second = Math.floor(us / 1e6);
	const rest = us - second * 1e6;
	return {
		date: new Date(second * 1000),
		fraction: rest === 0 ? '' : `.${String(rest).padStart(6, '0').replace(/0+$/, '')}`
	};
}

/** The fraction goes after the seconds, which a locale may follow with AM or PM. */
function withFraction(format: Intl.DateTimeFormat, date: Date, fraction: string): string {
	return format
		.formatToParts(date)
		.map((part) => (part.type === 'second' ? part.value + fraction : part.value))
		.join('');
}

const utcFormatters = new Map<string, (date: Date) => string>();

/**
 * A d3 time specifier compiled once (through d3-scale: no d3-time-format of our
 * own), in UTC. One of two rows (`"%b\n%Y"`) is written on one line, as a
 * tooltip and an axis of one row have it: a time axis's rows are taken apart
 * before they get here (date-rows.ts).
 */
export function utcFormatter(specifier: string): (date: Date) => string {
	let format = utcFormatters.get(specifier);
	if (!format) {
		format = scaleUtc().tickFormat(0, specifier.replace(/\n/g, ' ')) as (date: Date) => string;
		utcFormatters.set(specifier, format);
	}
	return format;
}
