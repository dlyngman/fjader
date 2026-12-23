/**
 * dense: pad a categorical mark's result to one row per category (and per bin), so values can morph.
 */

import { Query, column, sql as sqlTag } from '@uwdata/mosaic-sql';
import type { ExprNode, SelectQuery } from '@uwdata/mosaic-sql';
import type {
	BinPadding,
	BinWindow,
	ChannelIdentity,
	SqlTransform,
	Transform,
	MarkConfig
} from '$lib/types';
import {
	binEdgeAlias,
	binEdgeChannel,
	binEdgeExactSQL,
	binEdgeSQL,
	binKeySQL,
	isBinEdgeColumn
} from '$lib/sql/bin';
import { isWindowTimeColumn, windowTimeChannel } from '$lib/sql/window-time';
import { ident } from '$lib/sql/text';
import { isBinStatTransform } from './bin-stat';
import { binMatch, binSource, binWindowFilter, windowBinCount } from './bin-window';
import {
	FACET_CHANNEL,
	OTHER_MEMBER_PREFIX,
	POSITIONAL_MEASURES,
	RANK_COLUMN,
	getSelectAliases,
	rawSql,
	stackSeriesOf
} from './shared';

/**
 * The channels of a padded result that hold measures: what `densify` pads
 * with a value (0, or NaN for a gap), as opposed to the bins, the band, the
 * crossed keys and the id, member and rank columns it fills by other rules.
 */
function measureAliases(aliases: string[], plan: DensePlan): string[] {
	const binned = new Set((plan.bins ?? []).map(([channel]) => channel));
	const crossed = new Set(plan.cross.map(([key]) => key));
	return aliases.filter(
		(alias) =>
			!binned.has(alias) &&
			alias !== plan.band &&
			!crossed.has(alias) &&
			alias !== RANK_COLUMN &&
			!alias.startsWith(OTHER_MEMBER_PREFIX) &&
			// A window's exact order value: a date, not a measure.
			!isWindowTimeColumn(alias) &&
			!plan.identity[alias]
	);
}

/**
 * Leave out the absent series when it is empty (MarkConfig.absentSeriesGap).
 *
 * Padding crosses each series key with its dim's ids and -1, the id of a value
 * the dim does not hold (a NULL series, or one not folded in yet). When no row
 * carries it, that series is zero in every bin: on a bar chart nothing, on a
 * line chart a line along the baseline that no legend names. Its measures
 * become NaN, which a path breaks on.
 *
 * Decided from the VALUES, zero in every bin of the series (per facet), not
 * from which rows the join added: a preagg table holds its padding rows as
 * rows like any other, and a read of one must give what a read of the base
 * table gives. A series -1 with data keeps it. A window over the padded
 * result, which is bins × series: bounded by the padding row limit.
 *
 * -1 is still crossed in, always, so the number of series per bin does not
 * change with the data: the row layout stays what it was.
 *
 * Only the positional measures, which decide whether a point is drawn: a
 * colour or a size is left as it is.
 *
 * WITHIN THE WINDOW. With windowed padding the result holds the window's bins
 * only, so "empty" is "empty in the bins returned": an absent series with data
 * outside the window is left out until a pan brings its data in, where a
 * series of the dim that is zero in the window draws along the baseline.
 */
function hideEmptyAbsentSeries(
	padded: SelectQuery,
	aliases: string[],
	plan: DensePlan,
	gaps: readonly string[]
): SelectQuery {
	const series = plan.cross.map(([key]) => key).filter((key) => key !== FACET_CHANNEL);
	// A gap channel is already NaN wherever the series has no data.
	const zeroed = measureAliases(aliases, plan).filter(
		(alias) => POSITIONAL_MEASURES.has(alias) && !gaps.includes(alias)
	);
	if (series.length === 0 || zeroed.length === 0) return padded;
	const absent = series.map((key) => `${column(key)} = -1`).join(' OR ');
	const partition = plan.cross.map(([key]) => `${column(key)}`).join(', ');
	const select: Record<string, ExprNode> = {};
	for (const alias of aliases) {
		select[alias] = zeroed.includes(alias)
			? (rawSql(
					`CASE WHEN (${absent}) AND MAX(ABS(${column(alias)})) OVER (PARTITION BY ${partition}) = 0 ` +
						`THEN 'NaN'::REAL ELSE ${column(alias)} END`
				) as ExprNode)
			: (column(alias) as ExprNode);
	}
	return Query.from({ __padded: padded }).select(select) as SelectQuery;
}

/**
 * Give every category in the dim a row, at zero past the cutoff.
 *
 * This is what makes a departing category animate instead of disappearing: it
 * still has a row, its measure runs to 0, and enter/leave becomes an ordinary
 * value change on a channel that already exists — which is what the animation
 * contract says it should be.
 *
 * **The cutoff stays INSIDE the join.** The join restores ROWS, not VALUES, so
 * an excluded category comes back at 0 rather than at its real aggregate. That
 * is what makes a leaving bar shrink to nothing, and it is also why
 * `includeOthers` cannot double-count: Other carries the sum, and the
 * categories folded into it carry zero.
 *
 * Column rules, and each one is load-bearing:
 * - the band channel becomes `d.id`, so it is present for every category;
 * - a channel carrying a category id from the SAME dim as the band is filled
 *   from the dim, because its value is that category's own id — which is what
 *   keeps a departing bar its colour while it shrinks;
 * - another group key (a series, a facet) is enumerated from its own dim, so a
 *   missing PAIR is padded too, under its real id;
 * - a category id from another field that is not a key gets -1, the absent
 *   sentinel, never 0, which is a real category;
 * - the rank becomes NaN on every padded row, which is how a topN axis knows
 *   that row is not displayed;
 * - every other channel is COALESCEd to 0, so a padded row has zero extent
 *   rather than a NaN one, which would be discarded rather than shrunk.
 *
 * Written with `sqlTag` because mosaic-sql's SelectQuery has no join — `from()`
 * takes table expressions and a multi-expression `from` is a cross join, which
 * is an INNER semantic and drops precisely the rows this exists to keep. A raw
 * FROM inside a transform's `apply()` body is safe by construction — it is not a
 * channel expression, so nothing downstream tries to analyse it. The unaliased
 * `Query.from(sqlTag...)` form is deliberate, because the object form appends
 * `AS "<key>"` after the ON clause and produces a syntax error.
 *
 * NOT ORDERED HERE. A bar mark stacks by default, so this is wrapped, and a
 * subquery's ORDER BY does not bind the outer query. It publishes `alignment`
 * instead, and the query assembler orders the outermost query by it.
 */
function densify(
	inner: SelectQuery,
	aliases: string[],
	plan: DensePlan,
	window: BinWindow | null = null,
	gaps: readonly string[] = [],
	/** An alias to write the band bin's key under (MarkConfig.padKey), or null. */
	keyAlias: string | null = null,
	/**
	 * The series a path mark's topN ranked (MarkConfig.rankedSeries), or null:
	 * a series of it with no row in the aggregate was left out by the topN, and
	 * is padded as a gap, not as a line at zero.
	 */
	rankedSeries: string | null = null
): SelectQuery {
	const { band, dim, cross, bins } = plan;
	const crossAlias = new Map(cross.map(([key], i) => [key, `k${i}`]));
	for (const [key, kept] of plan.shared) crossAlias.set(key, crossAlias.get(kept)!);
	const binOf = new Map(bins);
	const select: Record<string, ExprNode> = {};
	for (const alias of aliases) {
		const crossed = crossAlias.get(alias);
		const bin = binOf.get(alias);
		if (alias === keyAlias) {
			// The bin's key itself: what a table keyed by its bin is grouped by.
			select[alias] = rawSql('d.k') as ExprNode;
		} else if (isWindowTimeColumn(alias)) {
			// A window's exact order value (sql/window-time.ts): a date or a
			// timestamp, so never a measure coalesced to 0, which is a type error
			// on one. Beside a channel of the padded time bins it is the bucket's
			// start, `d.k`, for a real row and a padded one alike: a padded bucket
			// stands in the window where its bucket is. Beside any other channel
			// no row is padded along it: as the row has it.
			const of = binOf.get(windowTimeChannel(alias));
			const padded = binOf.get(band);
			select[alias] = (
				of?.kind === 'time' && padded?.kind === 'time' && binKeySQL(of) === binKeySQL(padded)
					? rawSql('d.k')
					: rawSql(`a.${column(alias)}`)
			) as ExprNode;
		} else if (isBinEdgeColumn(alias)) {
			// A time bin's exact edge (sql/bin's BIN_EDGE_PREFIX): of the slot's
			// bucket, real row and padded alike, as the edge beside it. Of
			// another bin than the padded one, no row is padded along it: as the
			// row has it. Never a measure coalesced to 0.
			const of = binOf.get(binEdgeChannel(alias));
			const padded = binOf.get(band);
			select[alias] = (
				of?.kind === 'time' && padded?.kind === 'time' && binKeySQL(of) === binKeySQL(padded)
					? rawSql(binEdgeExactSQL(of, 'd.k'))
					: rawSql(`a.${column(alias)}`)
			) as ExprNode;
		} else if (bin) {
			// Every row's edge from its bin index, real and padded alike, so the
			// edges are the same bits on every update: they are what tells the
			// renderer the row set has not changed (alignmentKey).
			select[alias] = rawSql(binEdgeSQL(bin, 'd.k')) as ExprNode;
		} else if (alias === band) {
			// REAL, as the inner query's id columns are: an INTEGER column would
			// reach the GPU through a copy, and hand the renderer other bits than
			// a preagg read, which keeps the REAL ids.
			select[alias] = rawSql(`CAST(d."id" AS REAL)`) as ExprNode;
		} else if (crossed) {
			// Another group key, enumerated from its own dim: the padded row for a
			// missing (category, series) pair carries that series' real id.
			select[alias] = rawSql(`CAST(${crossed}."id" AS REAL)`) as ExprNode;
		} else if (alias.startsWith(OTHER_MEMBER_PREFIX)) {
			// Other's member lists: NULL on a padded row, as on every row but
			// Other's. Never COALESCEd to 0 like a measure, which is a type error on
			// a list.
			select[alias] = rawSql(`a.${column(alias)}`) as ExprNode;
		} else if (!bins && plan.identity[alias]?.dim === dim) {
			// Same dim as the band, so this channel IS the category — the ordinary
			// "colour the bars by their own category" chart. Its value for a row
			// with no data is not unknown, it is that category's id, so take it
			// from the dim like the band does.
			//
			// This is what keeps a DEPARTING bar its colour. It is still on screen
			// while it shrinks, and a sentinel would turn it grey on the frame its
			// data disappeared — the one frame where the colour matters most.
			select[alias] = rawSql(`CAST(d."id" AS REAL)`) as ExprNode;
		} else if (plan.identity[alias]) {
			// A category id from some OTHER field that is not a group key — an
			// aggregate over ids. There is no correct value for a row with no data,
			// so the absent sentinel it is. Never 0, which is a real category: it
			// would enter the colour scale's domain, shift every palette rank after
			// it, and repaint bars that had not changed.
			select[alias] = sqlTag`COALESCE(a.${column(alias)}, CAST(-1 AS REAL))` as ExprNode;
		} else if (gaps.includes(alias)) {
			// A measure with no value over no rows (a mean, a minimum), on a mark
			// that draws rows as points along a path: a gap, which the path
			// renderers break on. 0 there is a point at zero that no data put there.
			select[alias] = sqlTag`COALESCE(a.${column(alias)}, 'NaN'::REAL)` as ExprNode;
		} else {
			// A measure. 0 is the point: it is what makes a departing bar shrink to
			// nothing rather than vanish.
			select[alias] = sqlTag`COALESCE(a.${column(alias)}, 0)` as ExprNode;
		}
	}
	// Only when a ranking transform actually published one. Most marks have no
	// rank column, and projecting it unconditionally is a binder error.
	//
	// It cannot be left to the loop above either: that coalesces to 0, and 0 is
	// the BEST rank, so every padded row would sort to the front.
	if (aliases.includes(RANK_COLUMN)) {
		// NaN, not NULL and not 0, for a padded row — "returned but not displayed".
		//
		// This is the ONLY thing that keeps a padded row off a topN axis: past the
		// cutoff, a synthetic id another mark reserved, an id from another table
		// sharing the field's dim. All three are rows the join added, and all
		// three get NaN here. It survives to JS because every channel coalesces
		// NULL to NaN: DataAccessor's zero-copy path requires nullCount == 0, and a
		// nullable column would arrive with whatever its values buffer holds —
		// usually 0, the best rank.
		select[RANK_COLUMN] = sqlTag`COALESCE(CAST(a.${column(
			RANK_COLUMN
		)} AS REAL), 'NaN'::REAL)` as ExprNode;
	}

	// Every other group key is crossed in, so a missing PAIR comes back, not only
	// a missing category. Each key's ids get -1 appended: a row whose series is
	// NULL carries -1, and a join over the dim's ids alone would drop it.
	const joins = cross
		.map(
			([key, keyDim], i) =>
				` CROSS JOIN (SELECT "id" FROM ${padIds(plan.identity[key], keyDim)} UNION ALL SELECT -1) AS k${i}`
		)
		.join('');
	const bandBin = binOf.get(band);
	const bandExact = binEdgeAlias(band);
	const bandOn = !bandBin
		? `a.${column(band)} = d."id"`
		: bandBin.kind === 'time' && aliases.includes(bandExact)
			? // By the band's exact edge, not its f32: far from the origin many
				// buckets share an edge's f32. The slot's edge by the same SQL as
				// the row's (from the instant's microseconds, so a bucket of a
				// column WITH TIME ZONE beside a slot's plain TIMESTAMP is the same
				// instant), the same double to the bit (docs/duckdb-upgrade.md).
				`a.${column(bandExact)} = ${binEdgeExactSQL(bandBin, 'd.k')}`
			: binMatch(bandBin, `a.${column(band)}`);
	const on = [bandOn, ...cross.map(([key], i) => `a.${column(key)} = k${i}."id"`)].join(' AND ');
	// A binned axis with a window pads only the window's bins, and the LEFT JOIN
	// from them returns only those: the result is the window.
	const source = bandBin ? binSource(bandBin, window) : `${padIds(plan.identity[band], dim)} AS d`;

	// The series a path's topN left out: padded as gaps in their positional
	// measures, so no line or stack band at zero stands in for them. Decided
	// from the aggregate the padding joins (every row the topN kept), not from
	// the bins returned: a topN mark reads its whole extent before padding
	// (QueryEngine drops its window's source filter), so a series kept but
	// without data in the window stays a line at zero. A preagg table under a
	// topN is never padded (TransformCompiler.padRows), so its reads decide the
	// same. A CTE, read by the join and by this, so the aggregate runs once.
	const rankedAt = rankedSeries ? crossAlias.get(rankedSeries) : undefined;
	if (rankedAt) {
		const kept = `${rankedAt}."id" IN (SELECT ${column(rankedSeries!)} FROM __dense_in)`;
		for (const alias of measureAliases(aliases, plan)) {
			if (!POSITIONAL_MEASURES.has(alias)) continue;
			select[alias] =
				sqlTag`CASE WHEN ${rawSql(kept)} THEN ${select[alias]} ELSE 'NaN'::REAL END` as ExprNode;
		}
		return Query.from(rawSql(`${source}${joins} LEFT JOIN __dense_in AS a ON ${on}`))
			.select(select)
			.with({ __dense_in: inner }) as SelectQuery;
	}
	return Query.from(rawSql(`${source}${joins} LEFT JOIN (${inner}) AS a ON ${on}`)).select(select);
}

/**
 * Most padded rows `dense()` will produce before refusing.
 *
 * The result is band x every other key's dim, so it multiplies. Measured on
 * native DuckDB over a 1M-row fact table: 10k padded rows cost under ~10 ms more
 * than the sparse query, 50k about 50 ms, and 1M (5000 categories x 20 series x
 * 10 facets) over a second. 10k covers a 5000-category topN and 500 categories
 * x 20 series. Past it the mark snaps instead of morphing, which is what it did
 * before any of this existed.
 */
export const DENSE_ROW_LIMIT = 10_000;

interface DensePlan {
	/**
	 * The channel joined against its dim, and that dim. For a binned axis, the
	 * first of its bin channels, and no dim.
	 */
	band: string;
	dim: string;
	/** A binned axis: its bin channels (the band first) and their bins. */
	bins: [string, BinPadding][] | null;
	/** Every other group key with a dim of its own, crossed in: [channel, dim]. */
	cross: [string, string][];
	/** Keys on the dim of one crossed in: [channel, the crossed key whose ids it takes] (binCross). */
	shared: [string, string][];
	identity: Record<string, ChannelIdentity>;
}

/**
 * The ids a channel pads from: the real ids its mark's own table holds (the
 * dim's real rows, every table's, before that table's are recorded), and its
 * own Other bucket.
 *
 * The dim spans every table and every mark registering the field. Padding from
 * all of it gave a chart a zero row, and a slot on its axis, for every
 * category only another table has, and for every other mark's Other bucket: a
 * sorted mark with no topN ranked another mark's bucket like a category, and
 * drew an empty "Other" once that mark had reserved it (timing-dependent: it
 * depends on which mark's query ran first). A bucket is a synthetic row
 * (`label` set); the mark's own is `otherId`, which its Other row needs a
 * padding row for. A real category labelled "Other" is a real row.
 */
function padIds(id: ChannelIdentity | undefined, dim: string): string {
	// A mark that drops NULL pads no row for it: its rows were filtered out.
	const notNull = id?.dropNullId != null ? ` AND "id" <> ${id.dropNullId}` : '';
	const real = id?.present
		? `SELECT "id" FROM ${ident(id.present)} WHERE TRUE${notNull}`
		: `SELECT "id" FROM ${ident(dim)} WHERE "label" IS NULL${notNull}`;
	if (id?.otherId == null) return `(${real})`;
	return `(${real} UNION ALL SELECT "id" FROM ${ident(dim)} WHERE "id" = ${id.otherId})`;
}

/**
 * Whether `dense()` applies to a query with these aliases, and how.
 *
 * The one place its conditions live. Refuses — returns null — when padding
 * would make a claim that is false:
 *
 * - **Not grouped.** A raw mark has many rows per category; padding it aligns
 *   nothing. Raw marks show rows of a static file and have nothing to morph.
 * - **Not exactly one dimmed positional axis** among the aliases. A heatmap
 *   would need both, which is the cross product again, and is not built.
 * - **A group key with no dim.** Its values cannot be enumerated, so its
 *   missing combinations cannot be padded; padding it as a measure would
 *   misalign rather than align.
 * - **Too many rows.** See DENSE_ROW_LIMIT.
 */
function densePlan(
	aliases: string[],
	config: MarkConfig | undefined,
	enabled: boolean,
	reported?: Set<string>
): DensePlan | null {
	// Say once, per mark, why a mark that LOOKS like it should morph will not.
	//
	// A refusal is silent on screen: the bars still draw, with the right
	// values, and simply snap between updates instead of travelling. That is
	// the failure this whole line of work is easiest to miss — safer than
	// wrong numbers and much harder to notice — so the reason is stated rather
	// than left to be re-derived from these conditions.
	//
	// Only for a mark that plainly meant to: one dimmed positional axis, and
	// then something else in the way. The silent returns below are the cases
	// where padding was never on the table — a scatter with two continuous
	// axes, a raw ungrouped mark, a mark whose identity has not landed yet —
	// and announcing those would be noise on every chart in the library.
	const say = (reason: string) => {
		if (!reported) return;
		const key = `${config?.table ?? '?'}:${reason}`;
		if (reported.has(key)) return;
		reported.add(key);
		console.info(
			`[dense] ${reason} Categories or bins on this mark will snap between updates ` +
				`rather than morphing, and one leaving will vanish rather than shrink out.`
		);
	};

	if (!enabled) return null;

	// Stated by whoever built the select, because it cannot be recovered from
	// the query by the time this runs: topN has already wrapped it, and the
	// GROUP BY is several levels down.
	const groupKeys = config?.groupKeys;
	if (!groupKeys) return null;

	// A histogram: its bins are enumerable like a dim's ids.
	const binned = binPlan(aliases, groupKeys, config, say);
	if (binned !== undefined) return binned;

	const identity = config?.identity;
	if (!identity) return null;

	const candidates = aliases.filter((ch) => identity[ch]?.positional);
	if (candidates.length !== 1) {
		if (candidates.length > 1) {
			say(
				`${candidates.length} categorical positional axes (${candidates.join(', ')}), and ` +
					`padding is defined for one.`
			);
		}
		return null;
	}
	const band = candidates[0];
	const { dim, size } = identity[band];
	if (!dim || !groupKeys.includes(band)) {
		if (!dim) say(`"${band}" has no dim to join against.`);
		else say(`"${band}" is not a GROUP BY key, so its rows are not one per category.`);
		return null;
	}

	const cross: [string, string][] = [];
	// Padded rows: the band's categories, times each crossed key's ids plus -1.
	let rows = size;
	for (const key of groupKeys) {
		if (key === band || !aliases.includes(key)) continue;
		const keyIdentity = identity[key];
		if (!keyIdentity) {
			say(`the group key "${key}" has no dim, so its missing combinations cannot be enumerated.`);
			return null;
		}
		// A key from the band's own dim is the category again, not a new axis.
		if (keyIdentity.dim === dim) continue;
		cross.push([key, keyIdentity.dim]);
		rows *= keyIdentity.size + 1;
	}
	if (rows > DENSE_ROW_LIMIT) {
		say(
			`padding would produce about ${rows} rows, over the ${DENSE_ROW_LIMIT} limit ` +
				`(${size} categories${cross.length > 0 ? ` across ${cross.length + 1} group keys` : ''}).`
		);
		return null;
	}

	return { band, dim, cross, shared: [], bins: null, identity };
}

/**
 * What a binned axis's bins are crossed with when padded: every other group
 * key, each with its dim, and the rows that makes per bin (each key's ids plus
 * the absent one). `missing` names a key with no dim, which cannot be
 * enumerated; null before identity setup, when a key that will have a dim has
 * none yet.
 *
 * Two keys of one dim (an area's `fill` and `by` on one field) are one key:
 * crossed, all but the rows where they agree would be empty. `shared` holds
 * the second with the one kept, whose ids it takes. Never the facet, whose rows
 * a grid reads as so many series in EVERY facet: left out of the cross, each
 * facet would hold another series.
 *
 * One derivation for `dense()`'s row limit and for the bound a path mark's
 * lifecycle puts on its bins (`binLimit`), so the two cannot disagree.
 */
export function binCross(
	groupKeys: readonly string[],
	aliases: readonly string[],
	identity: Record<string, ChannelIdentity> | null | undefined,
	binned: ReadonlySet<string>
):
	| { cross: [string, string][]; shared: [string, string][]; rowsPerBin: number }
	| { missing: string }
	| null {
	const cross: [string, string][] = [];
	const shared: [string, string][] = [];
	let rowsPerBin = 1;
	for (const key of groupKeys) {
		if (binned.has(key) || !aliases.includes(key)) continue;
		if (!identity) return null;
		const keyIdentity = identity[key];
		if (!keyIdentity) return { missing: key };
		const kept =
			key === FACET_CHANNEL
				? undefined
				: cross.find(([other, dim]) => other !== FACET_CHANNEL && dim === keyIdentity.dim);
		if (kept) {
			shared.push([key, kept[0]]);
			continue;
		}
		cross.push([key, keyIdentity.dim]);
		rowsPerBin *= keyIdentity.size + 1;
	}
	return { cross, shared, rowsPerBin };
}

/**
 * The most bins a binned axis can have and still be padded, with these group
 * keys beside it: the row limit over the rows per bin. Infinity when nothing
 * says (no identity yet, a key with no dim: padding refuses those by itself),
 * and when the cross product alone passes the limit, where no bin count helps.
 */
export function binLimit(
	groupKeys: readonly string[],
	identity: Record<string, ChannelIdentity> | null | undefined,
	binned: ReadonlySet<string>
): number {
	const crossed = binCross(groupKeys, groupKeys, identity, binned);
	if (crossed === null || 'missing' in crossed) return Infinity;
	const limit = Math.floor(DENSE_ROW_LIMIT / crossed.rowsPerBin);
	return limit >= 1 ? limit : Infinity;
}

/**
 * The plan for a binned axis: one row per bin, from the bins `bin()`
 * resolved, crossed with each other group key's ids as for a categorical band.
 * Null with nothing binned. Refuses, saying why, what it cannot enumerate: bins
 * on both axes (a 2D histogram) or beside a categorical axis, a group key with
 * no dim, and too many rows. A mark that spreads over its bands (a violin:
 * MarkConfig.bandSpread) is the one with a categorical axis beside its bins:
 * the band is then one more key, and each category a curve of its own. Silent while identity has not landed for a group
 * key that will get it.
 */
function binPlan(
	aliases: string[],
	groupKeys: string[],
	config: MarkConfig | undefined,
	say: (reason: string) => void
): DensePlan | null | undefined {
	const specs = config?.bins;
	if (!specs) return undefined;
	const bins = aliases
		.filter((ch) => specs[ch] && groupKeys.includes(ch))
		.map((ch) => [ch, specs[ch]] as [string, BinPadding])
		.sort((a, b) => a[1].offset - b[1].offset);
	if (bins.length === 0) return undefined;

	const identity = config?.identity ?? null;
	if (new Set(bins.map(([ch]) => ch[0])).size > 1) {
		say('Bins on both axes (a 2D histogram), and padding is defined for one.');
		return null;
	}
	const categorical = identity ? aliases.filter((ch) => identity[ch]?.positional) : [];
	if (categorical.length > 0 && !config?.bandSpread) {
		say(`A binned axis beside a categorical one (${categorical.join(', ')}).`);
		return null;
	}

	const binned = new Set(bins.map(([ch]) => ch));
	const window = config?.binWindow ?? null;
	const binCount = windowBinCount(bins[0][1], window);
	const crossed = binCross(groupKeys, aliases, identity, binned);
	// Before identity setup a series has no dim yet; it will.
	if (crossed === null) return null;
	if ('missing' in crossed) {
		say(
			`the group key "${crossed.missing}" has no dim, so its missing combinations cannot be enumerated.`
		);
		return null;
	}
	const { cross, shared } = crossed;
	const rows = binCount * crossed.rowsPerBin;
	if (rows > DENSE_ROW_LIMIT) {
		say(
			`padding would produce about ${rows} rows, over the ${DENSE_ROW_LIMIT} limit ` +
				`(${binCount} bins${window ? ' in the window' : ''}${cross.length > 0 ? ` across ${cross.length + 1} group keys` : ''}).`
		);
		return null;
	}
	return { band: bins[0][0], dim: '', cross, shared, bins, identity: identity ?? {} };
}

/**
 * Most rows `dense()` will produce when it pads a stack's band from the
 * band's own values (`stackBandPlan`). Its own limit, above DENSE_ROW_LIMIT:
 * such a result is drawn as runs and morphs by resampling, so it is not
 * bound by what a grid's row-for-row morph was measured for, and five years
 * of days by ten series (18 250 rows) is an ordinary stacked area. Padding
 * was measured at about 50 ms more than the sparse query at 50 000 rows.
 * Tested IN the query: the rows are the data's distinct band values times
 * its series, which nothing knows before it runs.
 */
export const STACK_BAND_ROW_LIMIT = 50_000;

/** A stack's band padded from its own values: the band, the series, and whether cells are stacks of their own. */
interface StackBandPlan {
	band: string;
	series: string;
	faceted: boolean;
}

/**
 * Whether a STACK's rows are padded from the band's own values, and how.
 *
 * A stack is a running sum over the rows a band value HAS. `dense()` gives a
 * categorical band every series from its dim, and a binned band from its
 * bins; a band grouped on as it is (a date, a number: `x="date"`,
 * `y={sum(…)}`) is neither, so it was not padded at all, and a series with no
 * row at a band value had no vertex there: its band ran straight from its
 * last row to its next and did not sit on the bands under it.
 *
 * So, for a mark that stacks, and only then (an unstacked line has no
 * observation where it has no row, and must not be given one at zero): the
 * band values and the series the AGGREGATE has, crossed. Not the series'
 * dim: a series a filter or a topN left out has no row at all and stays out.
 *
 * Null when it does not apply: no stack, the band or the series not group
 * keys of this select, a band that IS categorical or binned (the other plans'
 * business, refused or not), or another group key in the rows.
 */
function stackBandPlan(
	aliases: string[],
	config: MarkConfig | undefined,
	stack: 'y' | 'x' | null
): StackBandPlan | null {
	if (!stack) return null;
	const groupKeys = config?.groupKeys;
	if (!groupKeys) return null;
	const band = config?.[stack === 'y' ? 'x' : 'y'];
	const series = stackSeriesOf(config);
	if (typeof band !== 'string' || typeof series !== 'string' || band === series) return null;
	if (!aliases.includes(band) || !aliases.includes(series)) return null;
	if (!groupKeys.includes(band) || !groupKeys.includes(series)) return null;
	if (config?.identity?.[band]?.positional) return null;
	const bins = config?.bins;
	if (bins && aliases.some((alias) => bins[alias])) return null;
	for (const key of groupKeys) {
		if (key !== band && key !== series && key !== FACET_CHANNEL && aliases.includes(key))
			return null;
	}
	return { band, series, faceted: aliases.includes(FACET_CHANNEL) };
}

/**
 * `inner` with a row for every (band value, series) it has, within a facet:
 * a missing one's measures 0, so the stack over them is whole.
 *
 * One statement, whichever way the limit goes: the padded rows when there
 * are at most STACK_BAND_ROW_LIMIT of them, `inner`'s own rows otherwise.
 * The aggregate is a materialized CTE, read by both branches and by the
 * count, so it runs once. Keys are matched with IS NOT DISTINCT FROM: a NULL
 * band or series is a value here, and `=` would drop its rows and pad it
 * again beside them.
 *
 * Not ordered here: this plan publishes no alignment, so the rows keep the
 * mark's own order (series, then band) and are read as runs.
 */
function padStackBand(
	inner: SelectQuery,
	aliases: string[],
	plan: StackBandPlan,
	identity: Record<string, ChannelIdentity> | null | undefined
): SelectQuery {
	const band = column(plan.band).toString();
	const series = column(plan.series).toString();
	const facet = plan.faceted ? column(FACET_CHANNEL).toString() : null;
	const seriesDim = identity?.[plan.series]?.dim;
	const select = aliases.map((alias) => {
		const col = column(alias).toString();
		if (alias === plan.band) return `d.${col}`;
		if (alias === plan.series) return `k.${col}`;
		if (alias === FACET_CHANNEL) return `d.${col}`;
		if (alias === RANK_COLUMN) return `COALESCE(CAST(a.${col} AS REAL), 'NaN'::REAL) AS ${col}`;
		// Other's member lists: NULL on a padded row, never 0 (a list).
		if (alias.startsWith(OTHER_MEMBER_PREFIX)) return `a.${col}`;
		// The series again under another channel (a stroke by the same field).
		if (seriesDim && identity?.[alias]?.dim === seriesDim) return `k.${series} AS ${col}`;
		// A category id from another field: no value over no rows, never 0.
		if (identity?.[alias]) return `COALESCE(a.${col}, CAST(-1 AS REAL)) AS ${col}`;
		// A measure: nothing there, so the band has no thickness there.
		return `COALESCE(a.${col}, 0) AS ${col}`;
	});
	const keys = (table: string, key: string) =>
		`(SELECT DISTINCT ${facet ? `${facet}, ` : ''}${key} FROM __dense_in) AS ${table}`;
	const sameCell = facet ? `d.${facet} IS NOT DISTINCT FROM k.${facet}` : 'TRUE';
	const on = [
		`a.${band} IS NOT DISTINCT FROM d.${band}`,
		`a.${series} IS NOT DISTINCT FROM k.${series}`,
		...(facet ? [`a.${facet} IS NOT DISTINCT FROM d.${facet}`] : [])
	].join(' AND ');
	// A cell's rows are its band values times its series: summed over cells.
	const rows = facet
		? `(SELECT COALESCE(SUM(bx.n * bs.n), 0) FROM ` +
			`(SELECT ${facet}, count(*) AS n FROM (SELECT DISTINCT ${facet}, ${band} FROM __dense_in) GROUP BY ${facet}) AS bx ` +
			`JOIN (SELECT ${facet}, count(*) AS n FROM (SELECT DISTINCT ${facet}, ${series} FROM __dense_in) GROUP BY ${facet}) AS bs ` +
			`ON bx.${facet} IS NOT DISTINCT FROM bs.${facet})`
		: `((SELECT count(*) FROM (SELECT DISTINCT ${band} FROM __dense_in)) * ` +
			`(SELECT count(*) FROM (SELECT DISTINCT ${series} FROM __dense_in)))`;
	const fits = `${rows} <= ${STACK_BAND_ROW_LIMIT}`;
	const all = aliases.map((alias) => column(alias).toString()).join(', ');
	const body =
		`WITH __dense_in AS MATERIALIZED (${inner}) ` +
		`SELECT ${select.join(', ')} FROM ${keys('d', band)} JOIN ${keys('k', series)} ON ${sameCell} ` +
		`LEFT JOIN __dense_in AS a ON ${on} WHERE ${fits} ` +
		`UNION ALL SELECT ${all} FROM __dense_in WHERE NOT (${fits})`;
	return Query.from(rawSql(`(${body}) AS __dense_out`)).select(
		Object.fromEntries(aliases.map((alias) => [alias, column(alias)]))
	) as SelectQuery;
}

/**
 * Return a row for every category, not only the ones that survived.
 *
 * Added automatically to any mark with a categorical axis, and the reason it is
 * a default rather than an opt-in is that the alternative is a silent
 * discontinuity: a category filtered down to no rows simply drops out of the
 * GROUP BY, so its bar disappears between one update and the next with nothing
 * to animate and no way for a consumer to tell it apart from a category that
 * was never there.
 *
 * With it, absence is a VALUE — zero — so a bar shrinks to nothing and a
 * returning one grows back, and the row set is the same size and in the same
 * order on every update. That second property is what lets a mark hand its rows
 * to the GPU as an array indexed by category and morph between two of them.
 *
 * With a series or a facet, "every category" means every COMBINATION of group
 * key values, since those are what the rows are. When it refuses and why is
 * `densePlan`.
 *
 * `stack`: the direction of the stack that follows (`withDenseCategories`
 * says). A stack's band that is neither categorical nor binned is then
 * padded from its own values (`stackBandPlan`): for the stack to be whole,
 * not for rows to correspond, so that plan publishes no alignment and holds
 * no preagg table's padding.
 */
export function dense(options: { enabled?: boolean; stack?: 'y' | 'x' | null } = {}): SqlTransform {
	const enabled = options.enabled !== false;
	const stack = options.stack ?? null;
	// Per transform instance, so per mark: a refusal is reported once, not once
	// per query assembled. Both entry points below share it.
	const reported = new Set<string>();
	return {
		stage: 'sql',
		type: 'dense',
		spec: { transform: 'dense', ...(enabled ? {} : { enabled: false }) },
		/**
		 * The band, then every crossed key: the rows are exactly their cross
		 * product. Decided by the same plan `apply()` joins on, so a mark asking
		 * and the query agreeing are one derivation, not two.
		 */
		alignment(aliases: string[], config?: MarkConfig): string[] | null {
			const plan = densePlan(aliases, config, enabled, reported);
			return plan ? [plan.band, ...plan.cross.map(([key]) => key)] : null;
		},
		apply(query: SelectQuery, config?: MarkConfig) {
			// A preagg table built with padRows() below: its rows are already one
			// per category or bin, and only the order is left, which the query's
			// ORDER BY takes from alignment() as for any other read.
			const aliases = getSelectAliases(query);
			const window = config?.binWindow ?? null;
			const gaps = config?.gaps ?? [];
			// On a path, an empty absent series is left out: on either read, so a
			// preagg table's rows give what the base table's give.
			const finish = (padded: SelectQuery, plan: DensePlan | null) =>
				plan && config?.absentSeriesGap
					? hideEmptyAbsentSeries(padded, aliases, plan, gaps)
					: padded;
			if (config?.padded) {
				// Holding every bin of the extent: a window keeps its bins only.
				const plan =
					window || config.absentSeriesGap ? densePlan(aliases, config, enabled, reported) : null;
				const bandBin = window ? plan?.bins?.[0] : undefined;
				if (!bandBin) return finish(query, plan);
				const [alias, bin] = bandBin;
				const exact = binEdgeAlias(alias);
				const windowed = Query.from({ __window: query })
					.select(aliases)
					.where(
						rawSql(
							binWindowFilter(
								bin,
								column(alias).toString(),
								window!,
								aliases.includes(exact) ? column(exact).toString() : null
							)
						)
					) as SelectQuery;
				return finish(windowed, plan);
			}
			const plan = densePlan(aliases, config, enabled, reported);
			if (plan) {
				return finish(
					densify(query, aliases, plan, window, gaps, null, config?.rankedSeries ?? null),
					plan
				);
			}
			// Neither a categorical band nor a binned one. Before a stack, the
			// band's own values: see stackBandPlan.
			const own = enabled ? stackBandPlan(aliases, config, stack) : null;
			return own ? padStackBand(query, aliases, own, config?.identity) : query;
		},
		/**
		 * The rows apply() would add, as the padding of an empty result: the same
		 * join and the same rules for every channel, so a table built with them
		 * holds exactly what padding its reads would have added.
		 */
		padRows(aliases: string[], config?: MarkConfig) {
			// Silent: a table that cannot hold the whole extent's padding is not a
			// snap. Its reads pad themselves (over their window), and say so if
			// they cannot.
			const padKey = config?.padKey ?? null;
			const plan = densePlan(aliases, config, enabled);
			if (!plan) return null;
			// The key is of the bin the padding enumerates, or the rows cannot
			// carry it.
			const bandBin = padKey ? plan.bins?.find(([alias]) => alias === plan.band)?.[1] : null;
			if (padKey && (!bandBin || binKeySQL(bandBin) !== padKey.sql)) return null;
			const all = padKey ? [...aliases, padKey.alias] : aliases;
			const empty = Query.select(
				Object.fromEntries(all.map((alias) => [alias, rawSql('NULL')]))
			).where(rawSql('false')) as SelectQuery;
			return String(densify(empty, all, plan, null, [], padKey?.alias ?? null));
		},
		describe() {
			return 'Dense categories';
		}
	};
}

/**
 * Insert `dense()` where it has to run: after anything that drops categories,
 * before anything that wraps the result.
 *
 * Before a stack in particular. Stacking after densifying is correct — a zero
 * row contributes zero to a cumulative sum — while densifying after stacking
 * would join one row per category onto a result that has one row per category
 * PER SERIES, and collapse the series.
 */
export function withDenseCategories(transforms: Transform[], enabled = true): Transform[] {
	if (!enabled) return transforms;
	if (transforms.some((t) => t.type === 'dense')) return transforms;

	// A SQL stack: a JS one (engine: 'js') runs after the padding like any JS transform.
	const stackAt = transforms.findIndex((t) => t.type === 'stack' && t.stage === 'sql');
	// A binStat divides the padded grid's totals: the padding goes ahead of it
	// (and of a stack after it), with the stack's direction when there is one.
	const statAt = transforms.findIndex(isBinStatTransform);
	if (statAt !== -1 && (stackAt === -1 || statAt < stackAt)) {
		const stack = stackAt === -1 ? null : transforms[stackAt];
		const d = stack ? dense({ stack: stack.spec?.transform === 'stackX' ? 'x' : 'y' }) : dense();
		return [...transforms.slice(0, statAt), d, ...transforms.slice(statAt)];
	}
	if (stackAt === -1) {
		// Ahead of the JS transforms, which then see the padded grid: a smoothing
		// pass (kde) needs every bin, and a JS stack sums a missing row as none,
		// a padded one as zero, the same. SQL precedes JS, so this is the last
		// SQL step.
		const jsAt = transforms.findIndex((t) => t.stage === 'js');
		if (jsAt === -1) return [...transforms, dense()];
		return [...transforms.slice(0, jsAt), dense(), ...transforms.slice(jsAt)];
	}
	// Which way the stack runs: its band is the other axis's channel.
	const direction = transforms[stackAt].spec?.transform === 'stackX' ? 'x' : 'y';
	const d = dense({ stack: direction });
	return [...transforms.slice(0, stackAt), d, ...transforms.slice(stackAt)];
}
