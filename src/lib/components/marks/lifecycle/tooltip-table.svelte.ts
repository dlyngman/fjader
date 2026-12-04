/**
 * A mark's tooltip table: when the copy of its rows (`_tt_<markId>`) is
 * written, when it is ready to be looked up, and that it is dropped.
 *
 * Two effects, so a data update does not take the table away: one owns its
 * lifetime, one rewrites it. What the copy holds is its owner's to say
 * (tooltip-copy.ts); so is the lookup of a mark that reads its table itself
 * and writes no copy. Takes getters, not values, so what it reads is tracked
 * by whoever reads it.
 */

import { untrack } from 'svelte';
import { SETTLE_MS } from '$lib/components/charts/ChartHover.svelte';
import type { QueryEngine, StatementClass } from '$lib/query-engine/QueryEngine';
import { tooltipTableName } from './tooltip-copy';

export interface TooltipTableHost {
	readonly markId: string;
	readonly queryEngine: QueryEngine;
	/** Whether anything reads a copy: the mark has a tooltip, or a fit. */
	readonly wanted: () => boolean;
	/**
	 * Whether the copy is written whether or not anyone hovers: a fit that
	 * reads it (a mark with JS transforms).
	 */
	readonly eager: () => boolean;
	/** Whether a hover reads the mark's table itself: no copy is written, and one written goes. */
	readonly readsTable: () => boolean;
	readonly dataVersion: () => number;
	/** Whether the mark has rows to write, asked as it writes. */
	readonly hasRows: () => boolean;
	/** The pointer is over the mark's chart. */
	readonly hovered: () => boolean;
	/** A pan or zoom is under way on the mark's chart. */
	readonly gesturing: () => boolean;
	/** Whether the mark's current result is a catch-up result: one result, with nothing to settle. */
	readonly catchUp: () => boolean;
	/** The mark's queries in flight. */
	readonly queriesInFlight: () => number;
	/** The statements that write the copy, built as it is written; null: nothing to write yet. */
	readonly copy: (table: string) => string | string[] | null;
	/** The mark's tip expressions that the copy does not hold, by label. */
	readonly tipExtras: () => Record<string, unknown>;
	/** The statement that merges them into the copy, or null. */
	readonly extrasStatement: (table: string, tipExtras: Record<string, unknown>) => string | null;
	/**
	 * Say in the console, once a message, that the copy or its extras could
	 * not be written (`tooltip`, `tooltip-extras`), and that the next write
	 * did. Never on the chart: a copy is written lazily, on a hover.
	 */
	readonly log: (kind: string, message: string) => void;
	readonly logged: (kind: string) => void;
	/** The copy was written and can be looked up. */
	readonly written: () => void;
}

export class TooltipTable {
	#host: TooltipTableHost;
	/** The table's name. */
	readonly name: string;

	constructor(host: TooltipTableHost) {
		this.#host = host;
		this.name = tooltipTableName(host.markId);
	}

	#ready = $state(false);
	/** Whether the chart was gesturing at the write effect's last run. Plain. */
	#gesturing = false;
	/**
	 * True once a write has started, so there may be a table to drop. Without
	 * it every mark torn down before its first data (one that unmounts early,
	 * a rebuild) sent DuckDB a DROP for a table that never existed, one more
	 * statement in the single worker's queue during load.
	 */
	#written = false;
	#writeTimeout: ReturnType<typeof setTimeout> | null = null;
	/** The data version the table was last written for. */
	#writtenFor = -1;
	/** The data version the write effect last saw, to tell a data change from a hover. */
	#seenVersion = -1;

	/** Whether the copy holds the mark's current rows and can be looked up. */
	get ready(): boolean {
		return this.#ready;
	}

	/**
	 * Create the two effects. Called once, by the owner, where they belong in
	 * its own effects' order.
	 */
	effects(): void {
		// This one owns the table's lifetime: it drops it when a copy goes
		// from wanted to not. It used to be one effect with the write below,
		// and its cleanup then ran on every data update too: the table was
		// dropped and marked not ready, the mark's tooltip unregistered, and
		// the hovered row went with it. A click right after a data update
		// found no row under the pointer, read as a click on empty space and
		// cleared the selection, and the next click did nothing until the
		// pointer moved.
		$effect(() => {
			if (!this.#host.wanted()) return;
			return () => {
				clearTimeout(this.#writeTimeout!);
				this.#ready = false;
				this.#drop();
			};
		});

		// And this one rewrites it when data updates, but only when someone may
		// hover it. The table is a second scan of the mark's data, often with a
		// sort, and nobody hovers most charts after most changes (at load, or
		// while another chart is brushed), so a write per data change was the
		// largest cost after a table load.
		//
		// - The chart hovered: written after the data settles (debounced). The
		//   old table stays readable until the rewrite replaces it, so a click
		//   right after a data update still finds its row.
		// - Not hovered: the table is marked stale (not ready), which takes the
		//   mark out of the tooltip manager, so no lookup reads old rows. It is
		//   written when the pointer enters the chart, at once, as interaction:
		//   it is what the first hover waits for.
		// - A pan or zoom under way on the chart: not written. No tooltip shows
		//   and no click lands while it lasts, and each rebin or moved window
		//   would rewrite it. The old table stays readable, as during the
		//   debounce; it is written at once when the gesture ends.
		// - A fit that reads the copy (`eager`): written in background,
		//   hovered or not, gesture or not.
		$effect(() => {
			if (!this.#host.wanted()) return;

			const dataVersion = this.#host.dataVersion();
			if (dataVersion === 0) return;
			const hovered = this.#host.hovered();
			const gesturing = this.#host.gesturing();
			const eager = this.#host.eager();
			// A hover reads the table itself: no copy is written, and one
			// written while the mark drew a result goes.
			const readsTable = this.#host.readsTable();

			untrack(() => {
				// The run where a gesture ends, before anything returns early.
				const gestureEnded = this.#gesturing && !gesturing;
				this.#gesturing = gesturing;
				if (readsTable) {
					clearTimeout(this.#writeTimeout!);
					this.#ready = false;
					this.#writtenFor = -1;
					this.#drop();
					return;
				}
				if (dataVersion === this.#writtenFor) return;
				clearTimeout(this.#writeTimeout!);
				// A data change waits for the data to settle; hover arriving at a
				// stale table writes at once.
				const dataChanged = dataVersion !== this.#seenVersion;
				this.#seenVersion = dataVersion;
				if (!hovered && !eager) {
					this.#ready = false;
					return;
				}
				// Waits for the gesture's end, which re-runs this effect: the version
				// is seen by then, so it writes at once. Meanwhile the mark is out of
				// the tooltip manager, as when not hovered: its table holds the rows
				// from before the gesture, and a tooltip must not read them over the
				// new ones. Back in when the write lands (#write), however long it
				// waits for a query in flight.
				if (gesturing && !eager) {
					this.#ready = false;
					return;
				}
				const cls = eager && !hovered ? 'background' : 'interaction';
				const write = () => {
					// Resident rows have no result: the table is the mark's
					// query, run in the database.
					if (!this.#host.hasRows()) return;
					this.#writtenFor = dataVersion;
					this.#write(cls);
				};
				// Sent from this effect, not a timer, so it goes out before a preagg
				// build the same pointer enter queues (see Preagg.activate).
				// A catch-up result is one result, with nothing to settle. At a
				// gesture's end, a query still in flight (its last rebin or window
				// move) is about to replace these rows: debounced too, so its result
				// restarts the wait and one write follows; a superseded one lets the
				// timer write. Only then: a hover arriving while another chart is
				// brushed (a query in flight here too) writes at once.
				const catchUp = this.#host.catchUp();
				const settling = gestureEnded && this.#host.queriesInFlight() > 0;
				if ((dataChanged || settling) && !catchUp) {
					this.#writeTimeout = setTimeout(write, SETTLE_MS);
				} else write();
			});
			return () => clearTimeout(this.#writeTimeout!);
		});
	}

	async #write(cls: StatementClass): Promise<void> {
		const table = this.name;
		const engine = this.#host.queryEngine;
		// Before any statement: a write that fails part way can leave a table.
		this.#written = true;
		try {
			const copy = this.#host.copy(table);
			if (copy === null) return;
			await engine.exec(copy, { class: cls, connectionLocal: true });

			// Merge tip expression extras (aggregates/windows) via sidecar query.
			const tipExtras = this.#host.tipExtras();
			if (Object.keys(tipExtras).length > 0) {
				try {
					const statement = this.#host.extrasStatement(table, tipExtras);
					if (statement) await engine.exec(statement, { class: cls, connectionLocal: true });
					this.#host.logged('tooltip-extras');
				} catch (err) {
					this.#host.log(
						'tooltip-extras',
						`shows its tooltip without its tip expressions: they could not be merged ` +
							`into its tooltip table. ${(err as Error)?.message ?? String(err)}`
					);
				}
			}

			this.#ready = true;
			this.#host.logged('tooltip');
			this.#host.written();
		} catch (error) {
			this.#host.log(
				'tooltip',
				`has no tooltip: its tooltip table "${table}" could not be written. ` +
					`${(error as Error)?.message ?? String(error)}`
			);
		}
	}

	#drop(): void {
		if (!this.#written) return;
		this.#written = false;
		this.#host.queryEngine
			.exec(`DROP TABLE IF EXISTS "${this.name}"`, {
				class: 'background',
				// A TEMP table on the main connection, written and dropped only
				// there, so a drop cannot overtake the next mark's write.
				connectionLocal: true
			})
			.catch(() => {});
	}

	/**
	 * The owner is going. The lifetime effect's cleanup also drops the table
	 * on unmount; this covers a destroy() called before Svelte tears the
	 * effects down.
	 */
	destroy(): void {
		clearTimeout(this.#writeTimeout!);
		this.#ready = false;
		this.#drop();
	}
}
