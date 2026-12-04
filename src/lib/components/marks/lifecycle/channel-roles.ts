/**
 * Which of a mark's channels play which part: its colour, its size, its
 * series, and the channels that carry CATEGORIES (a band or point axis, an
 * ordinal colour, a series of its own, the chart's facet). Said once, so the
 * places that read them (the query's id columns, `nulls="drop"`, resident
 * columns, selection routing) cannot name them differently.
 */

/** The channel the chart's facet travels on: no select holds it, the chart's `fx` is its source. */
export const FACET_CHANNEL = '__facet';

export interface ChannelRoles {
	/** The colour channel: `fill` unless the mark says otherwise (a line's `stroke`). */
	readonly color: string;
	/** The size channel: `r` unless the mark says otherwise. */
	readonly size: string;
	/** The channel the mark's rows are grouped into series by, or null. */
	readonly series: string | null;
	/**
	 * The series channel when it is a field of its own (a line's `z`), or
	 * null: without one the series IS the colour channel, and is read as it.
	 */
	readonly ownSeries: string | null;
}

export function channelRoles(config: {
	colorChannel?: string;
	sizeChannel?: string;
	_orderConfig?: { seriesChannel: string | null } | null;
}): ChannelRoles {
	const color = config.colorChannel || 'fill';
	const series = config._orderConfig?.seriesChannel ?? null;
	return {
		color,
		size: config.sizeChannel || 'r',
		series,
		ownSeries: series && series !== color ? series : null
	};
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
		faceted: boolean;
	}
): string[] {
	const out: string[] = [];
	if (isCategoricalType(facts.xScaleType)) out.push('x');
	if (isCategoricalType(facts.yScaleType)) out.push('y');
	if (facts.ordinalColor) out.push(roles.color);
	if (roles.ownSeries) out.push(roles.ownSeries);
	if (facts.faceted) out.push(FACET_CHANNEL);
	return out;
}
