/**
 * A distribution's value axis, and what holds it. Two things, kept apart:
 *
 * - Whose units change as the bins change: a count() or a sum() over bins that
 *   follow the view (`AutoBinNode.followsView`: a `bin()` given no `step` and
 *   no `interval`). Zooming the binned axis makes the bins finer and every
 *   value smaller, so a zoom on the value axis means nothing by the next
 *   rebin. On any mark (rects, lines, areas, dots): held (`disableZoom`, OR'd
 *   across the chart's marks), 0 in its domain (`zeroBaseline`), and fitted
 *   by default (distributionFit). A kde()'s `count` is one too; its
 *   `density` and `rate` are divided by the bin width, and are not.
 * - A kde() on any mark: held and 0 in its domain, as merged before; fitted
 *   only as above.
 *
 * Over fixed bins a count's units stay, and an average's never change: those
 * axes zoom. A bar or an area of an aggregate drawing from 0 is the mark's own
 * `zeroBaseline` (its geometry), not this.
 */
import { isNode } from '@uwdata/mosaic-sql';
import { isBinExpression, type AutoBinNode } from '$lib/sql/bin';
import { isKdeTransform } from '$lib/transforms/kde';
import { isBinStatTransform } from '$lib/transforms';
import type { Transform } from '$lib/types';

/** The value channels of a value axis: the axis and its two edges. */
const channelsOf = (axis: 'x' | 'y') => [axis, `${axis}1`, `${axis}2`];

/** An aggregate's lower-cased name, or null. */
function aggregateName(value: unknown): string | null {
	if (!isNode(value)) return null;
	const node = value as unknown as { type?: string; name?: string };
	if (node.type !== 'AGGREGATE' || typeof node.name !== 'string') return null;
	return node.name.toLowerCase();
}

/**
 * Which total a bin's value is, where the bins' add up to the whole's: a count or
 * a sum. Not a DISTINCT one, which counts a value again in each bin it is in.
 */
export function massOf(value: unknown): 'count' | 'sum' | null {
	const name = aggregateName(value);
	if (name !== 'count' && name !== 'sum') return null;
	return (value as { isDistinct?: boolean }).isDistinct ? null : name;
}

/** A count() or a sum(), DISTINCT or FILTERed or not: a total per bin. */
function isMass(value: unknown): boolean {
	const name = aggregateName(value);
	return name === 'count' || name === 'sum';
}

/**
 * The binned axis's bins and the value axis across from it: bins on `x` or
 * `x1` (a line's x, a RectYMark's extent) give `y`; on `y` or `y1`, `x`.
 * Null without bins, or with bins on both axes. And for a mark that spreads its
 * value across bands (a violin's `spread`): across from its bins are
 * categories, which nothing here holds, fits or titles.
 */
export function binnedValueAxis(
	select: Record<string, unknown>
): { bins: AutoBinNode; value: 'x' | 'y' } | null {
	if (select.spread != null) return null;
	const x = [select.x, select.x1].find(isBinExpression);
	const y = [select.y, select.y1].find(isBinExpression);
	// Bins on both axes (a heatmap): no value axis, whatever its transforms.
	if (x && y) return null;
	if (x) return { bins: x, value: 'y' };
	if (y) return { bins: y, value: 'x' };
	return null;
}

/**
 * Whether other bins give the value axis other units: a count() or a sum()
 * over bins, fixed or not (a palette edit rebins fixed ones too). A kde()
 * only for `stat: 'count'`. An average's units stay: its rebin is no change
 * of unit, and its axis (and a user's zoom of it) stays as it is.
 */
export function rebinChangesUnit(
	select: Record<string, unknown>,
	transforms: readonly Transform[]
): boolean {
	const binned = binnedValueAxis(select);
	if (!binned) return false;
	const kde = transforms.find(isKdeTransform);
	if (kde && kde.kde.stat !== 'count') return false;
	// A rate or a density is divided by the bin width: its units stay.
	if (transforms.some(isBinStatTransform)) return false;
	return channelsOf(binned.value).some((ch) => isMass(select[ch]));
}

/**
 * The value axis whose units change as the view does (see the file's
 * comment), or null: a change of unit at each rebin, over bins that follow
 * the view.
 */
export function rebinningAxisOf(
	select: Record<string, unknown>,
	transforms: readonly Transform[]
): 'x' | 'y' | null {
	const binned = binnedValueAxis(select);
	if (!binned || !binned.bins.followsView) return null;
	return rebinChangesUnit(select, transforms) ? binned.value : null;
}

/**
 * Why a mark's `stat` cannot apply, or null: a rate or a density divides a
 * total over bins (a `count()` or a `sum()`); an average per bin has none. A
 * violin's total is its `spread`.
 */
export function binStatProblem(
	stat: string | null | undefined,
	select: Record<string, unknown>
): string | null {
	if (!stat || stat === 'count') return null;
	const binned = [select.x, select.x1, select.y, select.y1].some(isBinExpression);
	const total = select.spread != null ? binned && isMass(select.spread) : null;
	return (total ?? rebinChangesUnit(select, []))
		? null
		: `stat="${stat}" needs a count() or sum() over bins on the other axis`;
}

/**
 * The value axis held (no zoom, 0 in its domain): a kde()'s, a binStat()'s (a
 * histogram's rate or density), or a rebinning total's.
 */
export function distributionAxisOf(
	select: Record<string, unknown>,
	transforms: readonly Transform[]
): 'x' | 'y' | null {
	if (transforms.some((t) => isKdeTransform(t) || isBinStatTransform(t))) {
		return binnedValueAxis(select)?.value ?? null;
	}
	return rebinningAxisOf(select, transforms);
}

/**
 * The value axis fitted by default (distributionFit), or null: a rebinning
 * total's, whose units change with the bins; and a histogram's rate or
 * density (binStat) over bins that follow the view, whose units stay but whose
 * extent does not: finer bins are noisier and peak higher than coarse ones,
 * and a density of a filtered subset is renormalized to area 1. A kde()'s
 * density is not: smoothing keeps its peak steady across bin widths.
 */
export function fittedAxisOf(
	select: Record<string, unknown>,
	transforms: readonly Transform[]
): 'x' | 'y' | null {
	const rebinning = rebinningAxisOf(select, transforms);
	if (rebinning) return rebinning;
	if (!transforms.some(isBinStatTransform)) return null;
	const binned = binnedValueAxis(select);
	return binned && binned.bins.followsView ? binned.value : null;
}

/**
 * The title a `kde()` of density or rate gives its value axis (`density`,
 * `rate`), as a histogram's stat does (TransformCompiler.axisTitle), so a
 * chart of both, or a kde line alone, does not name the column on one and
 * the unit on the other. Undefined otherwise.
 */
export function kdeAxisTitle(
	select: Record<string, unknown>,
	transforms: readonly Transform[],
	axis: 'x' | 'y'
): string | undefined {
	const kde = transforms.find(isKdeTransform);
	if (!kde || kde.kde.stat === 'count') return undefined;
	return binnedValueAxis(select)?.value === axis ? kde.kde.stat : undefined;
}

/**
 * Whether a violin's widths are in units its bins make: a count or a sum a bin,
 * not divided by the bin's width as a kde()'s density and rate are.
 */
export function spreadUnitIsBins(spread: unknown, transforms: readonly Transform[]): boolean {
	return isMass(spread) && dividedBy(transforms) === null;
}

/** What a mark's bins are divided into: by its kde(), or its stat (binStat). Null: totals as they are. */
export function dividedBy(transforms: readonly Transform[]): 'density' | 'rate' | null {
	const kde = transforms.find(isKdeTransform);
	const stat = kde ? kde.kde.stat : transforms.find(isBinStatTransform)?.binStat.stat;
	return !stat || stat === 'count' ? null : stat;
}

/**
 * The unit of a violin's widths, where they are of one whatever its bins: a
 * density (per unit of the binned axis, whatever it is a density of), or a rate
 * of what it counts. Null otherwise: a total a bin, an average.
 */
export function spreadUnitOf(spread: unknown, transforms: readonly Transform[]): string | null {
	const by = isMass(spread) ? dividedBy(transforms) : null;
	return by === 'rate' ? `rate of ${String(spread)}` : by;
}

/** What distributionAxisOf reads and withDistributionAxis sets. */
export interface DistributionAxisConfig {
	select: Record<string, unknown>;
	transforms?: readonly Transform[];
	scaleRequirements?: Partial<
		Record<'x' | 'y', { type: string; priority?: number; config?: Record<string, unknown> } | null>
	>;
	zeroBaseline?: { x?: boolean; y?: boolean } | null;
}

/**
 * `config` with its distribution's value axis held: `disableZoom` on that
 * axis's scale requirement and `zeroBaseline` on it. The config itself when
 * it has no such axis, or no requirement on it.
 */
export function withDistributionAxis<C extends DistributionAxisConfig>(config: C): C {
	const axis = distributionAxisOf(config.select, config.transforms ?? []);
	const requirement = axis ? config.scaleRequirements?.[axis] : null;
	if (!axis || !requirement) return config;
	return {
		...config,
		scaleRequirements: {
			...config.scaleRequirements,
			[axis]: { ...requirement, config: { ...requirement.config, disableZoom: true } }
		},
		zeroBaseline: { ...config.zeroBaseline, [axis]: true }
	};
}

/**
 * The value axis of an aggregate over bins (a histogram's count axis, an
 * average's), or null: the axis a fit that names none fits.
 */
export function binnedAggregateAxis(select: Record<string, unknown>): 'x' | 'y' | null {
	const binned = binnedValueAxis(select);
	if (!binned) return null;
	return channelsOf(binned.value).some((ch) => aggregateName(select[ch]) !== null)
		? binned.value
		: null;
}
