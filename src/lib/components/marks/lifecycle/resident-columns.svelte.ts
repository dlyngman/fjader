/**
 * A mark's table columns on the GPU (TableColumns), held while the mark may
 * draw its table's rows as they are.
 *
 * Whether it may is one rule (rawRowPath). STATIC eligibility is everything
 * but the selection: the columns are held for as long as that holds, so a
 * selection that makes the mark a query result for a while returns to
 * columns still on the GPU when it clears.
 *
 * Knows channels by name only: which they are, and what each holds, is its
 * owner's to say (resident-channels.ts). Takes getters, not values, so what
 * it reads is tracked by whoever reads it. Whether the columns are what the
 * mark DRAWS is not decided here (drawn-source.ts).
 */

import { untrack } from 'svelte';
import type { TableColumn, TableColumns } from '$lib/gpu/TableColumns.svelte';
import type { QueryEngine } from '$lib/query-engine/QueryEngine';
import {
	tableColumnExpr,
	type TableColumnSpec,
	type TableRows
} from '$lib/query-engine/table-columns';
import { maxResidentRows, rawRowPath, type RawRowFacts, type RawRowPath } from './raw-row-path';
import { columnsLanded, residentChannelSql, residentKey } from './resident-channels';

/** The columns held: one a channel, over the table's rows. */
export interface HeldColumns {
	/** The table's rows. */
	readonly rows: number;
	readonly columns: Readonly<Record<string, TableColumn>>;
	/**
	 * What each time channel's column counts from, in epoch seconds (its
	 * spec's `from`): the origin the GPU draws it through, which is the held
	 * column's own and not the mark's latest. A channel with none counts from 0.
	 */
	readonly from: Readonly<Record<string, number>>;
	/** The table's version the columns were read at. */
	readonly tableVersion: number;
}

/** What the mark's query is, for rawRowPath: all of it but the table and the channels. */
export type ResidentQueryFacts = Omit<
	RawRowFacts,
	'aggregated' | 'grouped' | 'windowed' | 'channels' | 'table' | 'maxRows' | 'filteredBySelection'
>;

export interface ResidentColumnsHost {
	readonly markId: string;
	readonly table: string;
	/**
	 * What each resident channel holds (residentSpecs), the reason the mark
	 * cannot be resident, or null: not known yet (before setup).
	 */
	readonly specs: () => Readonly<Record<string, TableColumnSpec>> | string | null;
	/** The table's rowid check, or null: not asked yet. */
	readonly tableRows: () => TableRows | null;
	/** Whether the mark's query aggregates, groups or has a window; null before it has one. */
	readonly queryShape: () => Pick<RawRowFacts, 'aggregated' | 'grouped' | 'windowed'> | null;
	/** The rest of what rawRowPath asks. Read only once everything before it is known. */
	readonly queryFacts: () => ResidentQueryFacts;
	readonly queryEngine: QueryEngine;
	/** The column store's owner, or none: without a device nothing is resident. */
	readonly gpu: () =>
		| {
				readonly device: { readonly limits: Parameters<typeof maxResidentRows>[0] } | null;
				readonly tableColumns: TableColumns;
		  }
		| null
		| undefined;
}

export class ResidentColumns {
	#host: ResidentColumnsHost;

	constructor(host: ResidentColumnsHost) {
		this.#host = host;
	}

	/** A column's read failed: the mark is a result from then on. */
	#failed = $state<string | null>(null);
	/** The columns held, or null: what the mark draws from. */
	#held = $state.raw<HeldColumns | null>(null);
	/**
	 * The next columns while they are read, the held ones still drawn: a time
	 * column read again at a new origin (the same instants), until every one
	 * has landed. Then they are held, together with their origins, and the
	 * old let go. Drawn in between, the mark would fall back to its query
	 * result for the read of the whole table, a frame or more each time.
	 */
	#incoming = $state.raw<HeldColumns | null>(null);
	/** The table refusal already said (console.info), so it is said once. */
	#refusalSaid: string | null = null;

	/**
	 * rawRowPath without the selection; null before setup. With `ok`, the
	 * mark's columns are held.
	 */
	readonly path: RawRowPath | null = $derived.by(() => {
		const specs = this.#host.specs();
		if (specs === null) return null;
		if (typeof specs === 'string') return { ok: false, why: specs };
		const shape = this.#host.queryShape();
		const table = this.#host.tableRows();
		if (!shape || !table) return null;
		if (this.#failed) return { ok: false, why: this.#failed };
		const device = this.#host.gpu()?.device;
		if (!device) return { ok: false, why: 'there is no WebGPU device' };
		return rawRowPath({
			...shape,
			...this.#host.queryFacts(),
			filteredBySelection: false,
			channels: residentChannelSql(specs),
			table,
			maxRows: maxResidentRows(device.limits)
		});
	});

	/**
	 * The columns as one string, so the effect that holds them runs again
	 * only when what is held would change: '' when none is.
	 */
	readonly key: string = $derived.by(() => {
		const path = this.path;
		const specs = this.#host.specs();
		if (path?.ok !== true || specs === null || typeof specs === 'string') return '';
		return residentKey(path.rows, specs);
	});

	/** The columns held, or null: a new object each time they are acquired. */
	get held(): HeldColumns | null {
		return this.#held;
	}

	/** Whether every held column's rows are on the GPU. */
	readonly landed: boolean = $derived.by(() => {
		const held = this.#held;
		return held ? columnsLanded(held.columns) : false;
	});

	/**
	 * Forget a failed read: the table's rows are other rows now (a reload),
	 * and its columns will be asked for again.
	 */
	clearFailure(): void {
		this.#failed = null;
	}

	/**
	 * Whether the held columns stay drawn while `next` is read: they are on
	 * the GPU, and `next` holds the same rows of the same table version, so
	 * the held columns are still right (another origin of the same instants,
	 * or another channel's column) until it lands.
	 */
	#keepsDrawing(shown: HeldColumns, next: HeldColumns): boolean {
		return (
			columnsLanded(shown.columns) &&
			shown.rows === next.rows &&
			shown.tableVersion === next.tableVersion
		);
	}

	#release(held: HeldColumns): void {
		const store = this.#host.gpu()?.tableColumns;
		if (!store) return;
		for (const channel in held.columns) store.release(held.columns[channel]);
	}

	#releaseAll(): void {
		if (this.#incoming) this.#release(this.#incoming);
		this.#incoming = null;
		if (this.#held) this.#release(this.#held);
		this.#held = null;
	}

	/**
	 * Create the effects that hold the columns and say a table's refusal.
	 * Called once, by the owner, where they belong in its own effects' order.
	 */
	effects(): void {
		// Resident columns: held while the mark is statically eligible, by
		// what would be held (`key`), so a brush or a rebuilt query's parts
		// neither lets go of them nor reads them again. Another key's columns
		// replace the held ones once they have landed, where the held ones are
		// still right meanwhile (#incoming); else at once.
		$effect(() => {
			if (this.key === '') {
				untrack(() => this.#releaseAll());
				return;
			}
			return untrack(() => {
				const specs = this.#host.specs();
				const path = this.path;
				const store = this.#host.gpu()?.tableColumns;
				if (!store || path?.ok !== true || specs === null || typeof specs === 'string') return;
				const table = this.#host.table;
				const engine = this.#host.queryEngine;
				const tableVersion = engine.tableVersion(table);
				const acquired: TableColumn[] = [];
				const columns: Record<string, TableColumn> = {};
				const from: Record<string, number> = {};
				const held: HeldColumns = { rows: path.rows, columns, from, tableVersion };
				for (const channel in specs) {
					const spec = specs[channel];
					const column = store.acquire(
						{
							table,
							tableVersion,
							expr: tableColumnExpr(spec),
							order: 'rowid',
							...(spec.encoding === 'f32' && spec.source !== undefined
								? { base: `time:${spec.source}` }
								: {})
						},
						(signal) => engine.readTableColumn(table, spec, { signal })
					);
					acquired.push(column);
					columns[channel] = column;
					if (spec.encoding === 'f32' && spec.from !== undefined) from[channel] = spec.from;
					// A read that fails (an expression that is not a number): the
					// mark is a result, as it would have been.
					void column.ready.then(() => {
						if (column.error && (this.#held === held || this.#incoming === held)) {
							this.#failed = column.error;
						}
					});
				}
				const shown = this.#held;
				if (shown && this.#keepsDrawing(shown, held)) {
					// Drawn until these land: a re-read at another origin.
					if (this.#incoming) this.#release(this.#incoming);
					this.#incoming = held;
				} else {
					if (this.#incoming) this.#release(this.#incoming);
					this.#incoming = null;
					if (shown) this.#release(shown);
					this.#held = held;
				}
				return () => {
					// Superseded before it landed: let go now. Held ones stay
					// drawn until the next replaces them, or the mark lets go.
					if (this.#incoming === held) {
						this.#release(held);
						this.#incoming = null;
					}
				};
			});
		});

		// The next columns landed: held, with their origins, the old let go.
		$effect(() => {
			const incoming = this.#incoming;
			if (!incoming || !columnsLanded(incoming.columns)) return;
			untrack(() => {
				const old = this.#held;
				this.#held = incoming;
				this.#incoming = null;
				if (old) this.#release(old);
			});
		});

		// Torn down: everything held let go (an effect's cleanup with no
		// dependencies runs only then).
		$effect(() => () => untrack(() => this.#releaseAll()));

		// A mark that would draw resident rows but for its TABLE says so,
		// once a reason: a view, a file scan or a table deleted from is not
		// something its author chose. Every other refusal is the mark as
		// written (an aggregate, a band axis) and is only kept (`path`):
		// rawRowPath checks the table last, so its reason surfaces only when
		// nothing else refused.
		$effect(() => {
			const path = this.path;
			const table = this.#host.tableRows();
			if (!path || path.ok !== false || !table || table.ok !== false) return;
			if (path.why !== table.why || path.why === this.#refusalSaid) return;
			this.#refusalSaid = path.why;
			console.info(
				`fjader: ${this.#host.markId} draws from a query result, not from its table's rows on ` +
					`the GPU: ${path.why}. Loading the data with CREATE TABLE AS makes its columns shared.`
			);
		});
	}
}
