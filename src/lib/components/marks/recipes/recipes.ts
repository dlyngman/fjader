/**
 * What the marks that are a recipe of others (ViolinMark, BoxMark) give them. They
 * draw nothing themselves: a chart of one is a chart of the marks it is made of.
 */
import { max, median, min } from '@uwdata/mosaic-sql';
import { bin, isBinExpression } from '$lib/sql/bin';
import { quantile } from '$lib/sql/quantile';
import { isColorConstant } from '$lib/scales/color-utils';
import { kde } from '$lib/transforms';
import type { FieldRef, Transform } from '$lib/types';

/** A violin's transforms, unless it is given others. One array: another would rebuild the mark. */
export const SMOOTH: Transform[] = [kde()];

/** `value` in bins, as given or by default. */
export function binned(value: FieldRef): FieldRef {
	return isBinExpression(value) ? value : (bin(value) as unknown as FieldRef);
}

/** The values a box plot shows of a column. */
export function boxStats(value: FieldRef) {
	return {
		min: min(value),
		q1: quantile(value, 0.25),
		median: median(value),
		q3: quantile(value, 0.75),
		max: max(value)
	};
}

/** A median's colour: apart from any box. */
export const MEDIAN_COLOR = 'light-dark(#111, #fff)';

/**
 * What a median drawn in one colour is grouped by, where its box is grouped by its
 * fill (`true`): the fill's field, which the median has no colour to say.
 */
export function medianGroup(
	group: boolean | FieldRef | undefined,
	fill: FieldRef | { field: string } | null | undefined
): boolean | FieldRef | undefined {
	if (group !== true || fill == null) return group;
	if (typeof fill === 'object' && 'field' in fill && typeof fill.field === 'string') {
		return fill.field;
	}
	// A colour names no field: refused, as its box is.
	if (typeof fill === 'string' && isColorConstant(fill)) return group;
	return fill as FieldRef;
}
