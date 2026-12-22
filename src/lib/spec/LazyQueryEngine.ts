/**
 * Lazy singleton QueryEngine for spec-driven rendering.
 *
 * Multiple Fjader.render() calls on the same page share one QueryEngine
 * (and thus one DuckDB instance). The tables a spec names: spec-tables.ts.
 *
 * DuckDB runs in the browser via @duckdb/duckdb-wasm, loaded from jsDelivr.
 */

import { QueryEngine } from '$lib/query-engine/QueryEngine';
import { initDuckDB } from '$lib/query-engine/duckdb';

// ---------------------------------------------------------------------------
// Singleton QueryEngine
// ---------------------------------------------------------------------------

let _engine: QueryEngine | null = null;
let _enginePromise: Promise<QueryEngine> | null = null;

/**
 * Get or lazily create the shared QueryEngine.
 * If a user-provided QueryEngine is passed, it is used instead.
 */
export async function getOrCreateQueryEngine(userEngine?: QueryEngine): Promise<QueryEngine> {
	if (userEngine) return userEngine;
	if (_engine) return _engine;
	if (_enginePromise) return _enginePromise;

	_enginePromise = initEngine().catch((err) => {
		_enginePromise = null;
		throw err;
	});
	return _enginePromise;
}

async function initEngine(): Promise<QueryEngine> {
	_engine = new QueryEngine(await initDuckDB());
	return _engine;
}
