/**
 * The words of a gesture's readout (ChartReadout): a brush's width, a level of
 * detail's bins. Short, and at most three significant digits.
 */
import { format } from 'd3-format';
import { binWidth, ownResolution, stepResolution } from '$lib/scales/point-format';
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
 * the difference, to a pixel of the axis's `size` in pixels. Null where a
 * width has no words: a band axis.
 */
export function brushWidthText(
	scaleState: ScaleStateInstance | null | undefined,
	a: number,
	b: number,
	size: number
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
		default: {
			const state = scaleState as ContinuousScaleState;
			return `Δ ${state.formatValue(hi - lo, null, state.pixelResolution(size))}`;
		}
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

/** A number in the axis's format, at least as finely as `resolution` (formatValue). */
type FormatAt = (value: number, resolution?: number) => string;

/**
 * A level of detail's step: a time bin's declared interval, `1 h`, or a
 * numeric step in the axis's format with the decimals it has, `2.5`. Null for
 * an interval it does not read.
 */
export function binStepText(bins: BinPadding, formatValue: FormatAt): string | null {
	if (bins.kind === 'number') return formatValue(bins.alpha, stepResolution(bins.alpha));
	const m = /INTERVAL\s+(\d+(?:\.\d+)?)\s+(\w+?)s?\b/i.exec(bins.interval);
	const unit = m ? INTERVAL_UNITS[m[2].toLowerCase()] : undefined;
	if (!m || !unit) return null;
	return `${sig(Number(m[1]) * unit[1])} ${unit[0]}`;
}

/** A level of detail's bins, by their step (binStepText): `1 h bins`, `bins of 2.5`. */
export function binIntervalText(bins: BinPadding, formatValue: FormatAt): string | null {
	const step = binStepText(bins, formatValue);
	if (step === null) return null;
	return bins.kind === 'number' ? `bins of ${step}` : `${step} bins`;
}

/**
 * A bin's range, its edges as finely as its width takes: `3–3.5`. With a
 * negative edge `to` for the dash, which would read as another minus: `−3 to −2`.
 * An edge already in words (a time axis's) is written as it is.
 */
export function binRangeText(
	low: unknown,
	high: unknown,
	formatValue: (value: unknown, resolution?: number) => string
): string {
	if (typeof low !== 'number' || typeof high !== 'number') {
		return `${formatValue(low)}\u2013${formatValue(high)}`;
	}
	const resolution = stepResolution(binWidth(low, high));
	const between = low < 0 || high < 0 ? ' to ' : '\u2013';
	const edge = (v: number) => formatValue(v, ownResolution(v, resolution));
	return `${edge(low)}${between}${edge(high)}`;
}
