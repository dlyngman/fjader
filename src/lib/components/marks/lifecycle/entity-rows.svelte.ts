/**
 * Whether a mark with `by` is drawn as one dot an entity, and of what.
 *
 * Its table has a row an entity and a period (or an entity alone). It is
 * drawn by entity while at most one row each is GUARANTEED: each entity has
 * one row, or a clause that filters the mark holds a column to one value at
 * which none has two. Both are facts of the table, asked once a version
 * (QueryEngine), so a filter's change costs a walk over the clauses.
 *
 * Otherwise the mark draws its table's rows, as without `by`, and says so:
 * a warning on the chart where `by` asks for what the rows under the filter
 * are not, a line in the console where the mark is drawn some other way
 * (faceted, from a view) and its dots are right, only never travelling.
 *
 * Knows a table, never a mark type. Takes getters, as SelectionMask does.
 */

import { untrack } from 'svelte';
import { column as sqlColumn } from '@uwdata/mosaic-sql';
import type { RowsKey, RowTest } from '$lib/gpu/EntityColumns';
import type { TableColumn } from '$lib/gpu/TableColumns.svelte';
import type { TableMask } from '$lib/gpu/TableMasks.svelte';
import type { Clause, MarkRoute } from '$lib/query-engine/CrossfilterSelection.svelte';
import type { FilterGroup } from '$lib/query-engine/FilterGroup.svelte';
import { singleValueColumn } from '$lib/query-engine/mask-clauses';
import type { QueryEngine } from '$lib/query-engine/QueryEngine';
import type { TableEntities } from '$lib/query-engine/table-columns';
import { ENTITY_CHANNEL } from '$lib/query-engine/query-builder';

/**
 * The most entities drawn so: the most rows a morph has been measured to
 * carry. Past it the rows are drawn, and a change of filter does not travel.
 */
export const MAX_ENTITIES = 2_000_000;

/** The channel its slot column is held under (ResidentColumns): the query's too, where it groups by it. */
export const SLOT_CHANNEL = ENTITY_CHANNEL;

/** What a mark draws by entity from, beside its channels' columns. */
export interface EntityDraw {
	readonly key: RowsKey;
	/** The table's rows, and its entities. */
	readonly rows: number;
	readonly count: number;
	/** The table's slot column; null where the rows are a result's, which holds its own. */
	readonly slots: TableColumn | null;
	/** Which rows are in. */
	readonly test: RowTest;
}

export interface EntityRowsHost {
	readonly markId: string;
	readonly table: string;
	readonly by: string | null;
	readonly faceted: () => boolean;
	/** Whether the mark may draw resident rows, why not, or null: not known yet. */
	readonly path: () => { ok: true } | { ok: false; why: string } | null;
	/** The resident rows it draws now, with the slot column held beside them; null while it draws none. */
	readonly resident: () => { rows: number; slots: TableColumn | undefined } | null;
	/** Whether a mask says which rows are in, and the one for the clauses as they are. */
	readonly masked: () => boolean;
	readonly mask: () => TableMask | null;
	readonly filterGroup: FilterGroup;
	readonly route: () => MarkRoute;
	readonly isColumn: (column: string) => boolean;
	readonly isIntegerColumn: (column: string) => boolean;
	/**
	 * For a mark that aggregates by its entity (`by` in its GROUP BY): its other
	 * keys (keysBesideEntity). null: its rows are the table's own.
	 */
	readonly keys: readonly { channel: string; sql: string | null }[] | null;
	/**
	 * A mark that draws its query's result by entity though it does not
	 * aggregate (labels whose text is not the entity): its rows carry their
	 * slot, joined as a grouped query's is, and are one an entity by the
	 * filter, as a table's rows are. Absent: false.
	 */
	readonly queried?: boolean;
	/**
	 * Whether that query can join the slots to its groups (joinsIdsAfterGrouping):
	 * not with a window function or a having().
	 */
	readonly joins: () => boolean;
	/** And what else keeps its rows from being drawn one an entity (a band axis, a transform), or null. */
	readonly blocked: () => string | null;
	/** The rows of the result it holds, or null: none yet. */
	readonly result: () => number | null;
	readonly queryEngine: Pick<
		QueryEngine,
		'tableEntities' | 'entitiesUniqueAt' | 'entitySlots' | 'entityAttributes' | 'tableVersion'
	>;
	/** Say what is wrong on the chart, or that nothing is (null). */
	readonly report: (message: string | null) => void;
	/**
	 * The most entities the mark draws (the first, by slot), where it draws
	 * fewer than every one: labels, as many as a chart's text atlas holds.
	 * Past it the mark says so. Absent: every one.
	 */
	readonly atMost?: number;
}

/**
 * What is known of the rows under the filter.
 * - `one`: at most one an entity.
 * - `asking`: whether one column's values hold one row each is being asked.
 * - `open`: no clause holds a column to one value.
 * - `several`: one does, and some entity has two rows there.
 */
type Guarantee = 'one' | 'asking' | 'open' | 'several';

export class EntityRows {
	#host: EntityRowsHost;

	constructor(host: EntityRowsHost) {
		this.#host = host;
	}

	/** The table's entities, why they could not be counted, or null: not asked. */
	#facts = $state.raw<TableEntities | string | null>(null);
	/** By column: whether no entity has two rows at one of its values. */
	#uniqueAt = $state.raw<ReadonlyMap<string, boolean>>(new Map());
	/** Moves with a reload, so an answer of the rows before is not kept. */
	#epoch = 0;
	#consoleSaid: string | null = null;
	/** Grouped by the entity: the slot table its query joins, once made. */
	#slots = $state.raw<string | null>(null);
	/** And the channels an entity has several values of, in the table: none, or its result has rows to spare. */
	#varies = $state.raw<readonly string[]>([]);

	/**
	 * Whether the mark's query carries its entity, its slot joined to its rows:
	 * it aggregates by the entity, and so groups by it, or it draws its result
	 * by entity (`queried`).
	 */
	get grouped(): boolean {
		return this.#host.by !== null && (this.#host.keys !== null || !!this.#host.queried);
	}

	/** Drawn from its query's rows, not grouped: one an entity by the filter. */
	get #queriedRows(): boolean {
		return this.#host.keys === null && !!this.#host.queried;
	}

	/**
	 * The slot table a query grouped by the entity joins (QueryParts.idJoins), or
	 * null: not made yet, or not needed, its rows not being drawn one an entity.
	 */
	get slots(): string | null {
		return this.#slots;
	}

	get #expr(): string {
		return sqlColumn(this.#host.by!).toString();
	}

	/**
	 * Count the entities, in setup: before it is known whether there are few
	 * enough, the mark cannot say which columns it holds.
	 */
	async count(): Promise<void> {
		const { by, table, queryEngine, keys, joins, queried } = this.#host;
		if (by === null) return;
		const epoch = this.#epoch;
		let facts: TableEntities | string;
		let slots: string | null = null;
		let varies: string[] = [];
		if (!this.#host.isColumn(by)) facts = `"${table}" has no column "${by}"`;
		else {
			try {
				facts = await queryEngine.tableEntities(table, this.#expr);
				if (queried && !keys) {
					// Its rows carry their slot; whether one an entity is the filter's.
					const drawn = facts.count > 0 && facts.count <= MAX_ENTITIES;
					if (joins() && drawn && !this.#host.faceted()) {
						slots = await queryEngine.entitySlots(table, this.#expr);
					}
				} else if (keys) {
					const known = keys.filter((key) => key.sql !== null);
					const one = await queryEngine.entityAttributes(
						table,
						this.#expr,
						known.map((key) => key.sql!)
					);
					varies = keys.filter((key) => !one[known.indexOf(key)]).map((key) => key.channel);
					// Only where its rows are drawn one an entity: otherwise the query
					// groups by the entity all the same, and nobody reads its slot.
					const drawn = facts.count > 0 && facts.count <= MAX_ENTITIES && varies.length === 0;
					if (joins() && drawn && !this.#host.faceted()) {
						slots = await queryEngine.entitySlots(table, this.#expr);
					}
				}
			} catch (error) {
				facts = `its values could not be counted: ${error instanceof Error ? error.message : String(error)}`;
			}
		}
		if (epoch !== this.#epoch) return;
		this.#slots = slots;
		this.#varies = varies;
		this.#facts = facts;
	}

	/** The table's rows are other rows: everything is to be asked again. */
	reset(): void {
		this.#epoch++;
		this.#facts = null;
		this.#slots = null;
		this.#varies = [];
		this.#uniqueAt = new Map();
	}

	/** The column the mark's slot column is made of, or null: it holds none. */
	readonly slotSource: string | null = $derived.by(() => {
		const { by } = this.#host;
		const facts = this.#facts;
		if (by === null || facts === null || typeof facts === 'string' || this.grouped) return null;
		return facts.count > 0 && facts.count <= MAX_ENTITIES && !this.#host.faceted() ? by : null;
	});

	// The walk over the clauses: nothing is made a brush move.
	#walkRoute: MarkRoute | null = null;
	#walk: Guarantee = 'open';
	#walkAsk: string | null = null;
	#visit = (clause: Clause, sourceId: string): void => {
		if (this.#walk === 'one') return;
		const { filterGroup, isColumn, isIntegerColumn } = this.#host;
		if (!filterGroup.selection.applies(sourceId, clause, this.#walkRoute!)) return;
		const column = singleValueColumn(clause, isColumn, isIntegerColumn);
		if (column === null) return;
		const unique = this.#uniqueAt.get(column);
		if (unique) this.#walk = 'one';
		else if (unique === undefined) {
			this.#walk = 'asking';
			this.#walkAsk ??= column;
		} else if (this.#walk === 'open') this.#walk = 'several';
	};
	#walkClauses(): void {
		this.#walkRoute = this.#host.route();
		this.#walk = 'open';
		this.#walkAsk = null;
		this.#host.filterGroup.selection.forEach(this.#visit);
	}

	/** A word, so a brush moving wakes nothing that reads it. */
	#guarantee: Guarantee = $derived.by(() => {
		const facts = this.#facts;
		// Grouped by the entity, and by nothing an entity has two of: one row each.
		if (this.#host.keys) {
			return this.#host.joins() && this.#varies.length === 0 ? 'one' : 'several';
		}
		if (facts !== null && typeof facts !== 'string' && facts.unique) return 'one';
		this.#walkClauses();
		return this.#walk;
	});

	/** The column to ask about next, or null. */
	#toAsk: string | null = $derived.by(() => {
		if ((this.slotSource === null && !this.#queriedRows) || this.#guarantee !== 'asking') {
			return null;
		}
		this.#walkClauses();
		return this.#walkAsk;
	});

	/**
	 * `pending`: whether the mark is drawn by entity is not known, or its
	 * columns are not there yet: what is drawn stays. `rows`: it is not.
	 */
	readonly state: 'rows' | 'pending' | 'entities' = $derived.by(() => {
		if (this.#host.by === null) return 'rows';
		if (this.#queriedRows) {
			if (this.#facts === null) return 'pending';
			if (this.#slots === null || this.#host.blocked() !== null) return 'rows';
			if (this.#guarantee === 'open' || this.#guarantee === 'several') return 'rows';
			if (this.#guarantee === 'asking') return 'pending';
			return this.#host.result() === null ? 'pending' : 'entities';
		}
		if (this.#host.keys) {
			if (this.#facts === null) return 'pending';
			if (this.#slots === null || this.#host.blocked() !== null) return 'rows';
			return this.#host.result() === null ? 'pending' : 'entities';
		}
		const path = this.#host.path();
		if (path === null) return 'pending';
		if (path.ok === false || this.slotSource === null) return 'rows';
		if (this.#guarantee === 'open' || this.#guarantee === 'several') return 'rows';
		if (this.#guarantee === 'asking') return 'pending';
		if (!this.#host.resident()?.slots) return 'pending';
		return this.#host.masked() && !this.#host.mask() ? 'pending' : 'entities';
	});

	/** What to draw from, while it is drawn by entity. The same object until something in it changes. */
	readonly draw: EntityDraw | null = $derived.by(() => {
		if (this.state !== 'entities') return null;
		const { table, by, queryEngine } = this.#host;
		const key = { table, tableVersion: queryEngine.tableVersion(table), order: `by:${by}` };
		const { count } = this.#facts as TableEntities;
		if (this.grouped) {
			return { key, rows: this.#host.result()!, count, slots: null, test: { kind: 'all' } };
		}
		const { rows, slots } = this.#host.resident()!;
		const mask = this.#host.masked() ? this.#host.mask() : null;
		return {
			key,
			rows,
			count,
			slots: slots!,
			test: mask ? { kind: 'bits', bits: mask } : { kind: 'all' }
		};
	});

	/**
	 * What is wrong on the chart: `by` asks for what the rows are not. null:
	 * nothing. undefined: not known yet, so what was said stands, and a chart
	 * that loads or rebuilds flashes nothing.
	 */
	readonly problem: string | null | undefined = $derived.by(() => {
		const { by, table } = this.#host;
		const facts = this.#facts;
		if (by === null) return null;
		const path = this.#host.path();
		if (facts === null) return path?.ok === false ? null : undefined;
		const rows = 'Every row is drawn, and a change of filter does not animate.';
		if (typeof facts === 'string') return `by="${by}": ${facts}. ${rows}`;
		if (this.#host.keys) {
			if (this.#host.faceted() || this.#host.blocked() !== null) return null;
			if (!this.#host.joins()) {
				return (
					`by="${by}" cannot draw one dot a ${by} beside a window function or a having(). ` + rows
				);
			}
			if (this.#varies.length > 0) {
				const channels = this.#varies.join(' and ');
				return (
					`by="${by}" asks for one dot a ${by}, but some have more than one ${channels} in "${table}". ` +
					`${rows} Aggregate ${channels} (avg(), max()), or use a column with one value a ${by}.`
				);
			}
		} else if (this.#queriedRows) {
			if (this.#host.faceted() || this.#host.blocked() !== null) return null;
			if (!this.#host.joins()) {
				return (
					`by="${by}" cannot draw one dot a ${by} beside a window function or a having(). ` + rows
				);
			}
		} else {
			if (path === null) return undefined;
			if (path.ok === false || this.#host.faceted()) return null;
		}
		if (facts.count > MAX_ENTITIES) {
			return (
				`by="${by}" has ${facts.count.toLocaleString('en-US')} values, more than the ` +
				`${MAX_ENTITIES.toLocaleString('en-US')} that can be drawn as one dot each. ${rows}`
			);
		}
		if (this.#guarantee === 'asking') return undefined;
		if (this.#guarantee === 'open') {
			return (
				`by="${by}" asks for one dot a ${by}, but "${table}" has more than one row for some. ` +
				`${rows} Filter it to a single period.`
			);
		}
		if (this.#guarantee === 'several') {
			return (
				`by="${by}" asks for one dot a ${by}, but "${table}" has more than one row for some, ` +
				`even under the single value selected. ${rows}`
			);
		}
		const { atMost } = this.#host;
		if (atMost !== undefined && facts.count > atMost) {
			return (
				`by="${by}" has ${facts.count.toLocaleString('en-US')} values: only the first ` +
				`${atMost.toLocaleString('en-US')} are labelled.`
			);
		}
		return null;
	});

	/** Why `by` does nothing on a mark drawn some other way, for the console; null when it does. */
	readonly #inert: string | null = $derived.by(() => {
		if (this.#host.by === null) return null;
		const path = this.#host.path();
		if (this.#host.keys || this.#queriedRows) {
			return this.#host.faceted() ? 'its chart is faceted' : this.#host.blocked();
		}
		if (path?.ok === false) return path.why;
		return path && this.#host.faceted() ? 'its chart is faceted' : null;
	});

	/** Create the effects that ask and say. Called once, by the owner. */
	effects(): void {
		$effect(() => {
			const column = this.#toAsk;
			if (column === null) return;
			untrack(() => {
				const { table, queryEngine } = this.#host;
				const epoch = this.#epoch;
				const answer = (unique: boolean) => {
					if (epoch === this.#epoch) this.#uniqueAt = new Map(this.#uniqueAt).set(column, unique);
				};
				queryEngine
					.entitiesUniqueAt(table, this.#expr, sqlColumn(column).toString())
					// Not known is not guaranteed.
					.then(answer, () => answer(false));
			});
		});
		$effect(() => {
			const problem = this.problem;
			if (this.#host.by === null || problem === undefined) return;
			untrack(() => this.#host.report(problem));
		});
		$effect(() => {
			const why = this.#inert;
			if (why === null || why === this.#consoleSaid) return;
			this.#consoleSaid = why;
			console.info(
				`fjader: ${this.#host.markId} has by="${this.#host.by}", which does nothing here: ${why}. ` +
					`Its rows are drawn, and a change of filter does not animate.`
			);
		});
	}
}
