/**
 * Test support: the browser's DuckDB in a node test, behind the connection
 * QueryEngine takes, results as Arrow bytes as in the browser. For what the
 * node engine hides: it hands back a DATE as a Date and is another version.
 * Runs on this thread, with no sliced lanes.
 */

import { createRequire } from 'node:module';
import path from 'node:path';
import type { DuckDBConnection } from './QueryEngine';

const require = createRequire(import.meta.url);

export async function openWasm(): Promise<DuckDBConnection> {
	const dist = path.dirname(require.resolve('@duckdb/duckdb-wasm'));
	const duckdb = require('@duckdb/duckdb-wasm/dist/duckdb-node-blocking.cjs');
	const bundle = (name: string) => ({
		mainModule: path.join(dist, `duckdb-${name}.wasm`),
		mainWorker: ''
	});
	const db = await duckdb.createDuckDB(
		{ mvp: bundle('mvp'), eh: bundle('eh') },
		new duckdb.VoidLogger(),
		duckdb.NODE_RUNTIME
	);
	await db.instantiate(() => {});
	db.open({});
	const conn = db.connect();
	return {
		async queryIPC(sql) {
			return db.runQuery(conn._conn, sql);
		},
		query() {
			throw new Error('Not used: the engine reads through queryIPC.');
		},
		async exec(sql) {
			db.runQuery(conn._conn, sql);
		},
		async close() {
			conn.close();
		}
	};
}
