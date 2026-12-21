/**
 * The words of a gesture's readout (ChartReadout): a brush's width, a level of
 * detail's bins. Short, and at most three significant digits.
 */
import { format } from 'd3-format';
import type { BinPadding, ContinuousScaleState, ScaleStateInstance } from '$lib/types';

const sig = format('.3~r');

const YEAR = 365.2425 * 86400;
/**
 * Largest first. A mean month and year: a width is a length of time, not a
 * span of the calendar. No weeks: 14 d and 1.5 mo read more plainly than 2 wk
 * and 6.5 wk.
 */
const DURATION_UNITS: readonly [string, number][] = [
	['y', YEAR],
	['mo', YEAR / 12],
	['d', 86400],
	['h', 3600],
	['min', 60],
	['s', 1]
];

/** A length of time in seconds, in the largest unit it is at least one of: `45 s`, `6 h`, `1.5 mo`. */
export function formatDuration(seconds: number): string {
	const s = Math.abs(seconds);
	for (const [label, size] of DURATION_UNITS) {
		if (s >= size) return `${sig(s / size)} ${label}`;
	}
	return s > 0 ? `${sig(s * 1000)} ms` : '0 s';
}

/**
 * A brush's width on its axis, `a` to `b` in the scale's units: a duration on
 * a time axis (its offsets are `unit` seconds each), a ratio on a log axis
 * (a difference means nothing there), else `Δ` and the axis's own format of
 * the difference. Null where a width has no words: a band axis.
 */
export function brushWidthText(
	scaleState: ScaleStateInstance | null | undefined,
	a: number,
	b: number
): string | null {
	if (!scaleState || !Number.isFinite(a) || !Number.isFinite(b)) return null;
	const lo = Math.min(a, b);
	const hi = Math.max(a, b);
	switch (scaleState.scaleType) {
		case 'time':
			return formatDuration((hi - lo) * ((scaleState as { unit?: number }).unit ?? 1));
		case 'log':
			return lo > 0 ? `× ${sig(hi / lo)}` : null;
		case 'band':
			return null;
		default:
			return `Δ ${(scaleState as ContinuousScaleState).formatValue(hi - lo)}`;
	}
}

/** A time bin's SQL interval unit, as a readout writes it. A week as seven days. */
const INTERVAL_UNITS: Record<string, [string, number]> = {
	millisecond: ['ms', 1],
	second: ['s', 1],
	minute: ['min', 1],
	hour: ['h', 1],
	day: ['d', 1],
	week: ['d', 7],
	month: ['mo', 1],
	quarter: ['mo', 3],
	year: ['y', 1]
};

/**
 * A step in the axis's format where that can say it, else to three digits.
 * An axis formats its ticks, and a step is often finer than they are: an
 * axis of whole numbers writes a step of 2.5 as 3 and one of 1.25 as 1. The
 * format says it when a step a tenth larger or smaller reads differently.
 */
function stepText(step: number, formatValue: (value: number) => string): string {
	const text = formatValue(step);
	if (!(step > 0) || !Number.isFinite(step)) return text;
	return text === formatValue(step * 1.1) || text === formatValue(step * 0.9) ? sig(step) : text;
}

/**
 * A level of detail's bins: their declared interval, `1 h bins`, or for
 * numeric bins their step in the axis's format, `bins of 2.5`. Null for an
 * interval it does not read.
 */
export function binIntervalText(
	bins: BinPadding,
	formatValue: (value: number) => string
): string | null {
	if (bins.kind === 'number') return `bins of ${stepText(bins.alpha, formatValue)}`;
	const m = /INTERVAL\s+(\d+(?:\.\d+)?)\s+(\w+?)s?\b/i.exec(bins.interval);
	const unit = m ? INTERVAL_UNITS[m[2].toLowerCase()] : undefined;
	if (!m || !unit) return null;
	return `${sig(Number(m[1]) * unit[1])} ${unit[0]} bins`;
}
