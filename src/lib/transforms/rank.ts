/**
 * rank: order a band axis by a measure, published as a column the axis reads.
 */

import { Query, column, sql as sqlTag } from '@uwdata/mosaic-sql';
import type { ExprNode, SelectQuery } from '@uwdata/mosaic-sql';
import type { SqlTransform, Transform, MarkConfig, NormalizedSortConfig } from '$lib/types';
import {
	RANK_COLUMN,
	getSelectAliases,
	hasValue,
	noValueLast,
	rawSql,
	passthroughSelect
} from './shared';

/**
 * Rank every category of a band axis by a measure, in the query that draws it.
 *
 * This is what a mark's `sort` prop becomes. It used to be a sidecar: a second
 * query against the unfiltered base table, whose result was handed to the
 * scale as a preferred order. That ranked the whole table while the chart
 * showed a filtered one — a racing bar chart ordered by all-time totals rather
 * than by the step on screen — and it was a second route for display order to
 * reach the axis, beside the one topN already used: a rank column in the
 * result, read by the axis as a value. This is that route, for `sort`.
 *
 * The measure is aggregated per category first, so a category gets one rank
 * however many rows it has. SUM over a grouped query, because a series splits a
 * category across rows and its total is what should rank it. MIN or MAX over an
 * ungrouped one, because those rows are raw values and the extreme is what an
 * ORDER BY would have put first. Ties break on the band id, so the order is
 * deterministic.
 *
 * Runs LAST, after `dense()` and any stack. A padded row is a real category at
 * zero and belongs on a sorted axis exactly as on an unsorted one, so it is
 * ranked with the rest. When topN has already ranked and `dense()` has marked
 * the rows past its cutoff NaN, those stay NaN: rows are partitioned by whether
 * they are displayed and only the displayed partition is re-ranked, so
 * membership stays topN's and order becomes the sort's. An Other bucket ranks
 * last whatever its total; it is a remainder, not a category.
 *
 * `sort` may be a getter, read when the query is assembled, so changing it
 * re-queries instead of rebuilding the mark — the contract `topN(() => k)` set.
 * With no sort, or on an axis that carries no identity (a continuous x on a
 * line, or an axis whose dim has not arrived), the query passes through
 * untouched.
 */
export function rank(sort: NormalizedSortConfig | (() => NormalizedSortConfig)): SqlTransform {
	const current = typeof sort === 'function' ? sort : () => sort;
	return {
		stage: 'sql',
		type: 'rank',
		// A getter, so reading it from a reactive context tracks the sort.
		get spec() {
			const s = current();
			return s
				? { transform: 'rank', axis: s.axis, by: s.channel, direction: s.direction }
				: { transform: 'rank' };
		},
		apply(query: SelectQuery, config?: MarkConfig) {
			const s = current();
			if (!s) return query;
			const aliases = getSelectAliases(query);
			const band = s.axis;
			// Only a band axis with identity has categories to rank. Before the
			// dim arrives the channel carries raw values, and a continuous axis
			// carries no categories at all; both pass through.
			if (!aliases.includes(band) || !config?.identity?.[band]?.positional) return query;
			// The sort channel resolved the way the mark lifecycle resolves an
			// axis: a point mark has y, an extent mark y2 or y1.
			const by = [s.channel, `${s.channel}2`, `${s.channel}1`].find((a) => aliases.includes(a));
			if (!by) return query;

			const bandCol = column(band);
			const grouped = !!config.groupKeys;
			// Over the rows that have a value (hasValue): NULL for a category
			// with none, which ranks last in either direction, below.
			const valued = sqlTag`FILTER (WHERE ${hasValue(column(by))}) OVER (PARTITION BY ${bandCol})`;
			const perCategory = grouped
				? sqlTag`SUM(${column(by)}) ${valued}`
				: s.direction === 'desc'
					? sqlTag`MAX(${column(by)}) ${valued}`
					: sqlTag`MIN(${column(by)}) ${valued}`;
			const totals = Query.from({ __rank_base: query }).select({
				...passthroughSelect(aliases),
				__dplot_rank_measure: perCategory as ExprNode
			});

			const measure = column('__dplot_rank_measure');
			const otherId = config.identity[band].otherId;
			const order = [
				// Other last, whatever it sums to.
				...(otherId != null ? [sqlTag`(${bandCol} = ${otherId}) ASC`] : []),
				noValueLast(measure),
				s.direction === 'desc' ? sqlTag`${measure} DESC` : sqlTag`${measure} ASC`,
				sqlTag`${bandCol} ASC`
			];
			const orderBy = rawSql(order.map((o) => String(o)).join(', '));

			// A rank already in the result is topN's, and a NaN there is a row
			// dense() padded past the cutoff: returned so its bar can shrink out,
			// never displayed. That stays NaN, and the displayed rows are ranked
			// among themselves.
			const prior = aliases.includes(RANK_COLUMN) ? column(RANK_COLUMN) : null;
			const ranked = prior
				? sqlTag`CASE WHEN isnan(CAST(${prior} AS REAL)) THEN 'NaN'::REAL ELSE CAST(DENSE_RANK() OVER (PARTITION BY isnan(CAST(${prior} AS REAL)) ORDER BY ${orderBy}) AS REAL) END`
				: sqlTag`CAST(DENSE_RANK() OVER (ORDER BY ${orderBy}) AS REAL)`;

			return Query.from({ __rank_measured: totals }).select({
				...passthroughSelect(aliases),
				[RANK_COLUMN]: ranked as ExprNode
			});
		},
		paramKey() {
			const s = current();
			return s ? `${s.axis}\n${s.channel}\n${s.direction}` : '';
		},
		describe() {
			const s = current();
			return s ? `Sort ${s.axis} by ${s.channel} ${s.direction}` : 'Sort (none)';
		}
	};
}

/**
 * Give a mark's `sort` prop its transform. Placed last among the SQL
 * transforms — after topN, `dense()` and a SQL stack, whose output it ranks —
 * and ahead of any JS transform, which the staging rule requires.
 */
export function withRanking(
	transforms: Transform[],
	sort: NormalizedSortConfig | (() => NormalizedSortConfig)
): Transform[] {
	if (transforms.some((t) => t.type === 'rank')) return transforms;
	const r = rank(sort);
	const jsAt = transforms.findIndex((t) => t.stage === 'js');
	if (jsAt === -1) return [...transforms, r];
	return [...transforms.slice(0, jsAt), r, ...transforms.slice(jsAt)];
}
