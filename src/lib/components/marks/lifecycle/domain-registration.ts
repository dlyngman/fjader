interface FieldInfoEntry {
	column: string;
	[key: string]: unknown;
}
import type { DataAccessor } from '$lib/data/DataAccessor';
import type { LinearScaleState } from '$lib/scales/LinearScaleState.svelte';
import type { BandScaleState } from '$lib/scales/BandScaleState.svelte';
import type { TimeScaleState } from '$lib/scales/TimeScaleState.svelte';
import type { ColorScaleState } from '$lib/scales/ColorScaleState.svelte';
import type { ScaleStateInstance, ContinuousScaleState } from '$lib/types';
import type { PlaceExtent, PlaceColumnExtent } from '$lib/components/charts/MarkContributions';
import {
	isContinuousScale,
	isCategoricalScale,
	isTemporalScale
} from '$lib/scales/scale-categories';
import { isBinExpression } from '$lib/sql/bin';
import {
	computeExtentFromData,
	extractCategoriesFromData,
	extractIdsRankedFromData,
	includeIn,
	NO_ENDS,
	type AxisEnds
} from './domain-computation';
import { RANK_COLUMN } from '$lib/transforms';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface RegisterDomainsResult {
	dataDerivedDomainsSet: boolean;
	skipDomainUpdateForAxis: string | null;
}

// ---------------------------------------------------------------------------
// Pure functions — operate on passed-in scale objects, no instance state
// ---------------------------------------------------------------------------

/**
 * Mark scales as ready after categorical/sidecar domain fetches complete.
 * Categorical and temporal scales are marked ready immediately.
 * Continuous scales are only marked ready if they don't need data-derived
 * domains, or if those domains have already been set.
 */
export function setScalesReady(
	scaleMap: Record<string, ScaleStateInstance | null>,
	channelsNeedingDataDomain: Set<string>,
	actualXScaleType: string,
	actualYScaleType: string,
	globalAggregatesSet: boolean,
	dataDerivedDomainsSet: boolean
): void {
	for (const [axis, scale] of Object.entries(scaleMap)) {
		if (!scale) continue;

		const scaleType = axis === 'x' ? actualXScaleType : actualYScaleType;
		const needsDataDomain = channelsNeedingDataDomain.has(axis);

		// For categorical scales (band) and time scales, mark ready immediately
		// (their domains are set by sidecar queries in fetchCategoricalDomains)
		if (isCategoricalScale(scaleType) || isTemporalScale(scaleType)) {
			scale.setReady();
			continue;
		}

		// For linear scales, only mark ready if they don't need data-derived domain
		// OR if domains have been set (either via sidecar query OR data-scan fallback)
		const domainsReady = globalAggregatesSet || dataDerivedDomainsSet;
		if (!needsDataDomain || domainsReady) {
			scale.setReady();
		}
	}
}

/**
 * Mark deferred continuous scales ready after data-derived domains have been set.
 * Only targets continuous scales that were skipped by setScalesReady.
 */
export function markDeferredScalesReady(
	scaleMap: Record<string, ScaleStateInstance | null>,
	channelsNeedingDataDomain: Set<string>,
	actualXScaleType: string,
	actualYScaleType: string
): void {
	for (const [axis, scale] of Object.entries(scaleMap)) {
		if (!scale) continue;

		const scaleType = axis === 'x' ? actualXScaleType : actualYScaleType;
		const needsDataDomain = channelsNeedingDataDomain.has(axis);

		// Only mark continuous scales that were waiting for data-derived domains
		if (needsDataDomain && isContinuousScale(scaleType)) {
			if (!scale.ready) {
				scale.setReady();
			}
		}
	}
}

/**
 * Set initial continuous scale domains from fieldInfo min/max stats.
 * Called once when fieldInfo arrives (Effect 6). Continuous scales (numeric and
 * time) with non-aggregated fields; binned ones only on a time axis.
 */
export function setInitialContinuousDomains(
	fieldInfo: Record<string, FieldInfoEntry> | null,
	scaleMap: Record<string, ScaleStateInstance | null>,
	select: Record<string, unknown>,
	actualXScaleType: string,
	actualYScaleType: string,
	markId: string,
	/** Before each extent write: the chart records where it lands (false: the mark has left). */
	place: PlaceExtent,
	/** The same for a parallel mark's column scales (aliases other than x and y). */
	placeColumn: PlaceColumnExtent,
	/** The constant ends the mark draws from (constantEnds): the axis reaches them. */
	ends: AxisEnds = NO_ENDS
): void {
	if (!fieldInfo) return;

	for (const alias in scaleMap) {
		const scaleState = scaleMap[alias];
		if (!scaleState) continue;

		const scaleType = alias === 'x' ? actualXScaleType : actualYScaleType;

		if (isContinuousScale(scaleType)) {
			const time = isTemporalScale(scaleType);
			// Direct alias and extent variants (x1/x2, y1/y2): an axis spans every
			// channel drawn on it. A binned numeric axis takes its domain from the
			// data; a binned time axis takes its column's range here, because t0
			// must be known before the bins can be drawn as offsets from it.
			const candidates = [select[alias], select[`${alias}1`], select[`${alias}2`]]
				.filter((f) => f != null && (time || !isBinExpression(f)))
				.map((f) => (isBinExpression(f) ? f.field : f));

			if (candidates.length === 0) continue;

			// Compute combined min/max across all extent fields for this axis
			let combinedMin = Infinity;
			let combinedMax = -Infinity;
			let found = false;

			for (const fieldValue of candidates) {
				const infoKey = String(fieldValue).replace(/^["']|["']$/g, '');
				const info = fieldInfo[infoKey];
				if (info && info.min != null && info.max != null) {
					combinedMin = Math.min(combinedMin, info.min as number);
					combinedMax = Math.max(combinedMax, info.max as number);
					found = true;
				}
			}

			if (found && (alias === 'x' || alias === 'y') && !time) {
				[combinedMin, combinedMax] = includeIn([combinedMin, combinedMax], ends[alias], scaleType);
			}

			if (found) {
				const placed =
					alias === 'x' || alias === 'y'
						? place(alias, scaleState)
						: placeColumn(alias, scaleState);
				if (!placed) continue;
				// A time axis takes epoch ms and sets its origin t0 from them. Under
				// the axis, where one scale can be both x and y; a parallel column's
				// scale is its alone.
				const axis = alias === 'x' || alias === 'y' ? alias : undefined;
				if (time)
					(scaleState as TimeScaleState).addDatetimeExtent([combinedMin, combinedMax], markId, {
						axis
					});
				else (scaleState as LinearScaleState).addMark([combinedMin, combinedMax], markId, { axis });
			}
		}
	}
}

/**
 * Whether a later result of a mark may register its CONTINUOUS scales (x, y,
 * a measure's colour) again, after the first result did.
 *
 * A mark whose band, series or ordinal colour its data decides (a topN, a
 * sort) is handed every result, to read those again. That is all it is to
 * take from it. A continuous scale registered again resets its zoom
 * (`updateExtentFromExtents`), and a path's extent along a binned axis is its
 * bins' edges, which change with the bin width: a line with a topN, zoomed
 * out until its result has no window, registered coarser bins' edges, which
 * pulled the view back in, which brought the finer bins back, which
 * registered theirs: the view pulsed against the wheel. And a topN or sorted
 * bar chart's value axis was registered again from every result of a brush on
 * another chart, so its bars chased a moving scale on every frame of the
 * drag, whatever its `fitDomain` said: following the data on the value axis
 * is `fitDomain`'s ('settle' or 'live'), and with none the axis keeps the
 * domain of the first result.
 *
 * - The first result: always.
 * - A rebin, which changes the value axis's unit (the binned axis is skipped
 *   by the caller): yes, but for a path over a window. The window's rows would
 *   narrow the scale to what the window holds; following the bins on the value
 *   axis is the rebin ride's.
 * - Any other later result: no.
 */
export function registersContinuousAgain(result: {
	/** No result of this mark has registered its domains yet. */
	first: boolean;
	/** The mark joins its rows into a path (a line, an area). */
	path: boolean;
	/** The result was computed over a window of its bins. */
	windowed: boolean;
	/** The result is at another bin step than the one before. */
	rebin: boolean;
}): boolean {
	if (result.first) return true;
	if (!result.rebin) return false;
	return !(result.path && result.windowed);
}

/**
 * The value axis's scale a rebin result reaches: the one it registers
 * (`registered`, null where registersContinuousAgain or registersPositional
 * dropped it), or, where it registers none (a path over a window, whose rows
 * would narrow the scale to the window), the scale itself when the mark fits
 * it: the fit is of the window, so a fitted value axis follows the rebin, in
 * its tween, all the same. Null: the axis is left as it is.
 */
export function rebinValueScale<S>(registered: S | null, scale: S | null, fits: boolean): S | null {
	return registered ?? (fits ? scale : null);
}

/**
 * Whether a result may register the mark's positional scales (x and y), when
 * it registers any (registersContinuousAgain). A mark binned on both axes (a
 * heatmap): its first result only, which is of the whole extent. A later one
 * re-registers for a rebin, its colour's: its x and y would be the edges of
 * other bins (a view pulled by its own bin width, as a path's was), or a
 * window's, narrowing the axes its zoom and the whole extent set.
 */
export function registersPositional(result: {
	/** No result of this mark has registered its domains yet. */
	first: boolean;
	/** The mark has bin() channels on both axes. */
	binnedBoth: boolean;
}): boolean {
	return result.first || !result.binnedBoth;
}

/** An extent read from values counted from `origin`, in the scale's own units. */
function withOrigin(
	extent: [number, number] | null,
	origin: number | undefined
): [number, number] | null {
	return extent && origin ? [extent[0] + origin, extent[1] + origin] : extent;
}

/**
 * Register domains from query result data for channels that need data-derived domains.
 * Handles continuous scales (linear, time, log, symlog) and band scales whose
 * membership or order the data decides (topN, a ranking from `sort`).
 *
 * Called from Effect 7 on each data update. Uses positional args to avoid
 * object allocation on the crossfilter hot path.
 */
export function registerDataDerivedDomains(
	data: DataAccessor,
	channelsNeedingDataDomain: Set<string>,
	additionalChannels: string[],
	skipDomainUpdateForAxis: string | null,
	zeroBaseline: { x?: boolean; y?: boolean } | undefined,
	actualXScaleType: string,
	actualYScaleType: string,
	xScaleState: ContinuousScaleState | null,
	yScaleState: ContinuousScaleState | null,
	bandDomainFromData: boolean,
	xBandScaleState: BandScaleState | null,
	yBandScaleState: BandScaleState | null,
	markId: string,
	/** As for setInitialContinuousDomains. */
	place: PlaceExtent,
	/**
	 * Whether a scale's change from this result lands without animating: a
	 * catch-up result on a scale no other visible chart draws. Null: animate.
	 */
	instantFor: ((scale: object) => boolean) | null,
	colorScaleState?: ColorScaleState | null,
	/**
	 * The mark keeps its own subset of the band axis's categories (a topN), so
	 * the axis checks it agrees with the other such marks (reduced-sets-check.ts).
	 */
	reducesCategories = false,
	/**
	 * What the result counted each axis's time channels from, in the scale's
	 * own seconds (QueryParts.timeOrigins): added to an extent read from it.
	 */
	timeOrigins?: { x?: number; y?: number },
	/** The constant ends the mark draws from (constantEnds), as the zero baseline. */
	ends: AxisEnds = NO_ENDS
): RegisterDomainsResult {
	if (!data || data.length === 0) {
		return { dataDerivedDomainsSet: false, skipDomainUpdateForAxis };
	}

	// Skip if no channels need data-derived domains — unless the band axis is
	// one of them. A raw sorted mark has no aggregate to size a scale by and
	// still takes its band order from the rank column below.
	if (
		channelsNeedingDataDomain.size === 0 &&
		additionalChannels.length === 0 &&
		!bandDomainFromData
	) {
		return { dataDerivedDomainsSet: true, skipDomainUpdateForAxis };
	}

	// Build list of channels to examine for each axis
	const xChannelsToCheck: string[] = [];
	const yChannelsToCheck: string[] = [];

	// Collect transform-generated channels per axis
	const xTransformChannels: string[] = [];
	const yTransformChannels: string[] = [];
	for (const channel of additionalChannels) {
		if (channel.startsWith('x')) {
			xTransformChannels.push(channel);
		} else if (channel.startsWith('y')) {
			yTransformChannels.push(channel);
		}
	}

	// When transforms generate replacement channels (e.g., y0/y1 from stack),
	// use ONLY those for domain computation — the raw column values are no longer
	// meaningful for the scale (e.g., expand produces 0–1, but raw y has original values).
	if (xTransformChannels.length > 0) {
		xChannelsToCheck.push(...xTransformChannels);
	} else if (channelsNeedingDataDomain.has('x')) {
		xChannelsToCheck.push('x', 'x1', 'x2');
	}

	if (yTransformChannels.length > 0) {
		yChannelsToCheck.push(...yTransformChannels);
	} else if (channelsNeedingDataDomain.has('y')) {
		yChannelsToCheck.push('y', 'y1', 'y2');
	}

	// Compute and register X domain
	// Skip if this axis triggered the re-bin (user zoomed here, don't override)
	if (
		skipDomainUpdateForAxis !== 'x' &&
		xChannelsToCheck.length > 0 &&
		isContinuousScale(actualXScaleType)
	) {
		let extent = withOrigin(computeExtentFromData(data, xChannelsToCheck), timeOrigins?.x);
		if (extent) {
			// Apply zero baseline if mark requests it
			if (zeroBaseline?.x) {
				extent = [Math.min(0, extent[0]), Math.max(0, extent[1])];
			}
			extent = includeIn(extent, ends.x, actualXScaleType);

			const instant = !!xScaleState && (instantFor?.(xScaleState) ?? false);
			if (xScaleState && place('x', xScaleState))
				registerExtentOnScale(xScaleState, actualXScaleType, extent, markId, 'x', instant);
		}
	}

	// Compute and register Y domain
	// Skip if this axis triggered the re-bin (user zoomed here, don't override)
	if (
		skipDomainUpdateForAxis !== 'y' &&
		yChannelsToCheck.length > 0 &&
		isContinuousScale(actualYScaleType)
	) {
		let extent = withOrigin(computeExtentFromData(data, yChannelsToCheck), timeOrigins?.y);
		if (extent) {
			// Apply zero baseline if mark requests it
			if (zeroBaseline?.y) {
				extent = [Math.min(0, extent[0]), Math.max(0, extent[1])];
			}
			extent = includeIn(extent, ends.y, actualYScaleType);

			const instant = !!yScaleState && (instantFor?.(yScaleState) ?? false);
			if (yScaleState && place('y', yScaleState))
				registerExtentOnScale(yScaleState, actualYScaleType, extent, markId, 'y', instant);
		}
	}

	// Band scale domain from the query result, for a mark whose axis is decided
	// by its data: topN decides membership, and a ranking transform decides
	// order. Such a mark skips the dim registration in fetchCategoricalDomains
	// and registers here, on every result.
	if (bandDomainFromData) {
		for (const axis of ['x', 'y'] as const) {
			const scaleType = axis === 'x' ? actualXScaleType : actualYScaleType;
			if (scaleType !== 'band') continue;

			const bandScale = axis === 'x' ? xBandScaleState : yBandScaleState;

			if (!bandScale || !place(axis, bandScale)) continue;

			// Which space the rows are in decides which method registers them, and
			// the two are not distinguishable by inspection: on a numeric band
			// column a source value is a number exactly as an id is. Naming the
			// method is how the caller says, so there is no flag to get wrong.
			if (bandScale.hasIdentity) {
				// Ranked when a transform published a ranking, first-appearance
				// order otherwise. The rank arrives as a COLUMN rather than as row
				// order, because a bar mark stacks by default and the window that
				// stacking adds re-partitions by the band column, discarding any
				// order the ranked query had. See RANK_COLUMN.
				const ranked = data.hasColumn(RANK_COLUMN);
				const ids = extractIdsRankedFromData(data, axis, RANK_COLUMN);
				// Used as ranked on both axes: slot 0 is at the left of x and the
				// top of y, where a ranking is read from.
				if (ids.length === 0) continue;
				// `sorted` says this list is a ranking the axis should prefer over
				// first-appearance order from other marks on the same scale.
				// Without a rank column the row order is not an opinion about
				// order (the assembler orders by alignment, then series), so it is
				// not claimed as one — and a mark whose sort was removed thereby
				// withdraws the ranking it registered before.
				bandScale.addMarkIds(ids, markId, { sorted: ranked, reduced: reducesCategories });
			} else {
				// No dim yet, or an empty one. The channel carries a display
				// position, so its raw values are what the scale stores.
				//
				// This is the TRANSIENT, not a second kind of axis: since
				// `c55e719` an expression-backed axis gets a dim like any column,
				// so reaching here means the dim has not arrived or has no values.
				const categories = extractCategoriesFromData(data, axis);
				if (categories.length === 0) continue;
				bandScale.addMark(categories, markId, { reduced: reducesCategories });
			}
			bandScale.updateDomainFromExtents({ instant: instantFor?.(bandScale) ?? false });
		}
	}

	// Color domain from query results (needed when sidecar is skipped, e.g. binned marks)
	if (colorScaleState && !colorScaleState.isOrdinal) {
		const colorChannel = channelsNeedingDataDomain.has('fill')
			? 'fill'
			: channelsNeedingDataDomain.has('stroke')
				? 'stroke'
				: null;
		if (colorChannel) {
			const extent = computeExtentFromData(data, [colorChannel]);
			if (extent) {
				colorScaleState.setDomain(extent as (string | number)[]);
			}
		}
	}

	// Clear the skip flag after processing
	return { dataDerivedDomainsSet: true, skipDomainUpdateForAxis: null };
}

// ---------------------------------------------------------------------------
// Internal helper
// ---------------------------------------------------------------------------

function registerExtentOnScale(
	scaleState: ContinuousScaleState | null,
	scaleType: string,
	extent: [number, number],
	markId: string,
	axis: 'x' | 'y',
	instant: boolean
): void {
	if (scaleType === 'time' && (scaleState as TimeScaleState | null)?.addOffsetExtent) {
		// Time scale: data is in offset form, use addOffsetExtent
		(scaleState as TimeScaleState).addOffsetExtent(extent, markId, { instant, axis });
	} else if (scaleState?.addMark) {
		scaleState.addMark(extent, markId, { instant, axis });
	}
}
