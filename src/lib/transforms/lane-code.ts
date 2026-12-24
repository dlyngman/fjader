/**
 * laneCode: which lane of a band axis each row is of, as one column (gpu/lane-code.ts).
 */

import { Query, column, type ExprNode, type SelectQuery } from '@uwdata/mosaic-sql';
import type { MarkConfig, SqlTransform, Transform } from '$lib/types';
import { laneCodeSQL } from '$lib/gpu/lane-code';
import { SERIES_CHANNEL } from '$lib/query-engine/query-builder';
import { getSelectAliases, passthroughSelect, rawSql } from './shared';

/** The column. `__dplot_`-prefixed, so no tooltip shows it. */
export const LANE_COLUMN = '__dplot_lane';

/**
 * The lane column beside the result's own, from its channels' ids. Last of the
 * SQL transforms: `dense()` before it writes the ids of the rows it pads, and
 * a read of a preagg table goes through it as any read does. Reads the band and
 * the series off the mark (MarkConfig.bandSpread, series), and the channel that
 * carries its group's ids (the fill's, or one of its own), and passes a query
 * without them through.
 */
function laneCode(): SqlTransform {
	return {
		stage: 'sql',
		type: 'laneCode',
		apply(query: SelectQuery, config?: MarkConfig) {
			const band = config?.bandSpread?.band;
			const aliases = getSelectAliases(query);
			if (!band || !aliases.includes(band)) return query;
			const id = (channel: string | null | undefined) =>
				channel && channel !== band && aliases.includes(channel) ? `${column(channel)}` : null;
			// A continuous colour's series ids travel on a channel of their own.
			// A group of its own takes the series' place in the config: the series is
			// then the fill's (stackSeriesOf), where that has ids.
			const own = config?.group && config.series === config.group ? 'fill' : config?.series;
			const ids = own && config?.identity && !config.identity[own] ? null : own;
			const series = aliases.includes(SERIES_CHANNEL) ? SERIES_CHANNEL : ids;
			// A series on the band's own field is the band again: the same lanes.
			return Query.from({ __lanes: query }).select({
				...passthroughSelect(aliases),
				[LANE_COLUMN]: rawSql(
					laneCodeSQL(`${column(band)}`, id(series), id(config?.bandSpread?.group))
				) as ExprNode
			}) as SelectQuery;
		},
		describe() {
			return 'Lane code';
		}
	};
}

/** `transforms` with the lane column after the last SQL one, for a mark that spreads over a band. */
export function withLaneCode(transforms: Transform[], bandSpread: boolean): Transform[] {
	if (!bandSpread) return transforms;
	const jsAt = transforms.findIndex((t) => t.stage === 'js');
	const at = jsAt === -1 ? transforms.length : jsAt;
	return [...transforms.slice(0, at), laneCode(), ...transforms.slice(at)];
}
