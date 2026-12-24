import type { ExprNode, SelectQuery } from '@uwdata/mosaic-sql';
import type { Transform, SqlTransform, JsTransform, MarkConfig, ScaleMap } from '$lib/types';
import type { DataAccessor } from '$lib/data/DataAccessor';

/**
 * SQL transforms that give the same rows over a table holding its padding as
 * padding gives their result: row filters (applied to the table's build), and
 * what runs after padding (rank, stack, normalize, the fit's extent, the lane).
 */
const PAD_SAFE = new Set([
	'dense',
	'filter',
	'rank',
	'stack',
	'normalize',
	'binStat',
	'fitExtent',
	'laneCode'
]);

export class TransformCompiler {
	transforms: Transform[];
	sqlTransforms: SqlTransform[];
	jsTransforms: JsTransform[];
	/**
	 * Mark context forwarded to SQL transforms at query assembly time.
	 * The same object the mark lifecycle passes to applyToData(); SQL
	 * transforms need it for the same reason JS ones do (barx axis swap,
	 * y → y2 alias resolution for extent-based marks).
	 */
	markConfig: MarkConfig | undefined;
	/**
	 * Whether any SQL transform computes a measure wider than a REAL
	 * (SqlTransform.realOutputs: stack, normalize, binStat). Without one, a
	 * mark's read has nothing to cast back, and query assembly skips the
	 * question: asked on every brush move for every mark.
	 */
	readonly hasRealOutputs: boolean;
	/** The SQL transforms whose SQL follows state read at assembly (paramKey). */
	readonly #dynamic: SqlTransform[];
	/** The facts last merged over the mark config, and the result (#configFor). */
	#mergedFacts: Partial<MarkConfig> | undefined;
	#mergedFrom: MarkConfig | undefined;
	#merged: MarkConfig | undefined;

	constructor(transforms: Transform[] = [], markConfig?: MarkConfig) {
		this.transforms = transforms;
		this.markConfig = markConfig;

		// Separate by stage
		this.sqlTransforms = transforms.filter((t): t is SqlTransform => t.stage === 'sql');
		this.jsTransforms = transforms.filter((t): t is JsTransform => t.stage === 'js');
		this.hasRealOutputs = this.sqlTransforms.some((t) => !!t.realOutputs);
		this.#dynamic = this.sqlTransforms.filter(
			(t) => !!t.paramKey || !!Object.getOwnPropertyDescriptor(t, 'spec')?.get
		);

		// Validate ordering (SQL must come before JS)
		this.#validateStaging();
	}

	#validateStaging(): void {
		let precedingJS: string | null = null;

		for (const transform of this.transforms) {
			if (transform.stage === 'js') {
				precedingJS = transform.type;
			} else if (transform.stage === 'sql' && precedingJS) {
				throw new Error(
					`Invalid transform order: SQL transform "${transform.type}" appears after JS transform ` +
						`"${precedingJS}". Move ${transform.type}() before ${precedingJS}() in the transforms array.`
				);
			}
		}
	}

	/**
	 * Apply the SQL transforms. `facts` are what is true of THIS query rather
	 * than of the mark — its GROUP BY keys, say — merged over the mark config for
	 * this call only, so the shared config object is never written per query.
	 */
	applyToQuery(
		query: SelectQuery,
		facts?: Partial<MarkConfig>,
		/** The row filters are already in the table the query reads (a preagg table). */
		options?: { skipRowFilters?: boolean }
	): SelectQuery {
		let result = query;
		const config = this.#configFor(facts);

		for (const transform of this.sqlTransforms) {
			if (options?.skipRowFilters && transform.where !== undefined) continue;
			try {
				result = transform.apply(result, config);
			} catch (error) {
				throw new Error(
					`Failed to apply ${transform.type} transform: ${(error as Error).message}`,
					{ cause: error }
				);
			}
		}

		return result;
	}

	/**
	 * The padding rows of this mark's queries (see SqlTransform.padRows), for a
	 * pre-aggregated table to hold, or null when they cannot live in a table.
	 *
	 * Only when padding is the last thing that changes which rows exist: every
	 * other SQL transform is one that runs the same over a padded table as over
	 * a padded result. A topN ranks before padding, so zero rows in its table
	 * would enter the ranking; anything else not listed is not known to be safe.
	 */
	padRows(aliases: string[], facts?: Partial<MarkConfig>): string | null {
		if (!this.sqlTransforms.every((t) => PAD_SAFE.has(t.type))) return null;
		const config = this.#configFor(facts);
		for (const transform of this.sqlTransforms) {
			const rows = transform.padRows?.(aliases, config);
			if (rows) return rows;
		}
		return null;
	}

	/**
	 * Whether a SQL transform filters on the groups' aggregates (`having`). Its
	 * condition names aggregates over the source rows, which a pre-aggregated table
	 * would recompute over its own groups: `count(*)` counts the table's groups, not
	 * the rows, so it gives a different answer with no error.
	 *
	 * Only the user-facing `having()` does this. The built-ins (topN, rank, stack,
	 * normalize, dense) add no HAVING: each wraps the grouped query in a subquery
	 * (`Query.from({ __topn_base: query })`) and adds window functions or joins, and
	 * those work the same on a preagg table's aggregated result, which is why a topN
	 * mark is served from preagg. The only CTE is assembleQuery's window wrapper for
	 * window aggregates, applied after the transforms. A test in transforms.test.ts
	 * fails if a built-in starts to emit a HAVING; this then has to know it.
	 *
	 * Supporting `having()` on a preagg table would mean rewriting its condition the
	 * way a select channel is rewritten (sufficient-statistics: collectAggregates,
	 * sufficientStats, rewrite; an aggregate not in the select adds a partial
	 * column) and applying it to the inner grouped query BEFORE the transforms wrap
	 * it, so it ends up inside their subquery as it does on the base table.
	 */
	hasHaving(): boolean {
		return this.sqlTransforms.some((t) => t.type === 'having');
	}

	/**
	 * The row predicates of the SQL transforms (`filter`), for a pre-aggregated
	 * table to be built with: its read cannot apply them (see SqlTransform.where).
	 * A row filter applies before grouping, so building the table with it gives the
	 * same rows the base query sees; only `filter()` is one (see hasHaving for the
	 * transforms that are not).
	 */
	rowFilters(): ExprNode[] {
		return this.sqlTransforms.flatMap((t) => (t.where === undefined ? [] : [t.where as ExprNode]));
	}

	/**
	 * Which channels a query with these aliases comes back aligned on, leading
	 * term first, or null. Asked with the same facts as `applyToQuery`, so the
	 * answer is about the query those transforms actually produce.
	 *
	 * NOT quite the same aliases, and the difference is worth knowing. Callers
	 * pass `Object.keys(selectDef)`, while inside `apply` a transform reads the
	 * query it is handed — which by then carries what earlier transforms added:
	 * topN's rank, stack's y0/y1. So the plan is one derivation asked over two
	 * alias sets.
	 *
	 * Benign today because the extra aliases appear in neither `identity` nor
	 * `groupKeys`, which is all `dense()` consults. A transform that added a
	 * channel carrying category ids would break the tie, and then these two have
	 * to be given the same list.
	 */
	alignment(aliases: string[], facts?: Partial<MarkConfig>): string[] | null {
		const config = this.#configFor(facts);
		for (const transform of this.sqlTransforms) {
			const order = transform.alignment?.(aliases, config);
			if (order) return order;
		}
		return null;
	}

	/**
	 * Every SQL transform's parameters as they are now.
	 *
	 * Read from a reactive context, this tracks any parameter given as a getter —
	 * `topN(() => count)` — so the caller can re-query when one changes. The query
	 * itself needs nothing more: transforms read their parameters when applied.
	 */
	get specs(): (Record<string, unknown> | undefined)[] {
		return this.sqlTransforms.map((transform) => transform.spec);
	}

	/**
	 * What the SQL transforms read when a query is assembled, beyond the query
	 * and the mark config: equal while `applyToQuery` would write the same SQL
	 * (SqlTransform.paramKey). '' for a mark with no such transform. Asked on
	 * every brush move by what keeps a query between moves (a preagg read's
	 * template), so that a getter's change remakes it whoever made the change.
	 */
	paramKey(): string {
		const dynamic = this.#dynamic;
		if (dynamic.length === 0) return '';
		let key = '';
		for (const t of dynamic) {
			key += (t.paramKey ? t.paramKey(this.markConfig) : JSON.stringify(t.spec)) + '\n\n';
		}
		return key;
	}

	/**
	 * The mark config with a query's facts over it. One assembly asks several
	 * questions with the same facts object (assembleQuery: the alignment, the
	 * REAL outputs), and gets the one merge: kept for the object last given,
	 * which its caller does not write to afterwards.
	 */
	#configFor(facts: Partial<MarkConfig> | undefined): MarkConfig | undefined {
		if (!facts) return this.markConfig;
		if (facts !== this.#mergedFacts || this.markConfig !== this.#mergedFrom) {
			this.#mergedFacts = facts;
			this.#mergedFrom = this.markConfig;
			this.#merged = { ...this.markConfig, ...facts } as MarkConfig;
		}
		return this.#merged;
	}

	/**
	 * Apply the JS transforms. `facts` are what is true of THIS result (its
	 * row layout), merged over the mark config for this call only, as for
	 * applyToQuery.
	 */
	applyToData(
		data: DataAccessor,
		config: MarkConfig,
		scales: ScaleMap = {},
		facts?: Partial<MarkConfig>
	): DataAccessor {
		let result = data;
		const merged = facts ? ({ ...config, ...facts } as MarkConfig) : config;

		for (const transform of this.jsTransforms) {
			try {
				result = transform.apply(result, merged, scales);
			} catch (error) {
				throw new Error(
					`Failed to apply ${transform.type} transform: ${(error as Error).message}`,
					{ cause: error }
				);
			}
		}

		return result;
	}

	/**
	 * The measure channels the SQL transforms compute wider than a REAL
	 * (SqlTransform.realOutputs), of a result with these aliases: what a mark's
	 * own read casts back at the end of its query.
	 */
	realOutputs(aliases: string[], facts?: Partial<MarkConfig>): string[] {
		const config = this.#configFor(facts);
		const out = new Set<string>();
		for (const transform of this.sqlTransforms) {
			for (const channel of transform.realOutputs?.(aliases, config) ?? []) {
				if (aliases.includes(channel)) out.add(channel);
			}
		}
		return [...out];
	}

	/** Channels a transform adds beyond the base select (e.g. stack's y0/y1) — SQL or JS stage. */
	getAdditionalChannels(): string[] {
		const channels: string[] = [];

		for (const transform of this.transforms) {
			if (transform.channels) {
				channels.push(...transform.channels);
			}
		}

		return channels;
	}

	hasStackTransform(): boolean {
		return this.transforms.some((t) => t.type === 'stack');
	}

	/**
	 * Whether a transform derives the measure on `axis`: a stack (on the axis
	 * of its channels, y0/y1 or x0/x1), a normalize or a binStat (on the mark's
	 * value axis). The axis then shows running sums, shares or densities, not
	 * the column.
	 */
	derivesAxis(axis: 'x' | 'y', valueAxis: 'x' | 'y'): boolean {
		return this.transforms.some((t) =>
			t.type === 'stack'
				? t.channels?.[0]?.[0] === axis
				: t.type === 'binStat'
					? ((t as { binStat?: { axis?: 'x' | 'y' } }).binStat?.axis ?? valueAxis) === axis
					: t.type === 'normalize' && valueAxis === axis
		);
	}

	/**
	 * The title a transform gives the mark's value axis (`density`, `rate` from
	 * a binStat), or undefined: the column's, as without it. A chart's label wins.
	 */
	axisTitle(axis: 'x' | 'y', valueAxis: 'x' | 'y'): string | undefined {
		const stat = this.transforms.find((t) => t.type === 'binStat') as
			| (Transform & { binStat?: { stat: string; axis?: 'x' | 'y' } })
			| undefined;
		// A violin's density is its width: its value axis names its categories.
		if (this.#configFor(undefined)?.bandSpread) return undefined;
		if (!stat?.binStat || (stat.binStat.axis ?? valueAxis) !== axis) return undefined;
		return stat.binStat.stat;
	}

	/**
	 * Whether a transform needs every bin of the result, not a bin window's: a
	 * density divides by the total of all of them (binStat). Such a mark is
	 * not windowed (Bins), and a window would not filter its source rows.
	 */
	needsWholeExtent(): boolean {
		return this.transforms.some(
			(t) =>
				t.type === 'binStat' && (t as { binStat?: { stat: string } }).binStat?.stat === 'density'
		);
	}

	/**
	 * Whether `axis` is in other units than the mark's value on it: a stack
	 * on it with offset 'expand' draws shares (0 to 1) while the value stays
	 * the measure (a count, a sum). A tooltip then writes the value as itself,
	 * not with the axis's format.
	 */
	rescalesAxis(axis: 'x' | 'y'): boolean {
		return this.transforms.some(
			(t) =>
				t.type === 'stack' &&
				t.channels?.[0]?.[0] === axis &&
				(t.spec as { offset?: string } | undefined)?.offset === 'expand'
		);
	}

	describe(): string {
		const parts: string[] = [];

		if (this.sqlTransforms.length > 0) {
			parts.push('SQL Pipeline:');
			for (const t of this.sqlTransforms) {
				parts.push(`  - ${t.describe?.() || t.type}`);
			}
		}

		if (this.jsTransforms.length > 0) {
			parts.push('JS Pipeline:');
			for (const t of this.jsTransforms) {
				parts.push(`  - ${t.describe?.() || t.type}`);
			}
		}

		return parts.join('\n');
	}

	hasSQLTransforms(): boolean {
		return this.sqlTransforms.length > 0;
	}

	hasJSTransforms(): boolean {
		return this.jsTransforms.length > 0;
	}

	/**
	 * Whether a transform cuts the categories (a topN). Not a topN on a path mark
	 * with no series to rank (MarkConfig.path without rankedSeries): it leaves the
	 * rows as they are, so the mark keeps its window's source filter and does not
	 * re-read its domains from every result for it.
	 */
	hasCategoryReducingTransforms(): boolean {
		if (this.markConfig?.path && !this.markConfig.rankedSeries) return false;
		return this.transforms.some((t) => t.type === 'topN');
	}

	/**
	 * Whether any category-reducing transform emits a synthetic "Other" row.
	 * That row exists in no table, so its band id has to be reserved at setup
	 * before the transform can write it.
	 */
	hasSyntheticOtherBucket(): boolean {
		return this.#otherTopN() !== undefined;
	}

	/** The `by` a topN Other bucket ranks by when stated explicitly, else null (its default). */
	otherBy(): string | null {
		const t = this.#otherTopN();
		const by = (t?.spec as { by?: unknown } | undefined)?.by;
		return typeof by === 'string' ? by : null;
	}

	/**
	 * The topN that writes an Other bucket, if any. None on a path mark that
	 * ranks its series (MarkConfig.rankedSeries): it keeps whole series and
	 * writes no Other, so no id is reserved for one.
	 */
	#otherTopN(): Transform | undefined {
		if (this.markConfig?.rankedSeries) return undefined;
		return this.transforms.find((t) => t.type === 'topN' && t.spec?.includeOthers === true);
	}

	getCategoryTransformKey(): string | null {
		const parts: string[] = [];
		for (const t of this.transforms) {
			if (t.type === 'topN') parts.push(t.describe?.() || t.type);
		}
		return parts.length > 0 ? parts.join('+') : null;
	}
}
