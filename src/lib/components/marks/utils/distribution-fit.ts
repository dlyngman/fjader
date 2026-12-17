import { resolveFitDomain, type FitDomainProp, type ResolvedFit } from './fit-domain';
import { binnedAggregateAxis, fittedAxisOf } from '../lifecycle/distribution-axis';
import type { Transform } from '$lib/types';

/**
 * A mark's fit (`fitDomain`), for any mark that fits: one rule, so rects,
 * lines, areas and dots cannot drift.
 *
 * - With no `fitDomain`, a total over bins that follow the view fits its
 *   value axis, settling (distribution-axis.ts): each rebin changes its units,
 *   and its axis is held, so without a fit a zoom into the binned axis leaves
 *   the values a sliver of the plot. So does a histogram's rate or density
 *   over such bins, whose peak moves with the bins and a filter
 *   (fittedAxisOf). `false` keeps the axis fixed. Anything else does not fit
 *   by default.
 * - Where the prop names no axis (`true`, a mode), the value axis of an
 *   aggregate over bins; else the mark's `defaultAxis`.
 * - `'x'` or `'y'` is taken as given.
 *
 * Null: no fitting.
 */
export function distributionFit(
	fitDomain: FitDomainProp | undefined,
	select: Record<string, unknown>,
	transforms: readonly Transform[],
	defaultAxis: 'x' | 'y'
): ResolvedFit | null {
	const fitted = fittedAxisOf(select, transforms);
	return resolveFitDomain(
		fitDomain ?? (fitted ? true : undefined),
		fitted ?? binnedAggregateAxis(select) ?? defaultAxis
	);
}
