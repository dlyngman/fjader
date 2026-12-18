// src/lib/data/TableSchemaService.svelte.ts

import type { QueryEngine, ColumnInfo } from '$lib/query-engine/QueryEngine';
import { mapSqlTypeToJs, type JsColumnType } from '$lib/query-engine/QueryEngine';

export type { JsColumnType };

export interface ColumnSchemaEntry {
	sqlType: string;
	jsType: JsColumnType;
}

/** What a table whose DESCRIBE failed reads as: no columns, so nothing waits on it (a linear guess). */
const NO_COLUMNS: Map<string, ColumnSchemaEntry> = new Map();

/**
 * TableSchemaService caches table schemas with JS type mapping.
 * Uses QueryEngine.describe() for the raw DESCRIBE query (already cached/deduped).
 * Adds the jsType mapping layer needed by inferMarkScaleType, MarkColor, etc.
 */
class TableSchemaServiceImpl {
	#queryEngine: QueryEngine | null = null;
	#schemas = $state(new Map<string, Map<string, ColumnSchemaEntry>>());
	/** A fetch under way, by table: one DESCRIBE however many ask. */
	#pending = new Map<string, Promise<void>>();
	/**
	 * Tables whose DESCRIBE failed (most often: asked before the table was
	 * made). They read as no columns, so a mark is not held back waiting for
	 * them, but that is not cached as their schema, which would be for good:
	 * they are asked again once the engine says the table was made, or the
	 * data reloaded.
	 */
	#failed = new Set<string>();
	/**
	 * How often each table was made since the engine was set: an answer to a
	 * DESCRIBE sent before the latest is dropped (a statement on another lane
	 * can make the table while it is under way, and its failure is then not
	 * the table's).
	 */
	#made = new Map<string, number>();
	#off: Array<() => void> = [];

	// Reactive version counter — read by $derived in inferMarkScaleType, MarkColor
	version = $state(0);

	setQueryEngine(queryEngine: QueryEngine): void {
		for (const off of this.#off) off();
		this.#queryEngine = queryEngine;
		this.#schemas = new Map();
		this.#pending.clear();
		this.#failed.clear();
		this.#made.clear();
		this.#off = [
			// Made (or made again): its columns are asked again.
			queryEngine.onSourceMade((name) => this.#forget(name)),
			// Reloaded: a failure may have been a table not loaded yet.
			queryEngine.onIdentityReset(() => this.#retryFailed())
		];
	}

	#forget(tableName: string): void {
		this.#made.set(tableName, (this.#made.get(tableName) ?? 0) + 1);
		// One under way is of the table before: the next read asks again.
		const had =
			this.#schemas.has(tableName) || this.#failed.has(tableName) || this.#pending.has(tableName);
		this.#schemas.delete(tableName);
		this.#failed.delete(tableName);
		this.#pending.delete(tableName);
		if (had) this.version++;
	}

	#retryFailed(): void {
		if (this.#failed.size === 0) return;
		this.#failed.clear();
		this.version++;
	}

	getSchema(tableName: string): Map<string, ColumnSchemaEntry> | null {
		if (this.#schemas.has(tableName)) {
			return this.#schemas.get(tableName)!;
		}
		if (this.#failed.has(tableName)) return NO_COLUMNS;

		// Trigger async fetch — reactive consumers re-derive when version bumps
		if (this.#queryEngine) {
			void this.#fetchSchema(tableName);
		}

		return null;
	}

	getColumnType(tableName: string, columnName: string): JsColumnType | null {
		const schema = this.#schemas.get(tableName);
		return schema?.get(columnName)?.jsType ?? null;
	}

	isReady(tableName: string): boolean {
		return this.#schemas.has(tableName) || this.#failed.has(tableName);
	}

	/**
	 * Ensure the schema for a table is loaded. Returns immediately if cached,
	 * otherwise awaits the fetch. Safe to call from multiple marks — deduplicates
	 * via QueryEngine's describe cache.
	 */
	async ensure(tableName: string): Promise<Map<string, ColumnSchemaEntry>> {
		if (this.#schemas.has(tableName)) {
			return this.#schemas.get(tableName)!;
		}
		if (this.#queryEngine) {
			await this.#fetchSchema(tableName);
		}
		return this.#schemas.get(tableName) ?? NO_COLUMNS;
	}

	#fetchSchema(tableName: string): Promise<void> {
		let pending = this.#pending.get(tableName);
		if (!pending) {
			const fetch: Promise<void> = this.#describe(tableName).finally(() => {
				if (this.#pending.get(tableName) === fetch) this.#pending.delete(tableName);
			});
			this.#pending.set(tableName, (pending = fetch));
		}
		return pending;
	}

	async #describe(tableName: string): Promise<void> {
		const engine = this.#queryEngine;
		if (!engine) return;
		const made = this.#made.get(tableName) ?? 0;
		// Another engine since, or the table made since it was sent: not its answer.
		const stale = () => engine !== this.#queryEngine || (this.#made.get(tableName) ?? 0) !== made;

		try {
			const columns = await engine.describe(tableName);
			if (stale()) return;
			const schema = new Map<string, ColumnSchemaEntry>();
			for (const col of columns) {
				schema.set(col.name, {
					sqlType: col.type,
					jsType: mapSqlTypeToJs(col.type)
				});
			}
			this.#schemas.set(tableName, schema);
			this.version++;
		} catch (e) {
			if (stale()) return;
			console.warn(`[TableSchemaService] Failed to query schema for ${tableName}:`, e);
			this.#failed.add(tableName);
			this.version++;
		}
	}
}

export const tableSchemaService = new TableSchemaServiceImpl();
