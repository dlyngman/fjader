import { resolveFitDomain, type FitDomainProp, type ResolvedFit } from './fit-domain';

/**
 * The fit of a Rect mark (`fitDomain`), as RectYMark and RectXMark resolve it.
 * One rule for both: two copies of it drifted once, and a horizontal
 * histogram's `true` fitted its binned axis.
 *
 * - A histogram with no `fitDomain` fits its count axis, settling: zoomed or
 *   panned away from the tallest bin, a fixed axis leaves the bars in view a
 *   sliver of the plot. `false` keeps the axis fixed.
 * - Where the prop names no axis (`true`, a mode), the count axis on a
 *   histogram; `y` on any other rect.
 * - `'x'` or `'y'` is taken as given.
 *
 * Null: no fitting.
 */
export function histogramFit(
	fitDomain: FitDomainProp | undefined,
	isHistogram: boolean,
	/** The histogram's count axis: y for RectYMark (bins on x), x for RectXMark. */
	countAxis: 'x' | 'y'
): ResolvedFit | null {
	return resolveFitDomain(
		fitDomain ?? (isHistogram ? true : undefined),
		isHistogram ? countAxis : 'y'
	);
}
