/**
 * `fitDomain`: whether a mark's axis follows what is in view, which axis, and
 * when. One reading of the prop for every mark: each component resolves it
 * here, with its own default axis, and hands the lifecycle the result.
 *
 * - `false`, unset: no fit. The axis keeps the domain its first result gave.
 * - `true`, `'settle'`: the default axis, refitted once the data settles
 *   (300 ms after the last result).
 * - `'live'`: the default axis, refitted on every result.
 * - `'x'`, `'y'`: that axis, settling.
 * - `{ axis, mode }`: either part, the other defaulted.
 */

/** When a fitted axis refits after the data changes. */
export type FitDomainMode = 'settle' | 'live';

/** The `fitDomain` prop, as marks, the flat spec and Python take it. */
export type FitDomainProp =
	| boolean
	| 'x'
	| 'y'
	| FitDomainMode
	| { axis?: 'x' | 'y'; mode?: FitDomainMode };

/** A resolved fit: the axis that follows, and when. */
export interface ResolvedFit {
	readonly axis: 'x' | 'y';
	readonly mode: FitDomainMode;
}

/**
 * What a mark adds to its scale requirement on `axis`: the mark of a fitted
 * axis, which makes it the chart's own (scale-key.ts). A fit moves the domain
 * with what this chart has in view, and must move no other chart's.
 */
export function fitScaleConfig(fit: ResolvedFit | null, axis: 'x' | 'y'): Record<string, unknown> {
	return fit?.axis === axis ? { __fitDomain: true } : {};
}

/** The prop resolved, null for no fit. `defaultAxis` where the prop names none. */
export function resolveFitDomain(
	fitDomain: FitDomainProp | null | undefined,
	defaultAxis: 'x' | 'y'
): ResolvedFit | null {
	if (!fitDomain) return null;
	if (fitDomain === true || fitDomain === 'settle') return { axis: defaultAxis, mode: 'settle' };
	if (fitDomain === 'live') return { axis: defaultAxis, mode: 'live' };
	if (fitDomain === 'x' || fitDomain === 'y') return { axis: fitDomain, mode: 'settle' };
	return { axis: fitDomain.axis ?? defaultAxis, mode: fitDomain.mode ?? 'settle' };
}
