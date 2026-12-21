/**
 * fitExtent: a fitted axis's extent, computed with the rows that draw it.
 */

import { Query, column, sql as sqlTag } from '@uwdata/mosaic-sql';
import type { ExprNode, SelectQuery } from '@uwdata/mosaic-sql';
import type { SqlTransform, Transform, MarkConfig } from '$lib/types';
import { RANK_COLUMN, getSelectAliases, rawSql, passthroughSelect } from './shared';

/** The fitted axis's extent, low and high, on every row (`fitExtent`). */
export const FIT_LO_COLUMN = '__dplot_fit_lo';

export const FIT_HI_COLUMN = '__dplot_fit_hi';

/**
 * The extent of a fitted axis (`fitDomain`) over the rows the chart draws, as
 * two columns on every row of the mark's own query: the fit reads one value,
 * with no query of its own and no pass over the rows on the main thread.
 *
 * For a grouped mark whose driving axis is a band (bars on categories, a topN
 * or a sort): its result is the handful of rows it draws, and their extent is
 * its fit. Runs LAST among the SQL transforms, after `dense()` and `rank()`: a
 * row a topN padded past its cutoff carries a NaN rank and is not drawn, so it
 * is left out; a NaN value (a gap) is left out per channel, as DuckDB orders
 * NaN above every number. NaN where no row has a value.
 *
 * `channels` is a getter, read when the query is assembled: the channels to
 * fit (stack's base and top included), or null for no fit. Passes through for
 * an ungrouped mark (its rows are raw values: the fit's own query answers it)
 * and for channels the query does not select.
 */
export function fitExtent(channels: () => readonly string[] | null): SqlTransform {
	return {
		stage: 'sql',
		type: 'fitExtent',
		// A getter, so reading it from a reactive context tracks the channels. Not
		// the fit's mode: when it refits is no reason to query again.
		get spec() {
			const c = channels();
			return c ? { transform: 'fitExtent', channels: [...c] } : { transform: 'fitExtent' };
		},
		apply(query: SelectQuery, config?: MarkConfig) {
			const wanted = channels();
			if (!wanted || !config?.groupKeys) return query;
			const aliases = getSelectAliases(query);
			const fitted = wanted.filter((c) => aliases.includes(c));
			if (fitted.length === 0) return query;
			const drawn = aliases.includes(RANK_COLUMN)
				? sqlTag`NOT isnan(CAST(${column(RANK_COLUMN)} AS REAL))`
				: null;
			const lows: string[] = [];
			const highs: string[] = [];
			for (const c of fitted) {
				const v = sqlTag`CAST(${column(c)} AS DOUBLE)`;
				const keep = drawn ? sqlTag`${drawn} AND NOT isnan(${v})` : sqlTag`NOT isnan(${v})`;
				lows.push(String(sqlTag`MIN(CASE WHEN ${keep} THEN ${v} END) OVER ()`));
				highs.push(String(sqlTag`MAX(CASE WHEN ${keep} THEN ${v} END) OVER ()`));
			}
			return Query.from({ __fit_base: query }).select({
				...passthroughSelect(aliases),
				[FIT_LO_COLUMN]: rawSql(`COALESCE(LEAST(${lows.join(', ')}), 'NaN'::DOUBLE)`) as ExprNode,
				[FIT_HI_COLUMN]: rawSql(
					`COALESCE(GREATEST(${highs.join(', ')}), 'NaN'::DOUBLE)`
				) as ExprNode
			});
		},
		paramKey() {
			return channels()?.join('\n') ?? '';
		},
		describe() {
			const c = channels();
			return c ? `Fit extent of ${c.join(', ')}` : 'Fit extent (none)';
		}
	};
}

/**
 * Give a mark's fit its extent step: last among the SQL transforms (after
 * `rank()`, whose NaN it reads), ahead of any JS transform.
 */
export function withFitExtent(
	transforms: Transform[],
	channels: () => readonly string[] | null
): Transform[] {
	if (transforms.some((t) => t.type === 'fitExtent')) return transforms;
	const f = fitExtent(channels);
	const jsAt = transforms.findIndex((t) => t.stage === 'js');
	if (jsAt === -1) return [...transforms, f];
	return [...transforms.slice(0, jsAt), f, ...transforms.slice(jsAt)];
}
