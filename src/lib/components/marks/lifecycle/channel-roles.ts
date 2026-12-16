/**
 * Which of a mark's channels play which part: its colour, its size, its
 * series, and the channels that carry CATEGORIES (a band or point axis, an
 * ordinal colour, a series of its own, the chart's facet). Said once, so the
 * places that read them (the query's id columns, `nulls="drop"`, resident
 * columns, selection routing) cannot name them differently.
 */

/** The channel the chart's facet travels on: no select holds it, the chart's `fx` is its source. */
export const FACET_CHANNEL = '__facet';

/**
 * The channel a series' ids travel on when the series is the colour channel
 * and the colour is continuous (a numeric `stroke`): the colour channel keeps
 * its raw values for the ramp, and this one carries the same field's dim ids,
 * 0..N-1, which grouping by series reads (decimation, path transitions, the
 * series count). No select holds it: the colour channel's field is its source.
 */
export const SERIES_CHANNEL = '__series';

export interface ChannelRoles {
	/** The colour channel: `fill` unless the mark says otherwise (a line's `stroke`). */
	readonly color: string;
	/** The size channel: `r` unless the mark says otherwise. */
	readonly size: string;
	/** The channel the mark's rows are grouped into series by, or null. */
	readonly series: string | null;
	/**
	 * The series channel when it is a field of its own (a line's `by`), or
	 * null: without one the series IS the colour channel, and is read as it.
	 */
	readonly ownSeries: string | null;
	/**
	 * The mark attaches a series scale (MarkSeries: lines and areas), which
	 * reads its series' ids. A bar's or a rect's series only orders its rows
	 * (a stack's ORDER BY): no series scale comes, and none is waited for.
	 */
	readonly seriesScale: boolean;
}

export function channelRoles(config: {
	colorChannel?: string;
	sizeChannel?: string;
	_orderConfig?: { seriesChannel: string | null } | null;
	seriesScale?: boolean;
}): ChannelRoles {
	const color = config.colorChannel || 'fill';
	const series = config._orderConfig?.seriesChannel ?? null;
	return {
		color,
		size: config.sizeChannel || 'r',
		series,
		ownSeries: series && series !== color ? series : null,
		seriesScale: config.seriesScale ?? false
	};
}

/**
 * Whether a mark's setup has the scales it waits for: its colour scale when
 * it colours by a field, and its series scale when it has a series AND
 * attaches a series scale (`seriesScale`). A bar coloured by a field has a
 * series (its colour, for ordering) and no series scale: waiting for one, its
 * setup never ran (0.11.0).
 */
export function setupScalesReady(
	roles: ChannelRoles,
	select: Record<string, unknown> | undefined,
	hasColorScale: boolean,
	hasSeriesScale: boolean
): boolean {
	return setupWaitsFor(roles, select, hasColorScale, hasSeriesScale) === null;
}

/**
 * The scale a mark's setup is waiting for (setupScalesReady), or null when it
 * has every one it needs: what a stalled setup says it is stuck on.
 */
export function setupWaitsFor(
	roles: ChannelRoles,
	select: Record<string, unknown> | undefined,
	hasColorScale: boolean,
	hasSeriesScale: boolean
): 'colour scale' | 'series scale' | null {
	if (select?.[roles.color] && !hasColorScale) return 'colour scale';
	if (roles.seriesScale && roles.series && !hasSeriesScale) return 'series scale';
	return null;
}

/** Whether a scale type has categories: a band or a point scale. */
export function isCategoricalType(scaleType: string | null | undefined): boolean {
	return scaleType === 'band' || scaleType === 'point';
}

/**
 * The channels that carry categories, in the order every reader takes them:
 * x, y, the colour, a series of its own, the facet. By what is true of the
 * chart now: its resolved scale types, whether the colour scale is ordinal,
 * whether it is faceted.
 */
export function categoricalChannels(
	roles: ChannelRoles,
	facts: {
		xScaleType: string | null | undefined;
		yScaleType: string | null | undefined;
		ordinalColor: boolean;
		/**
		 * The colour scale has attached and is continuous. Not merely "not
		 * ordinal": before it attaches an ordinal colour would read as
		 * continuous and ask for series ids of its own for a moment.
		 */
		continuousColor?: boolean;
		faceted: boolean;
	}
): string[] {
	const out: string[] = [];
	if (isCategoricalType(facts.xScaleType)) out.push('x');
	if (isCategoricalType(facts.yScaleType)) out.push('y');
	if (facts.ordinalColor) out.push(roles.color);
	if (roles.ownSeries) out.push(roles.ownSeries);
	else if (idsOnColor(roles) && facts.continuousColor) out.push(SERIES_CHANNEL);
	if (facts.faceted) out.push(FACET_CHANNEL);
	return out;
}

/** Whether the series is the colour channel itself (no `by`). */
export function seriesOnColor(roles: ChannelRoles): boolean {
	return roles.series !== null && roles.ownSeries === null;
}

/**
 * Whether the series' ids travel on SERIES_CHANNEL when the colour is
 * continuous: the series is the colour channel and a series scale reads the
 * ids. Not for a bar's or a rect's series, which only orders rows: a dim of
 * a numeric fill's every value would be built for nothing.
 */
export function idsOnColor(roles: ChannelRoles): boolean {
	return seriesOnColor(roles) && roles.seriesScale;
}

/**
 * What a channel draws from: the select's value for it, the chart's fx for
 * the facet, the colour channel's field for the series ids. (The select holds
 * a colour's field already, an object colour's unwrapped: MarkColor.selectField.)
 */
export function channelSource(
	channel: string,
	roles: ChannelRoles,
	select: Record<string, unknown>,
	fx: unknown
): unknown {
	if (channel === FACET_CHANNEL) return fx;
	if (channel === SERIES_CHANNEL) return select[roles.color];
	return select[channel];
}
