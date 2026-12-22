/**
 * The tables a spec's `data` block names, loaded once per engine.
 *
 * render() calls share an engine, and with it one table per name. Calls that
 * name the same data share the table. A name with other data replaces the
 * table once no chart on the page reads it; while one does, it is an error:
 * the table cannot hold both, and either chart would draw the other's rows.
 */

import type { QueryEngine } from '$lib/query-engine/QueryEngine';
import { ident } from '$lib/sql/text';
import type { DataSpec } from './types';

/** Who reads a table: the element a chart is rendered into. */
export type TableUser = Pick<Node, 'isConnected'>;

interface Use {
	user: TableUser;
	/** Whether it has been in the document: one made before it is attached is not gone. */
	shown: boolean;
}

interface LoadedTable {
	/** What it holds, as text: the spec, its URL resolved. */
	key: string;
	/** The same for a reader (`parquet from https://…`). */
	from: string;
	loaded: Promise<void>;
	uses: Set<Use>;
}

const engines = new WeakMap<QueryEngine, Map<string, LoadedTable>>();

/**
 * Load every table `specs` names that the engine does not hold as such, for a
 * chart in `user`. Resolves to what gives them back: called when the chart is
 * destroyed, after which another chart may use the names for other data.
 */
export async function loadTables(
	engine: QueryEngine,
	specs: Record<string, DataSpec>,
	user: TableUser,
	baseUrl?: string
): Promise<() => void> {
	const mosaic = await import('@uwdata/mosaic-sql');
	let tables = engines.get(engine);
	if (!tables) engines.set(engine, (tables = new Map()));

	const wanted = Object.entries(specs).map(([name, given]) => {
		const spec = 'url' in given ? { ...given, url: resolveUrl(given.url, baseUrl) } : given;
		return { name, spec, key: keyOf(spec), from: describe(spec) };
	});
	// Every name before any is taken, and no await until all are: a call that
	// fails here has changed nothing, and one made meanwhile sees the names.
	for (const { name, key } of wanted) {
		const held = tables.get(name);
		if (held && held.key !== key && inUse(held)) throw nameTaken(name, held.from);
	}

	const use: Use = { user, shown: user.isConnected };
	const taken: LoadedTable[] = [];
	// What was read from rows replaced (results, columns, categories) is dropped
	// once for the call, when all its replacements are in or have failed. Part of
	// their loading: a chart that shares one of them must not read before it.
	const replacements: Promise<void>[] = [];
	let dropped: Promise<void> | null = null;
	const dropOldReads = () =>
		(dropped ??= Promise.allSettled(replacements).then(() => engine.clearQueryCache()));
	for (const { name, spec, key, from } of wanted) {
		const held = tables.get(name);
		let table = held;
		if (!table || table.key !== key) {
			const loading = load(engine, mosaic, name, spec, held?.loaded);
			if (held) replacements.push(loading);
			const made: LoadedTable = {
				key,
				from,
				uses: new Set(),
				loaded: (held ? loading.finally(dropOldReads) : loading).catch((error) => {
					// Not held: the next call tries again.
					if (tables.get(name) === made) tables.delete(name);
					throw error;
				})
			};
			tables.set(name, (table = made));
		}
		table.uses.add(use);
		taken.push(table);
	}
	const release = () => {
		for (const table of taken) table.uses.delete(use);
	};

	const loads = await Promise.allSettled(taken.map((table) => table.loaded));
	const failed = loads.find((load) => load.status === 'rejected');
	if (failed) {
		release();
		throw failed.reason;
	}
	return release;
}

async function load(
	engine: QueryEngine,
	mosaic: typeof import('@uwdata/mosaic-sql'),
	name: string,
	spec: DataSpec,
	/** The load of the table this one replaces, if it does. */
	replaces?: Promise<void>
): Promise<void> {
	if (replaces) {
		await replaces.catch(() => {});
		// `sql` may have made a view, which DROP TABLE refuses. Only what was
		// loaded here is dropped: a table the app made itself is left alone.
		await engine
			.exec(`DROP TABLE IF EXISTS ${ident(name)}`)
			.catch(() => engine.exec(`DROP VIEW IF EXISTS ${ident(name)}`));
	}
	switch (spec.type) {
		case 'parquet':
			return engine.exec(mosaic.loadParquet(name, spec.url).toString());
		case 'csv':
			return engine.exec(mosaic.loadCSV(name, spec.url).toString());
		case 'json':
			return engine.exec(mosaic.loadJSON(name, spec.url).toString());
		case 'sql':
			return engine.exec(spec.sql);
		case 'inline':
			return engine.exec(mosaic.loadObjects(name, spec.values).toString());
	}
}

/**
 * Whether a chart on the page reads the table. One whose element has left the
 * document is over, destroyed or not: a notebook can render a cell's new
 * output before it takes down the old.
 */
function inUse(table: LoadedTable): boolean {
	for (const use of table.uses) {
		use.shown ||= use.user.isConnected;
		if (use.shown && !use.user.isConnected) table.uses.delete(use);
	}
	return table.uses.size > 0;
}

function nameTaken(name: string, held: string): Error {
	return new Error(
		`Table "${name}" already holds other data (${held}). Use another name for this data, ` +
			`or destroy the chart that reads it first.`
	);
}

function describe(spec: DataSpec): string {
	if (spec.type === 'inline') return `${spec.values.length} inline rows`;
	if (spec.type === 'sql') return `sql: ${spec.sql.trim().replace(/\s+/g, ' ').slice(0, 60)}`;
	return `${spec.type} from ${spec.url}`;
}

function keyOf(spec: DataSpec): string {
	return JSON.stringify(spec, (_, v) => (typeof v === 'bigint' ? `${v}n` : v));
}

function resolveUrl(url: string, baseUrl?: string): string {
	if (/^(https?:\/\/|\/)/.test(url)) return url;
	return `${baseUrl ?? (typeof window !== 'undefined' ? window.location.origin : '')}/${url}`;
}
