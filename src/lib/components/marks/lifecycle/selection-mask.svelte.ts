/**
 * The selection, for a mark that draws its table's resident rows.
 *
 * A clause that filters the mark is either one the GPU evaluates over the
 * table's rows (an interval on a numeric column: a brush; a set of one
 * field's categories: a toggle or a legend) or one only the database can,
 * whose bits are read. Either way the mark stays on its columns and holds a
 * MASK, a bit a row, which its shader reads (TableMasks).
 *
 * A brush writes its clause on every pointer move. What runs then is one
 * walk over the clauses and the new bounds handed to the mask store; nothing
 * here allocates, and no effect downstream wakes unless the KIND of answer
 * changed.
 *
 * Knows a table and its rows, never a channel: any mark on resident rows can
 * hold one, and its state is its own, so a mark may hold more than one (over
 * different routes). Takes getters, not values, so what it reads is tracked
 * by whoever reads it. Which clauses make which mask is mask-shape.ts.
 */

import { untrack } from 'svelte';
import { column as sqlColumn } from '@uwdata/mosaic-sql';
import type { TableMask, TableMasks } from '$lib/gpu/TableMasks.svelte';
import type { DimValue } from '$lib/query-engine/categorical-identity';
import {
	NO_ROUTE,
	type Clause,
	type MarkRoute
} from '$lib/query-engine/CrossfilterSelection.svelte';
import type { FilterGroup } from '$lib/query-engine/FilterGroup.svelte';
import {
	f32AtLeast,
	f32AtMost,
	maskedClauseSql,
	pointOf,
	predicateSql
} from '$lib/query-engine/mask-clauses';
import type { QueryEngine } from '$lib/query-engine/QueryEngine';
import type { TableColumnSpec } from '$lib/query-engine/table-columns';
import { maskShapeOf, noteClause, noteOwn, sameNotes, type MaskShape } from './mask-shape';

export interface SelectionMaskHost {
	/** The table whose rows the mask is over. */
	readonly table: string;
	/**
	 * Whether the mark may draw resident rows at all, the selection aside.
	 * Read first by everything here: a mark that may not never walks the
	 * clauses, so a brush move costs it nothing.
	 */
	readonly eligible: () => boolean;
	/** The table's rows, or null when the mark is not eligible. */
	readonly rows: () => number | null;
	/** What the mark holds of the table, as a string; '' when nothing. The mask is held with it. */
	readonly columnsKey: () => string;
	/** The mark's own rows as one predicate over its table, or null: every row. */
	readonly ownPredicate: () => string | null;
	readonly filterGroup: FilterGroup;
	/** The route the selection reaches this mask by. */
	readonly route: () => MarkRoute;
	/** Whether a column of the table is a number (a stable function, for the walk). */
	readonly isNumericColumn: (column: string) => boolean;
	/** Whether a column of the table holds integers (stable, likewise). */
	readonly isIntegerColumn: (column: string) => boolean;
	readonly queryEngine: QueryEngine;
	/** The mask store's owner, or none: without one there is no mask. */
	readonly gpu: () => { readonly tableMasks: TableMasks } | null | undefined;
	/** Ask for a frame of the mark's charts: the frame is where a mask is computed. */
	readonly invalidate: () => void;
}

export class SelectionMask {
	#host: SelectionMaskHost;
	#destroyed = false;

	constructor(host: SelectionMaskHost) {
		this.#host = host;
	}

	/**
	 * Whether a category clause can be a set of identity ids over the mark's
	 * table: the field is dimmed for THIS table (a toggle on another table's
	 * field, or a dim not registered, is the database's), and every selected
	 * value has an id (a synthetic Other bucket has none in `ids`).
	 */
	#hasCategoryIds = (key: string, values: ReadonlySet<unknown>): boolean => {
		const engine = this.#host.queryEngine;
		if (engine.identitySqlFor(key) === null || !engine.identityCovers(key, this.#host.table)) {
			return false;
		}
		const ids = engine.peekIdentity(key)?.ids;
		if (!ids) return false;
		for (const value of values) if (!ids.has(value as DimValue)) return false;
		return true;
	};
	/** The walk's state: 0 nothing filters, 1 a clause does. */
	#walkMode = 0;
	#walkRoute: MarkRoute = NO_ROUTE;
	#visitMode = (clause: Clause, sourceId: string): void => {
		if (this.#walkMode === 1) return;
		if (this.#host.filterGroup.selection.applies(sourceId, clause, this.#walkRoute)) {
			this.#walkMode = 1;
		}
	};

	/**
	 * How the mark's selection reaches it now: no clause filters it, or the
	 * ones that do are a mask. Every clause can be: the GPU evaluates an
	 * interval or a set of categories itself, and the database gives the bits
	 * of any other (a time brush, a toggle over several fields, an Other
	 * bucket, a hand-written predicate).
	 *
	 * Walks the clauses whoever asks: ask only for an eligible mark.
	 */
	readonly mode: 'none' | 'mask' = $derived.by(() => {
		this.#walkRoute = this.#host.route();
		this.#walkMode = 0;
		this.#host.filterGroup.selection.forEach(this.#visitMode);
		return this.#walkMode === 0 ? 'none' : 'mask';
	});

	/**
	 * The clauses of the mask the mark is under, without their bounds: which
	 * sources, which columns. The SAME object while those stay the same (a
	 * brush moving), so the effect that holds the mask does not run.
	 */
	#shape: MaskShape | null = $derived.by(() => {
		// Eligibility first, as `masked`: the effects below read this for every
		// mark, and one that is not eligible must not walk the clauses.
		if (!this.#host.eligible()) return null;
		const own = this.#host.ownPredicate();
		if (own === null && this.mode !== 'mask') return null;
		const notes = this.#notes;
		notes.length = 0;
		if (own !== null) noteOwn(notes, own);
		this.#walkRoute = this.#host.route();
		this.#host.filterGroup.selection.forEach(this.#visitShape);
		const held = this.#shapeHeld;
		if (held && sameNotes(held.signature, notes)) return held;
		const shape = maskShapeOf(notes);
		this.#shapeHeld = shape;
		return shape;
	});
	#shapeHeld: MaskShape | null = null;
	/** The walk's notes (mask-shape.ts): reused. */
	#notes: string[] = [];
	#visitShape = (clause: Clause, sourceId: string): void => {
		if (!this.#host.filterGroup.selection.applies(sourceId, clause, this.#walkRoute)) return;
		const host = this.#host;
		noteClause(
			this.#notes,
			sourceId,
			clause,
			host.isNumericColumn,
			this.#hasCategoryIds,
			host.isIntegerColumn
		);
	};

	/** The mask held for `#shape`, or null. */
	#mask = $state.raw<TableMask | null>(null);
	/**
	 * The mask of the shape before this one, still held: drawn under until
	 * its successor's bits are computed, so a change of shape (a second brush,
	 * a toggle added) shows the selection as it was and never every row.
	 */
	#parked = $state.raw<{ mask: TableMask; release: () => void } | null>(null);
	/** A set clause's ids, for the store: reused, a click fills it. */
	#memberScratch: number[] = [];
	/** The selections last handed to `#sentFor`, a set clause: by the clause's own Set. */
	#membersSent = new Map<string, ReadonlySet<unknown>>();
	#sentFor: TableMask | null = null;
	/** The clauses whose SQL was last handed to `#sentFor`, a database clause. */
	#sqlSent = new Map<string, Clause>();

	/**
	 * Whether the mark is on its columns under a mask: it has a filter of its
	 * own or a clause filters it, and the mask could be read. When it could
	 * not (a predicate that does not bind to the table), the mark is a query
	 * result, as every filtered mark was.
	 */
	readonly masked: boolean = $derived.by(
		() =>
			// Eligibility first: a mark that is not eligible never walks the
			// clauses, so a brush move costs it nothing.
			this.#host.eligible() &&
			(this.#host.ownPredicate() !== null || this.mode === 'mask') &&
			!!this.#host.gpu() &&
			!this.#mask?.error
	);

	/** The mask whose bits are on the GPU: the one held, or the one kept from before a change of shape. */
	readonly drawn: TableMask | null = $derived.by(() => {
		const mask = this.#mask;
		if (mask?.ready) return mask;
		const parked = this.#parked?.mask;
		return parked?.ready ? parked : null;
	});

	/** The mask held for the clauses as they are, its bits computed or not. */
	get current(): TableMask | null {
		return this.#mask;
	}

	/** Whether the mask held for the clauses as they are has its bits. */
	get ready(): boolean {
		return this.#mask?.ready ?? false;
	}

	/** Why the mask held could not be read, if it could not. */
	get error(): TableMask['error'] | undefined {
		return this.#mask?.error;
	}

	/**
	 * Each clause that filters the mark, as its mask evaluates it
	 * (maskedClauseSql: an interval in f32, as the GPU compares it), pushed
	 * onto `where`. Read when asked, so a clause that just moved is in it.
	 * Not the mark's own predicate, which its caller has.
	 */
	clauseSql(where: string[]): void {
		const selection = this.#host.filterGroup.selection;
		const route = this.#host.route();
		selection.forEach((clause, sourceId) => {
			if (!selection.applies(sourceId, clause, route)) return;
			where.push(maskedClauseSql(clause, this.#host.isNumericColumn, this.#hasCategoryIds));
		});
	}

	/**
	 * Create the effects that hold the mask and hand it its bounds. Called
	 * once, by the owner, where they belong in its own effects' order: after
	 * the ones that hold its columns, before the one that registers it.
	 */
	effects(): void {
		// The mask: held for the set of clauses that filter the mark
		// (#shape), so a brush moving neither lets go of it nor asks for
		// it again. Its clauses' columns are the table's, read once.
		$effect(() => {
			const shape = this.#shape;
			if (!shape || this.#host.columnsKey() === '') return;
			return untrack(() => {
				const rows = this.#host.rows();
				const masks = this.#host.gpu()?.tableMasks;
				if (!masks || rows === null) return;
				const table = this.#host.table;
				const engine = this.#host.queryEngine;
				const specOf = new Map<string, TableColumnSpec>();
				for (let i = 0; i < shape.parts.length; i++) {
					const part = shape.parts[i];
					// The database's clauses read no column.
					if (part.axis >= 4) continue;
					specOf.set(
						shape.key[i].expr,
						part.axis === 3
							? {
									encoding: 'id',
									field: part.column,
									// A set clause is in the shape only with identity (#hasCategoryIds).
									keySql: engine.identitySqlFor(part.column)!,
									dim: engine.dimTableFor(part.column)
								}
							: { encoding: 'f32', expr: sqlColumn(part.column).toString() }
					);
				}
				const invalidate = this.#host.invalidate;
				const mask = masks.acquire(
					{
						table,
						tableVersion: engine.tableVersion(table),
						order: 'rowid',
						clauses: shape.key
					},
					rows,
					(expr) => (signal) => engine.readTableColumn(table, specOf.get(expr)!, { signal }),
					invalidate,
					// The mark's own filter: read by the store when no mask has it yet.
					(sql) => (signal) => engine.readTableMask(table, sql, { signal })
				);
				this.#mask = mask;
				return () => {
					if (this.#mask === mask) this.#mask = null;
					const release = () => masks.release(mask, invalidate);
					// Kept until its successor is ready (the effect below lets go
					// of it). One that never had bits is let go of now, and what
					// was kept before it stays: it is still the last selection drawn.
					if (this.#destroyed) {
						this.#parked?.release();
						this.#parked = null;
						release();
					} else if (mask.ready) {
						this.#parked?.release();
						this.#parked = { mask, release };
					} else release();
				};
			});
		});

		// The mask before a change of shape is let go of when its successor has
		// its bits (or cannot), and at once when no mask follows.
		$effect(() => {
			const parked = this.#parked;
			if (!parked) return;
			const next = this.#mask;
			// `next` can be the parked mask itself: a shape left and come back to
			// before its successor was ready re-acquires the same mask, which is
			// then held twice. It is ready: the parked hold goes like any other.
			if (this.#shape && !(next && (next.ready || next.error))) return;
			untrack(() => {
				parked.release();
				if (this.#parked === parked) this.#parked = null;
			});
		});

		// The mask's bounds, on every clause change (a brush move): rounded
		// inwards to f32 and handed to the store, which uploads nothing here
		// and asks for a frame only when they moved.
		$effect(() => {
			const mask = this.#mask;
			const shape = this.#shape;
			const masks = this.#host.gpu()?.tableMasks;
			if (!mask || !shape || !masks) return;
			const selection = this.#host.filterGroup.selection;
			const engine = this.#host.queryEngine;
			for (let i = 0; i < shape.parts.length; i++) {
				const part = shape.parts[i];
				// Its own filter is read by the store, from the key.
				if (part.axis === 5) continue;
				const clause = selection.get(part.sourceId);
				if (part.axis === 4) {
					// The database's: its predicate, read as the mask's words. One
					// read a clause, in the store, whichever mark hands it over
					// first; the same clause again is nothing.
					if (!clause || (this.#sentFor === mask && this.#sqlSent.get(part.id) === clause)) {
						continue;
					}
					this.#sendingTo(mask);
					this.#sqlSent.set(part.id, clause);
					const sql = predicateSql(clause);
					const table = this.#host.table;
					masks.setSql(mask, part.id, sql, (signal) =>
						engine.readTableMask(table, sql, { signal })
					);
					continue;
				}
				if (part.axis === 3) {
					// A set: the ids of the selected values, when the toggle changes.
					const ids = engine.peekIdentity(part.column)?.ids;
					const values = clause?.categorical?.values;
					if (!ids || !values) continue;
					// The same selection as last handed over (this runs on every
					// brush move beside it): nothing to build or compare.
					if (this.#sentFor === mask && this.#membersSent.get(part.id) === values) continue;
					this.#sendingTo(mask);
					this.#membersSent.set(part.id, values);
					const members = this.#memberScratch;
					members.length = 0;
					for (const value of values) {
						const id = ids.get(value as DimValue);
						if (id !== undefined) members.push(id);
					}
					masks.setMembers(mask, part.id, members);
					continue;
				}
				// A toggle's one value: the interval from it to itself.
				const point = clause ? pointOf(clause, this.#host.isIntegerColumn) : null;
				if (point !== null) {
					masks.setBounds(mask, part.id, point, point);
					continue;
				}
				const schema = clause?.schema;
				if (!schema) continue;
				const values = (
					part.axis === 0 ? schema.values : part.axis === 1 ? schema.xValues : schema.yValues
				) as number[] | undefined;
				if (!values || values.length !== 2) continue;
				masks.setBounds(mask, part.id, f32AtLeast(values[0]), f32AtMost(values[1]));
			}
		});
	}

	/** What was sent is remembered per mask: another mask starts with nothing sent. */
	#sendingTo(mask: TableMask): void {
		if (this.#sentFor === mask) return;
		this.#sentFor = mask;
		this.#membersSent.clear();
		this.#sqlSent.clear();
	}

	/**
	 * The owner is going. Before its effects are torn down: the mask held is
	 * then let go of in their cleanup and not kept for a successor.
	 */
	destroy(): void {
		this.#destroyed = true;
		// A mask kept for a successor that will not come.
		this.#parked?.release();
		this.#parked = null;
	}
}
