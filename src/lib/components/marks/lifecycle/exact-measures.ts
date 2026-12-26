/**
 * The measures a picked row's tooltip shows, kept exactly: each a DOUBLE beside
 * the REAL the GPU draws (sql/double-column.ts), in the mark's own query. A
 * tooltip read from the result in memory has nothing else to read them from.
 */
import type { Transform } from '$lib/types';
import { exactAlias } from '$lib/sql/double-column';
import { measureChannels } from '$lib/query-engine/query-builder';

/** The transforms that leave a measure's own channel as the query aggregated it. */
const KEEPS_MEASURES = new Set(['stack', 'topN', 'filter', 'having']);

/**
 * `select`'s aggregates again, by their exact aliases. None under a transform
 * that writes other values to a measure's channel (normalize(), binStat(),
 * kde()): the aggregate beside it would be another number than the one drawn,
 * and a share or a density has no digits an f32 lacks.
 */
export function exactMeasures(
	select: Record<string, unknown>,
	transforms: readonly Transform[]
): Record<string, unknown> {
	const exact: Record<string, unknown> = {};
	if (!transforms.every((t) => KEEPS_MEASURES.has(t.type))) return exact;
	for (const channel of measureChannels(select)) exact[exactAlias(channel)] = select[channel];
	return exact;
}
