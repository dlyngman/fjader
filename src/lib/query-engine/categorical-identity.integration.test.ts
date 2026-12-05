/**
 * Integration test: CategoricalIdentity against real DuckDB.
 *
 * Uses native DuckDB (not duckdb-wasm) for fast in-process execution, same as
 * window-correctness.integration.test.ts. The three cases the dim design calls
 * for — idempotent create, append from a second table, and the mid-flight
 * superset rebuild — all turn on SQL semantics (window functions applied after
 * WHERE, MAX(id) read inside the INSERT), so a mock connection would prove
 * nothing about them.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import duckdb from 'duckdb';
import { CategoricalIdentity } from './categorical-identity';

// ---------------------------------------------------------------------------
// DuckDB helper — promise wrapper around the callback API
// ---------------------------------------------------------------------------

interface DB {
	run(sql: string): Promise<void>;
	all(sql: string): Promise<Record<string, unknown>[]>;
	close(): Promise<void>;
}

function openDB(): DB {
	const db = new duckdb.Database(':memory:');
	return {
		run: (sql: string) =>
			new Promise((res, rej) => db.run(sql, (e: Error | null) => (e ? rej(e) : res()))),
		all: (sql: string) =>
			new Promise((res, rej) =>
				db.all(sql, (e: Error | null, rows: Record<string, unknown>[]) => (e ? rej(e) : res(rows)))
			),
		close: () => new Promise((res, rej) => db.close((e: Error | null) => (e ? rej(e) : res())))
	};
}

/** Records every statement, so rebuild counts can be asserted. */
function makeExec(db: DB) {
	const statements: string[] = [];
	/** Reads (queryRows), so which queries a step ran can be asserted. */
	const reads: string[] = [];
	/** Tables the engine would know as base tables (DDL or catalog); views are not. */
	const baseTables = new Set(['penguins']);
	return {
		statements,
		reads,
		baseTables,
		isBaseTable: (table: string) => baseTables.has(table),
		async exec(sql: string | string[]) {
			for (const stmt of Array.isArray(sql) ? sql : [sql]) {
				statements.push(stmt);
				await db.run(stmt);
			}
		},
		async queryRows(sql: string) {
			reads.push(sql);
			return db.all(sql);
		}
	};
}

const SESSION = 'test01';

describe('CategoricalIdentity', () => {
	let db: DB;
	let exec: ReturnType<typeof makeExec>;
	let identity: CategoricalIdentity;

	beforeEach(async () => {
		db = openDB();
		exec = makeExec(db);
		identity = new CategoricalIdentity(exec, SESSION);

		await db.run(`CREATE TABLE penguins (species VARCHAR, island VARCHAR, mass INT)`);
		await db.run(`INSERT INTO penguins VALUES
			('Gentoo', 'Biscoe', 5000),
			('Adelie', 'Torgersen', 3750),
			('Adelie', 'Biscoe', 3800),
			('Chinstrap', 'Dream', 3700),
			(NULL, 'Dream', 3600)`);
	});

	afterEach(async () => {
		await db.close();
	});

	// -----------------------------------------------------------------------
	// Dim creation
	// -----------------------------------------------------------------------

	it('assigns dense 0-based ids ordered by value, with NULL as the last category', async () => {
		await identity.ensureColumns('penguins', { categorical: ['species'] });

		const rows = await db.all(
			`SELECT value, label, id FROM "${identity.dimTable('species')}" ORDER BY id`
		);
		// NULL is a category: a row of its own (value NULL, label NULL), last, so
		// the real ids are what they were before it had one.
		expect(rows).toEqual([
			{ value: 'Adelie', label: null, id: 0 },
			{ value: 'Chinstrap', label: null, id: 1 },
			{ value: 'Gentoo', label: null, id: 2 },
			{ value: null, label: null, id: 3 }
		]);
		const held = identity.identity('species');
		expect(held.nullId).toBe(3);
		expect(held.values[3]).toBeNull();
		expect(held.ids.get(null)).toBe(3);
	});

	it('keeps one NULL row when a second table with NULLs appends', async () => {
		await identity.ensureColumns('penguins', { categorical: ['species'] });
		await db.run(`CREATE TABLE more_penguins (species VARCHAR)`);
		await db.run(`INSERT INTO more_penguins VALUES (NULL), ('Emperor'), (NULL)`);
		await identity.ensureColumns('more_penguins', { categorical: ['species'] });

		const rows = await db.all(
			`SELECT COUNT(*) AS n FROM "${identity.dimTable('species')}" WHERE value IS NULL AND label IS NULL`
		);
		expect(Number(rows[0].n)).toBe(1);
		// Both tables' NULL rows carry the one NULL id.
		const nullId = identity.identity('species').nullId;
		const ids = await db.all(
			`SELECT DISTINCT "${identity.idColumn('species')}" AS idx FROM "${identity.sourceFor('more_penguins', ['species'])}" WHERE species IS NULL`
		);
		expect(ids.map((r) => Number(r.idx))).toEqual([nullId]);
	});

	it('appends a NULL row when only a later table has NULLs', async () => {
		await db.run(`CREATE TABLE full_penguins (species VARCHAR)`);
		await db.run(`INSERT INTO full_penguins VALUES ('Adelie'), ('Gentoo')`);
		await identity.ensureColumns('full_penguins', { categorical: ['species'] });
		expect(identity.identity('species').nullId).toBeNull();

		await identity.ensureColumns('penguins', { categorical: ['species'] });
		const held = identity.identity('species');
		expect(held.nullId).not.toBeNull();
		expect(held.values[held.nullId!]).toBeNull();
	});

	it('never joins a source NULL to an Other bucket, which is also value NULL', async () => {
		await identity.ensureColumns('penguins', { categorical: ['species'] });
		const other = await identity.acquireSynthetic('species', 'Other');
		const rows = await db.all(
			`SELECT "${identity.idColumn('species')}" AS idx, COUNT(*) AS n FROM "${identity.sourceFor('penguins', ['species'])}" WHERE species IS NULL GROUP BY 1`
		);
		// One row per source NULL, at the NULL id: not fanned out, not the bucket.
		expect(rows.map((r) => [Number(r.idx), Number(r.n)])).toEqual([
			[identity.identity('species').nullId, 1]
		]);
		expect(Number(rows[0].idx)).not.toBe(other.id);
	});

	it('records the ids each table holds, apart from the dim they share', async () => {
		await identity.ensureColumns('penguins', { categorical: ['species'] });
		await db.run(`CREATE TABLE more_penguins (species VARCHAR)`);
		await db.run(`INSERT INTO more_penguins VALUES ('Emperor'), ('Adelie')`);
		await identity.ensureColumns('more_penguins', { categorical: ['species'] });

		const ids = identity.identity('species').ids;
		const mine = identity.presentIds('species', 'penguins')!;
		const theirs = identity.presentIds('species', 'more_penguins')!;
		// Emperor is in the dim, but only the second table holds it.
		expect(mine.has(ids.get('Emperor')!)).toBe(false);
		expect(theirs.has(ids.get('Emperor')!)).toBe(true);
		expect(theirs.has(ids.get('Gentoo')!)).toBe(false);
		expect(mine.has(ids.get('Gentoo')!)).toBe(true);

		// The same ids as a table, for dense() to pad from.
		const rows = await db.all(
			`SELECT id FROM "${identity.presentTable('species', 'more_penguins')}" ORDER BY id`
		);
		expect(rows.map((r) => Number(r.id))).toEqual([...theirs].sort((a, b) => a - b));
	});

	it("takes the first table's present ids from the dim, without scanning it, same as the join", async () => {
		await identity.ensureColumns('penguins', { categorical: ['species'] });

		// No present-set scan for the table that built the dim.
		const presentStmts = exec.statements.filter((s) => s.includes('_t_') && s.includes('CREATE'));
		expect(presentStmts).toHaveLength(1);
		expect(presentStmts[0]).not.toContain('SELECT DISTINCT');

		// What the scan and join would have recorded, NULL row included.
		const dim = identity.dimTable('species');
		const joined = await db.all(
			`SELECT DISTINCT d.id FROM (SELECT DISTINCT species AS v FROM penguins) s ` +
				`JOIN "${dim}" d ON s.v IS NOT DISTINCT FROM d.value AND d.label IS NULL ORDER BY 1`
		);
		const expected = joined.map((r) => Number(r.id));
		const mine = [...identity.presentIds('species', 'penguins')!].sort((a, b) => a - b);
		expect(mine).toEqual(expected);
		expect(mine).toContain(identity.identity('species').nullId);
		const table = await db.all(
			`SELECT id FROM "${identity.presentTable('species', 'penguins')}" ORDER BY id`
		);
		expect(table.map((r) => Number(r.id))).toEqual(expected);
	});

	it('never records a synthetic id as held by a table, and drops the records on reset', async () => {
		await identity.ensureColumns('penguins', { categorical: ['species'] });
		const other = await identity.acquireSynthetic('species', 'Other');
		expect(identity.presentIds('species', 'penguins')!.has(other.id)).toBe(false);

		const name = identity.presentTable('species', 'penguins')!;
		await identity.reset();
		expect(identity.presentTable('species', 'penguins')).toBeNull();
		const left = await db.all(
			`SELECT COUNT(*) AS n FROM duckdb_tables() WHERE table_name = '${name}'`
		);
		expect(Number(left[0].n)).toBe(0);
	});

	it('reports which tables a dim covers, and reads a view only once it is built', async () => {
		expect(identity.dimCovers('species', 'penguins')).toBe(false);
		expect(identity.sourceFor('penguins', ['species'])).toBe('penguins');

		const view = await identity.ensureColumns('penguins', { categorical: ['species'] });
		expect(identity.dimCovers('species', 'penguins')).toBe(true);
		expect(view).toBe(identity.viewTable('penguins', ['species']));
		expect(identity.sourceFor('penguins', ['species'])).toBe(view);
		// A view is of its own fields: asking for one says nothing of another.
		expect(identity.sourceFor('penguins', ['island'])).toBe('penguins');
		expect(identity.sourceFor('penguins', ['island', 'species'])).toBe('penguins');

		// Another table with the field is not covered until it registers it.
		await db.run(`CREATE TABLE zoo AS SELECT 'Emperor' AS species`);
		expect(identity.dimCovers('species', 'zoo')).toBe(false);
		await identity.ensureColumns('zoo', { categorical: ['species'] });
		expect(identity.dimCovers('species', 'zoo')).toBe(true);
	});

	it('ensureDims builds the dim and its categories, and no view', async () => {
		await identity.ensureDims('penguins', { categorical: ['species'] });

		expect(identity.dimCovers('species', 'penguins')).toBe(true);
		expect(identity.values('species')).toEqual(['Adelie', 'Chinstrap', 'Gentoo', null]);
		expect(exec.statements.filter((stmt) => stmt.includes(' VIEW '))).toEqual([]);
		expect(identity.sourceFor('penguins', ['species'])).toBe('penguins');

		// The view a mark asks for afterwards costs the CREATE VIEW alone.
		const before = exec.statements.length;
		await identity.ensureColumns('penguins', { categorical: ['species'] });
		expect(exec.statements.slice(before)).toEqual([
			expect.stringContaining('CREATE OR REPLACE VIEW')
		]);
	});

	it('is idempotent — a repeat request runs no further statements', async () => {
		await identity.ensureColumns('penguins', { categorical: ['species'] });
		const afterFirst = exec.statements.length;

		await identity.ensureColumns('penguins', { categorical: ['species'] });

		expect(exec.statements.length).toBe(afterFirst);
	});

	it('adds a second field without renumbering the first', async () => {
		await identity.ensureColumns('penguins', { categorical: ['species'] });
		const before = await db.all(
			`SELECT value, id FROM "${identity.dimTable('species')}" ORDER BY id`
		);

		await identity.ensureColumns('penguins', { categorical: ['island'] });
		const after = await db.all(
			`SELECT value, id FROM "${identity.dimTable('species')}" ORDER BY id`
		);

		expect(after).toEqual(before);
	});

	// -----------------------------------------------------------------------
	// The view
	// -----------------------------------------------------------------------

	it('joins ids onto the source rows and passes the original columns through', async () => {
		await identity.ensureColumns('penguins', { categorical: ['species'] });

		const col = identity.idColumn('species');
		const rows = await db.all(
			`SELECT species, mass, "${col}" AS idx FROM "${identity.sourceFor('penguins', ['species'])}" ORDER BY mass`
		);

		expect(rows).toEqual([
			{ species: null, mass: 3600, idx: 3 },
			{ species: 'Chinstrap', mass: 3700, idx: 1 },
			{ species: 'Adelie', mass: 3750, idx: 0 },
			{ species: 'Adelie', mass: 3800, idx: 0 },
			{ species: 'Gentoo', mass: 5000, idx: 2 }
		]);
	});

	it('keeps unmatched rows with the -1 sentinel rather than dropping them', async () => {
		await identity.ensureColumns('penguins', { categorical: ['species'] });

		const source = await db.all(`SELECT COUNT(*) AS n FROM penguins`);
		const view = await db.all(
			`SELECT COUNT(*) AS n FROM "${identity.sourceFor('penguins', ['species'])}"`
		);

		// The NULL-species row must survive: LEFT JOIN, not INNER.
		// COUNT(*) comes back as BigInt from native duckdb.
		expect(Number(view[0].n)).toBe(Number(source[0].n));
	});

	it('returns the table itself when no columns were requested', async () => {
		expect(identity.sourceFor('penguins', [])).toBe('penguins');
		expect(identity.sourceFor('penguins', ['species'])).toBe('penguins');
		expect(await identity.ensureColumns('penguins', { categorical: [] })).toBe('penguins');
		expect(exec.statements).toEqual([]);
	});

	it('returns the table itself while the view is still being built', async () => {
		// The view's entry exists before its CREATE has run. A caller that did
		// not await the call must be handed a relation that exists, or its first
		// query dies with "Catalog Error: Table with name penguins_v1_… does not
		// exist".
		const pending = identity.ensureColumns('penguins', { categorical: ['species'] });

		expect(identity.sourceFor('penguins', ['species'])).toBe('penguins');

		const view = await pending;
		expect(view).toBe(identity.viewTable('penguins', ['species']));
		expect(identity.sourceFor('penguins', ['species'])).toBe(view);
	});

	it('a view exposes its own fields and joins no other', async () => {
		const species = await identity.ensureColumns('penguins', { categorical: ['species'] });
		const island = await identity.ensureColumns('penguins', { categorical: ['island'] });
		const both = await identity.ensureColumns('penguins', { categorical: ['island', 'species'] });
		expect(new Set([species, island, both]).size).toBe(3);

		const idColumns = async (view: string) =>
			Object.keys((await db.all(`SELECT * FROM "${view}" LIMIT 1`))[0])
				.filter((c) => c.endsWith('_idx'))
				.sort();
		expect(await idColumns(species)).toEqual([identity.idColumn('species')]);
		expect(await idColumns(island)).toEqual([identity.idColumn('island')]);
		expect(await idColumns(both)).toEqual(
			[identity.idColumn('island'), identity.idColumn('species')].sort()
		);

		// What this is for: a scan through a mark's view joins that mark's dims.
		const creates = exec.statements.filter((stmt) => stmt.includes('CREATE OR REPLACE VIEW'));
		expect(creates.map((stmt) => stmt.split('LEFT JOIN').length - 1)).toEqual([1, 1, 2]);
		// And the same ids, whichever view they are read through.
		const through = async (view: string) =>
			(
				await db.all(`SELECT "${identity.idColumn('species')}" AS id FROM "${view}" ORDER BY mass`)
			).map((r) => r.id);
		expect(await through(both)).toEqual(await through(species));
	});

	it('names a view by its field set: order and repeats do not matter, the text does', () => {
		const name = (fields: string[]) => identity.viewTable('penguins', fields);
		// One plain column reads as itself.
		expect(name(['species'])).toBe(`penguins_v1_species_s${SESSION}`);
		expect(name(['species', 'island'])).toBe(name(['island', 'species']));
		expect(name(['species', 'species'])).toBe(name(['species']));
		expect(name(['species', 'island'])).toMatch(/^penguins_vn_[a-z0-9]+_stest01$/);
		// An expression holding a comma is one field, not the two around it.
		expect(name(['coalesce(a, b)'])).not.toBe(name(['coalesce(a', ' b)']));
		expect(name(['a,b'])).not.toBe(name(['a', 'b']));
		// A column named like a set's token cannot take a set's name.
		const set = name(['species', 'island']);
		const token = set.slice('penguins_'.length, -`_s${SESSION}`.length);
		expect(name([token])).not.toBe(set);
	});

	// -----------------------------------------------------------------------
	// Fixed expressions (#197)
	// -----------------------------------------------------------------------

	it('dims a fixed SQL expression the same way as a column', async () => {
		const expr = `CASE WHEN mass < 3700 THEN 'Light' ELSE 'Heavy' END`;
		await identity.ensureColumns('penguins', { categorical: [{ key: expr, sql: expr }] });

		// Ids are content-addressed per creation: alphabetical over the outputs.
		expect(identity.identity(expr).values).toEqual(['Heavy', 'Light']);

		const rows = await db.all(
			`SELECT mass, "${identity.idColumn(expr)}" AS idx ` +
				`FROM "${identity.sourceFor('penguins', [expr])}" ORDER BY mass`
		);
		// masses 3600, 3700, 3750, 3800, 5000 -> only 3600 is under the threshold.
		// The NULL-species row is one of them: the expression classifies it, since
		// it is the expression's value that must be non-null, not the column's.
		expect(rows.map((r) => r.idx)).toEqual([1, 0, 0, 0, 0]);
	});

	it('keys the dim on the expression text, so two spellings do not collide', async () => {
		const a = `upper(species)`;
		const b = `UPPER(species)`;
		await identity.ensureColumns('penguins', { categorical: [{ key: a, sql: a }] });
		await identity.ensureColumns('penguins', { categorical: [{ key: b, sql: b }] });

		// Duplicated work, but each internally consistent, which is accepted. The failure to
		// avoid is one scale with two disagreeing dims, not two dims.
		expect(identity.dimTable(a)).not.toBe(identity.dimTable(b));
		expect(identity.identity(a).values).toEqual(identity.identity(b).values);
	});

	it('binds expression columns to the source, not to the dim', async () => {
		// A column literally named `id` collides with the dim's own column if the
		// join evaluates the expression in a scope containing both.
		await db.run(`CREATE TABLE shadowed (id INT, value VARCHAR)`);
		await db.run(`INSERT INTO shadowed VALUES (1, 'a'), (2, 'b'), (3, 'a')`);
		const expr = `CASE WHEN id > 1 THEN 'big' ELSE 'small' END`;

		await identity.ensureColumns('shadowed', { categorical: [{ key: expr, sql: expr }] });

		const rows = await db.all(
			`SELECT id, "${identity.idColumn(expr)}" AS idx FROM "${identity.sourceFor('shadowed', [expr])}" ORDER BY id`
		);
		expect(identity.identity(expr).values).toEqual(['big', 'small']);
		expect(rows.map((r) => r.idx)).toEqual([1, 0, 0]);
	});

	it('leaves the view shaped like the source, helper columns excluded', async () => {
		const expr = `CASE WHEN mass < 3700 THEN 'Light' ELSE 'Heavy' END`;
		await identity.ensureColumns('penguins', {
			categorical: ['species', { key: expr, sql: expr }]
		});

		const rows = await db.all(
			`SELECT * FROM "${identity.sourceFor('penguins', ['species', expr])}" LIMIT 1`
		);
		const cols = Object.keys(rows[0]);
		expect(cols).toEqual(
			expect.arrayContaining(['species', 'island', 'mass', identity.idColumn('species')])
		);
		expect(cols.filter((c) => c.startsWith('__dplot_key_'))).toEqual([]);
	});

	// -----------------------------------------------------------------------
	// One batch per field (IdentityExec.execBatch)
	// -----------------------------------------------------------------------

	/** A host that batches: runs the statements in order, returns the last one's rows. */
	function withBatches(gate?: Promise<void>) {
		const batches: string[][] = [];
		const host = {
			...exec,
			async execBatch(statements: string[]) {
				batches.push(statements);
				if (gate) await gate;
				for (const stmt of statements.slice(0, -1)) await db.run(stmt);
				return db.all(statements[statements.length - 1]);
			}
		};
		return { host, batches };
	}

	it('builds each field in one batch, with the same ids and present sets', async () => {
		const { host, batches } = withBatches();
		const batched = new CategoricalIdentity(host, SESSION);
		await batched.ensureColumns('penguins', { categorical: ['species'] });
		expect(batches).toHaveLength(1);
		expect(batches[0]).toHaveLength(4);

		await db.run(`CREATE TABLE more_penguins (species VARCHAR)`);
		await db.run(`INSERT INTO more_penguins VALUES ('Emperor'), ('Adelie'), (NULL)`);
		await batched.ensureColumns('more_penguins', { categorical: ['species'] });
		expect(batches).toHaveLength(2);

		// The appending table's present ids, from the batch's combined last row,
		// equal what the present table holds (the scan and join).
		const ids = batched.identity('species').ids;
		const theirs = batched.presentIds('species', 'more_penguins')!;
		expect(theirs.has(ids.get('Emperor')!)).toBe(true);
		expect(theirs.has(ids.get('Gentoo')!)).toBe(false);
		expect(theirs.has(batched.identity('species').nullId!)).toBe(true);
		const table = await db.all(
			`SELECT id FROM "${batched.presentTable('species', 'more_penguins')}" ORDER BY id`
		);
		expect(table.map((r) => Number(r.id))).toEqual([...theirs].sort((a, b) => a - b));
		expect(batched.identity('species').values).toContain('Emperor');
	});

	it('drops a batch that finishes after a reset: the identity stays empty', async () => {
		let release!: () => void;
		const gate = new Promise<void>((r) => (release = r));
		const { host, batches } = withBatches(gate);
		const batched = new CategoricalIdentity(host, SESSION);
		const pending = batched.ensureColumns('penguins', { categorical: ['species'] });
		await vi.waitFor(() => expect(batches).toHaveLength(1));
		// The reset completes first, then the batch runs and SUCCEEDS: as on the
		// engine, where the reset's DROPs queue behind the batch's message. Its
		// rows are of dims the reset dropped.
		await batched.reset();
		release();
		await Promise.allSettled([pending]);
		expect(batched.identity('species').values).toHaveLength(0);
		expect(batched.presentIds('species', 'penguins')).toBeNull();
		expect(batched.dimCovers('species', 'penguins')).toBe(false);
	});

	// -----------------------------------------------------------------------
	// Cardinality gate
	// -----------------------------------------------------------------------

	it('refuses a field with more distinct values than can render', async () => {
		await db.run(`CREATE TABLE wide AS SELECT i::VARCHAR AS k FROM range(20000) t(i)`);

		await expect(identity.ensureColumns('wide', { categorical: ['k'] })).rejects.toThrow(
			/distinct values/
		);
		// Refused before the dim exists: a runaway expression never materializes.
		const tables = await db.all(
			`SELECT table_name FROM information_schema.tables WHERE table_name = '${identity.dimTable('k')}'`
		);
		expect(tables).toHaveLength(0);
	});

	it("reads a plain column's cardinality from its statistics, without a scan", async () => {
		await identity.ensureColumns('penguins', { categorical: ['species'] });
		expect(exec.reads.some((q) => q.includes('stats('))).toBe(true);
		expect(exec.reads.some((q) => q.includes('approx_count_distinct'))).toBe(false);
	});

	it('refuses a runaway plain column through its statistics', async () => {
		await db.run(`CREATE TABLE wide2 AS SELECT i::VARCHAR AS k FROM range(20000) t(i)`);
		exec.baseTables.add('wide2');
		await expect(identity.ensureColumns('wide2', { categorical: ['k'] })).rejects.toThrow(
			/distinct values/
		);
		expect(exec.reads.some((q) => q.includes('stats('))).toBe(true);
	});

	it('does not refuse a filtered view whose base column is over the limit', async () => {
		await db.run(
			`CREATE TABLE big_k AS SELECT i::VARCHAR AS k, (i < 50)::INT AS keep FROM range(20000) t(i)`
		);
		exec.baseTables.add('big_k');
		await db.run(`CREATE VIEW small_k AS SELECT * FROM big_k WHERE keep = 1`);
		await identity.ensureColumns('small_k', { categorical: ['k'] });
		expect(identity.identity('k').values.length).toBe(50);
		// A view: no statistics read (they would be the base column's 20000).
		expect(exec.reads.some((q) => q.includes('stats('))).toBe(false);
	});

	it("confirms a base table's over-limit statistics with the scan (deletes do not shrink them)", async () => {
		await db.run(`CREATE TABLE shrunk AS SELECT i::VARCHAR AS k FROM range(20000) t(i)`);
		await db.run(`DELETE FROM shrunk WHERE CAST(k AS INT) >= 100`);
		exec.baseTables.add('shrunk');
		await identity.ensureColumns('shrunk', { categorical: ['k'] });
		expect(identity.identity('k').values.length).toBe(100);
		// Statistics still say 20000 after the delete (checked on DuckDB): over the
		// limit, so the scan confirmed the real count before any refusal.
		expect(exec.reads.some((q) => q.includes('stats('))).toBe(true);
		expect(exec.reads.some((q) => q.includes('approx_count_distinct'))).toBe(true);
	});

	it('still scans for an expression field, which has no column statistics', async () => {
		const expr = `upper("species")`;
		await identity.ensureColumns('penguins', { categorical: [{ key: expr, sql: expr }] });
		expect(exec.reads.some((q) => q.includes('approx_count_distinct'))).toBe(true);
		expect(exec.reads.some((q) => q.includes('stats('))).toBe(false);
	});

	it('builds the other fields of a call when one is refused, and reports the refusal', async () => {
		await db.run(
			`CREATE TABLE mixed AS SELECT i::VARCHAR AS k, ['a', 'b', 'c'][(i % 3) + 1] AS small FROM range(20000) t(i)`
		);
		exec.baseTables.add('mixed');
		await expect(identity.ensureColumns('mixed', { categorical: ['k', 'small'] })).rejects.toThrow(
			/distinct values/
		);
		// The dim that could be built is, for a mark that asks for it alone; the
		// view of both is not: its caller cannot render.
		expect(identity.dimCovers('small', 'mixed')).toBe(true);
		expect(identity.dimCovers('k', 'mixed')).toBe(false);
		expect(identity.sourceFor('mixed', ['k', 'small'])).toBe('mixed');
		expect(exec.statements.filter((stmt) => stmt.includes(' VIEW '))).toEqual([]);
		expect(identity.identity('small').values).toEqual(['a', 'b', 'c']);
	});

	it('reports every request before deduplication', async () => {
		const events: { table: string; fields: string[] }[] = [];
		const observed = new CategoricalIdentity(
			{
				...exec,
				observing: () => true,
				onRequest: (table, fields) => events.push({ table, fields })
			},
			SESSION
		);
		await Promise.all([
			observed.ensureColumns('penguins', { categorical: ['species'] }),
			observed.ensureColumns('penguins', { categorical: ['species', 'island'] }),
			observed.ensureDims('penguins', { categorical: ['species'] })
		]);
		expect(events).toEqual([
			{ table: 'penguins', fields: ['species'] },
			{ table: 'penguins', fields: ['island', 'species'] },
			{ table: 'penguins', fields: ['species'] }
		]);
	});

	it('builds no arguments when nothing observes', async () => {
		let calls = 0;
		const quiet = new CategoricalIdentity(
			{ ...exec, observing: () => false, onRequest: () => calls++ },
			SESSION
		);
		await quiet.ensureColumns('penguins', { categorical: ['species'] });
		expect(calls).toBe(0);
	});

	it('allows an ordinary categorical without complaint', async () => {
		await expect(identity.ensureColumns('penguins', { categorical: ['species'] })).resolves.toBe(
			identity.viewTable('penguins', ['species'])
		);
		expect(identity.identity('species').values).toHaveLength(4);
	});

	// -----------------------------------------------------------------------
	// Failure isolation between callers
	// -----------------------------------------------------------------------
	//
	// A refusal is a field's: it fails the callers that asked for that field,
	// and no mark whose own fields were fine.

	describe('a refusal belongs to the caller that asked for it', () => {
		beforeEach(async () => {
			await db.run(`CREATE TABLE mixed AS
				SELECT 'g' || (i % 3) AS good, i::VARCHAR AS wide FROM range(20000) t(i)`);
		});

		it('does not fail a concurrent caller that never asked for the bad field', async () => {
			const innocent = identity.ensureColumns('mixed', { categorical: ['good'] });
			const offender = identity.ensureColumns('mixed', { categorical: ['wide'] });

			await expect(offender).rejects.toThrow(/distinct values/);
			await expect(innocent).resolves.toBe(identity.viewTable('mixed', ['good']));
		});

		it('builds the view of the field that was not refused', async () => {
			await identity.ensureColumns('mixed', { categorical: ['good'] }).catch(() => {});
			await identity.ensureColumns('mixed', { categorical: ['wide'] }).catch(() => {});

			const rows = await db.all(`SELECT * FROM "${identity.sourceFor('mixed', ['good'])}" LIMIT 1`);
			const cols = Object.keys(rows[0]);
			expect(cols).toContain(identity.idColumn('good'));
			expect(cols).not.toContain(identity.idColumn('wide'));
			expect(identity.sourceFor('mixed', ['wide'])).toBe('mixed');
		});

		it('still refuses the bad field on a later, separate call', async () => {
			await identity.ensureColumns('mixed', { categorical: ['good', 'wide'] }).catch(() => {});
			// The sticky dim.refusal.
			await expect(identity.ensureColumns('mixed', { categorical: ['wide'] })).rejects.toThrow(
				/distinct values/
			);
		});

		it('fails the caller that asked for both, since it cannot render either way', async () => {
			await expect(
				identity.ensureColumns('mixed', { categorical: ['good', 'wide'] })
			).rejects.toThrow(/distinct values/);
			// ...but `good` is built, so a sibling mark needing only that one works.
			await expect(identity.ensureColumns('mixed', { categorical: ['good'] })).resolves.toBe(
				identity.viewTable('mixed', ['good'])
			);
		});

		it('leaves no view at all when its field is refused', async () => {
			await expect(identity.ensureColumns('mixed', { categorical: ['wide'] })).rejects.toThrow();
			expect(identity.sourceFor('mixed', ['wide'])).toBe('mixed');
			expect(exec.statements.filter((stmt) => stmt.includes(' VIEW '))).toEqual([]);
		});
	});

	// -----------------------------------------------------------------------
	// Synthetic ids
	// -----------------------------------------------------------------------

	it('acquires a synthetic id at the top of the space, through the same array', async () => {
		await identity.ensureColumns('penguins', { categorical: ['species'] });
		const held = identity.identity('species');

		const other = await identity.acquireSynthetic('species', 'Other');

		// Non-negative — scaleBand discards value < 0 before the slot lookup.
		// After the three species and the NULL category.
		expect(other.id).toBe(4);
		expect(other.label).toBe('Other');
		// Its label reads through the ordinary accessor, so labels need no branch.
		expect(held.values[other.id]).toBe('Other');
		// But it is a bucket, not a value: flagged, and out of the value -> id map.
		expect(held.synthetic.has(other.id)).toBe(true);
		expect(held.ids.has('Other')).toBe(false);
	});

	it('gives each acquire its own id, and reuses a released one', async () => {
		await identity.ensureColumns('penguins', { categorical: ['species'] });

		const a = await identity.acquireSynthetic('species', 'Other');
		const b = await identity.acquireSynthetic('species', 'Other');
		expect(b.id).not.toBe(a.id);
		const rowsBefore = identity.identity('species').values.length;

		// A remount: released, then acquired again. No new dim row.
		identity.releaseSynthetic(a);
		const c = await identity.acquireSynthetic('species', 'Other');
		expect(c.id).toBe(a.id);
		expect(identity.identity('species').values.length).toBe(rowsBefore);

		// Released ids are per label: another label never takes this one.
		identity.releaseSynthetic(c);
		const d = await identity.acquireSynthetic('species', 'Missing');
		expect(d.id).not.toBe(c.id);
		expect(identity.identity('species').values[d.id]).toBe('Missing');
	});

	it('keeps a real "Other" a category, and labels the bucket beside it apart', async () => {
		await db.run(`CREATE TABLE labelled (species VARCHAR)`);
		await db.run(`INSERT INTO labelled VALUES ('Adelie'), ('Other'), ('Gentoo')`);
		await identity.ensureColumns('labelled', { categorical: ['species'] });

		const held = identity.identity('species');
		const realId = held.ids.get('Other');
		const other = await identity.acquireSynthetic('species', 'Other');

		// Its own row, never the real category's id, and never its label.
		expect(other.id).not.toBe(realId);
		expect(other.label).toBe('Other (rest)');
		expect(held.values[other.id]).toBe('Other (rest)');
		expect(held.ids.get('Other')).toBe(realId);
		// The real row is still the only one whose value is 'Other', so the view's
		// join on value cannot fan out.
		const rows = await db.all(
			`SELECT COUNT(*) AS n FROM "${identity.dimTable('species')}" WHERE value = 'Other'`
		);
		expect(Number(rows[0].n)).toBe(1);
	});

	it('aborts an acquire a reset overtakes, in flight or queued, writing no row', async () => {
		await identity.ensureColumns('penguins', { categorical: ['species'] });
		// The first is in flight when the reset lands, the second still queued
		// behind it on the field's chain.
		const inFlight = identity.acquireSynthetic('species', 'Other');
		const queued = identity.acquireSynthetic('species', 'Other');
		const reset = identity.reset();
		await expect(inFlight).rejects.toMatchObject({ name: 'AbortError' });
		await expect(queued).rejects.toMatchObject({ name: 'AbortError' });
		await reset;

		// The new dim holds no orphan bucket from the superseded acquire.
		await identity.ensureColumns('penguins', { categorical: ['species'] });
		expect(identity.identity('species').synthetic.size).toBe(0);
		const rows = await db.all(
			`SELECT COUNT(*) AS n FROM "${identity.dimTable('species')}" WHERE label IS NOT NULL`
		);
		expect(Number(rows[0].n)).toBe(0);
	});

	it('ignores a release from before a reset', async () => {
		await identity.ensureColumns('penguins', { categorical: ['species'] });
		const stale = await identity.acquireSynthetic('species', 'Other');
		await identity.reset();

		await identity.ensureColumns('penguins', { categorical: ['species'] });
		identity.releaseSynthetic(stale);
		const fresh = await identity.acquireSynthetic('species', 'Other');
		// A fresh row of the new dim, which happens to land on the same number;
		// what matters is that it is a synthetic row there, not a reused stale one.
		expect(identity.identity('species').synthetic.has(fresh.id)).toBe(true);
		expect(fresh.generation).not.toBe(stale.generation);
	});

	it('a unique index makes the duplicate structurally impossible', async () => {
		await identity.ensureColumns('penguins', { categorical: ['species'] });
		const dim = identity.dimTable('species');

		// Columns named: the dim carries (value, label, id), and a positional
		// INSERT would fail at the binder before ever reaching the constraint
		// this test is about.
		await expect(
			db.run(`INSERT INTO "${dim}" (value, label, id) VALUES ('Adelie', NULL, 99)`)
		).rejects.toThrow(/[Cc]onstraint|unique/);
	});

	it('an append after a reservation continues past it without renumbering', async () => {
		await identity.ensureColumns('penguins', { categorical: ['species'] });
		const { id: otherId } = await identity.acquireSynthetic('species', 'Other');

		await db.run(`CREATE TABLE more_penguins (species VARCHAR)`);
		await db.run(`INSERT INTO more_penguins VALUES ('Emperor')`);
		await identity.ensureColumns('more_penguins', { categorical: ['species'] });

		const held = identity.identity('species');
		expect(held.values[otherId]).toBe('Other');
		expect(held.ids.get('Emperor')).toBe(otherId + 1);
	});

	// -----------------------------------------------------------------------
	// Append from a second table
	// -----------------------------------------------------------------------

	it('appends unseen values from a second table with continuing ids', async () => {
		await identity.ensureColumns('penguins', { categorical: ['species'] });

		await db.run(`CREATE TABLE more_penguins (species VARCHAR)`);
		// Adelie is already known; Emperor and Rockhopper are new.
		await db.run(`INSERT INTO more_penguins VALUES ('Emperor'), ('Adelie'), ('Rockhopper')`);
		await identity.ensureColumns('more_penguins', { categorical: ['species'] });

		const rows = await db.all(
			`SELECT value, id FROM "${identity.dimTable('species')}" ORDER BY id`
		);
		expect(rows).toEqual([
			{ value: 'Adelie', id: 0 },
			{ value: 'Chinstrap', id: 1 },
			{ value: 'Gentoo', id: 2 },
			{ value: null, id: 3 },
			{ value: 'Emperor', id: 4 },
			{ value: 'Rockhopper', id: 5 }
		]);
	});

	it('shares one dim across tables, so the same value gets the same id', async () => {
		await identity.ensureColumns('penguins', { categorical: ['species'] });
		await db.run(`CREATE TABLE more_penguins (species VARCHAR)`);
		await db.run(`INSERT INTO more_penguins VALUES ('Emperor'), ('Adelie')`);
		await identity.ensureColumns('more_penguins', { categorical: ['species'] });

		const col = identity.idColumn('species');
		const a = await db.all(
			`SELECT "${col}" AS idx FROM "${identity.sourceFor('penguins', ['species'])}" WHERE species = 'Adelie' LIMIT 1`
		);
		const b = await db.all(
			`SELECT "${col}" AS idx FROM "${identity.sourceFor('more_penguins', ['species'])}" WHERE species = 'Adelie'`
		);

		expect(a[0].idx).toBe(b[0].idx);
	});

	it('does not duplicate a value already in the dim', async () => {
		await identity.ensureColumns('penguins', { categorical: ['species'] });
		await db.run(`CREATE TABLE more_penguins (species VARCHAR)`);
		await db.run(`INSERT INTO more_penguins VALUES ('Adelie'), ('Adelie'), ('Gentoo')`);
		await identity.ensureColumns('more_penguins', { categorical: ['species'] });

		const rows = await db.all(
			`SELECT value, COUNT(*) AS n FROM "${identity.dimTable('species')}" GROUP BY value HAVING COUNT(*) > 1`
		);
		expect(rows).toEqual([]);
	});

	it('appends correctly when two TABLES register one field concurrently', async () => {
		// Two independent calls against one dim. Without serializing per field
		// they both see tables.size === 0
		// and both take the create branch — the second's CREATE TABLE IF NOT
		// EXISTS is a silent no-op and its categories never reach the dim.
		// Caught in the browser: a second table's Emperor rows never appeared.
		await db.run(`CREATE TABLE more_penguins (species VARCHAR)`);
		await db.run(`INSERT INTO more_penguins VALUES ('Emperor')`);

		await Promise.all([
			identity.ensureColumns('penguins', { categorical: ['species'] }),
			identity.ensureColumns('more_penguins', { categorical: ['species'] })
		]);

		const values = (
			await db.all(`SELECT value FROM "${identity.dimTable('species')}" ORDER BY id`)
		).map((r) => r.value);
		expect(values).toContain('Emperor');
		// Adelie, Chinstrap, Gentoo, Emperor and one NULL row, whichever table
		// came first.
		expect(values).toHaveLength(5);
		expect(values.filter((v) => v === null)).toHaveLength(1);

		// And ids stay dense with no duplicates, whichever table won the race.
		const ids = (await db.all(`SELECT id FROM "${identity.dimTable('species')}" ORDER BY id`)).map(
			(r) => Number(r.id)
		);
		expect(ids).toEqual([0, 1, 2, 3, 4]);
	});

	it('both views resolve ids for a concurrently-registered shared field', async () => {
		await db.run(`CREATE TABLE more_penguins (species VARCHAR)`);
		await db.run(`INSERT INTO more_penguins VALUES ('Emperor')`);

		await Promise.all([
			identity.ensureColumns('penguins', { categorical: ['species'] }),
			identity.ensureColumns('more_penguins', { categorical: ['species'] })
		]);

		const col = identity.idColumn('species');
		const emperor = await db.all(
			`SELECT "${col}" AS idx FROM "${identity.sourceFor('more_penguins', ['species'])}"`
		);
		// -1 would mean the row exists but has no identity — the sentinel, not a
		// crash, which is how this would otherwise reach the GPU.
		expect(emperor[0].idx).not.toBe(-1);
		expect(identity.values('species')[emperor[0].idx as number]).toBe('Emperor');
	});

	// -----------------------------------------------------------------------
	// One CREATE per view
	// -----------------------------------------------------------------------

	it('concurrent callers of one field set share one view build', async () => {
		const names = await Promise.all([
			identity.ensureColumns('penguins', { categorical: ['species'] }),
			identity.ensureColumns('penguins', { categorical: ['species'] }),
			identity.ensureColumns('penguins', { categorical: ['species', 'island'] }),
			identity.ensureColumns('penguins', { categorical: ['island', 'species'] })
		]);

		expect(names[1]).toBe(names[0]);
		expect(names[3]).toBe(names[2]);
		const views = exec.statements.filter((s) => s.includes('CREATE OR REPLACE VIEW'));
		expect(views.length).toBe(2);
		// The dims too: each field's is built once.
		const dims = exec.statements.filter((s) => s.startsWith('CREATE TABLE IF NOT EXISTS'));
		expect(dims.length).toBe(2);
	});

	it('every concurrent caller can use the columns it asked for once it resolves', async () => {
		const [species, island] = await Promise.all([
			identity.ensureColumns('penguins', { categorical: ['species'] }),
			identity.ensureColumns('penguins', { categorical: ['island'] })
		]);

		const s = await db.all(
			`SELECT "${identity.idColumn('species')}" AS s FROM "${species}" LIMIT 1`
		);
		const i = await db.all(`SELECT "${identity.idColumn('island')}" AS i FROM "${island}" LIMIT 1`);
		expect(s[0].s).toBeTypeOf('number');
		expect(i[0].i).toBeTypeOf('number');
	});

	it('never replaces a view: a field asked for later is another view', async () => {
		// A mark reading the first view mid-flight keeps the relation it has.
		const first = identity.ensureColumns('penguins', { categorical: ['species'] });
		await new Promise((r) => setTimeout(r, 0));
		const second = identity.ensureColumns('penguins', { categorical: ['island'] });
		const [speciesView, islandView] = await Promise.all([first, second]);

		const views = exec.statements.filter((s) => s.includes('CREATE OR REPLACE VIEW'));
		expect(views.length).toBe(2);
		expect(views[0]).toContain(`"${speciesView}"`);
		expect(views[1]).toContain(`"${islandView}"`);
		expect(views[1]).not.toContain(identity.idColumn('species'));
	});

	it('creates a view again after its CREATE failed', async () => {
		const failing = { ...exec, fail: true };
		const run = exec.exec.bind(exec);
		failing.exec = async (sql: string | string[]) => {
			if (failing.fail && String(sql).includes('CREATE OR REPLACE VIEW')) throw new Error('boom');
			return run(sql);
		};
		const flaky = new CategoricalIdentity(failing, SESSION);

		await expect(flaky.ensureColumns('penguins', { categorical: ['species'] })).rejects.toThrow(
			'boom'
		);
		expect(flaky.sourceFor('penguins', ['species'])).toBe('penguins');

		failing.fail = false;
		const view = await flaky.ensureColumns('penguins', { categorical: ['species'] });
		const rows = await db.all(`SELECT COUNT(*) AS n FROM "${view}"`);
		expect(Number(rows[0].n)).toBe(5);
	});

	it('a caller asking only for present fields still awaits an in-flight rebuild', async () => {
		const build = identity.ensureColumns('penguins', { categorical: ['species'] });
		// Same field, while the first build is still running.
		const piggyback = identity.ensureColumns('penguins', { categorical: ['species'] });
		await Promise.all([build, piggyback]);

		// The view must exist by the time the second promise resolves.
		const rows = await db.all(
			`SELECT COUNT(*) AS n FROM "${identity.sourceFor('penguins', ['species'])}"`
		);
		expect(Number(rows[0].n)).toBe(5);
	});

	// -----------------------------------------------------------------------
	// Labels
	// -----------------------------------------------------------------------

	it('exposes values indexed by id', async () => {
		await identity.ensureColumns('penguins', { categorical: ['species'] });
		expect(identity.values('species')).toEqual(['Adelie', 'Chinstrap', 'Gentoo', null]);
	});

	it('grows the SAME array in place when a second table appends', async () => {
		await identity.ensureColumns('penguins', { categorical: ['species'] });
		// A scale takes the reference at its own setup, before the second table
		// exists. A snapshot here is what breaks, and only in multi-table
		// charts — ids from the later table index past the end of the copy.
		const held = identity.values('species');

		await db.run(`CREATE TABLE more_penguins (species VARCHAR)`);
		await db.run(`INSERT INTO more_penguins VALUES ('Emperor')`);
		await identity.ensureColumns('more_penguins', { categorical: ['species'] });

		expect(held).toBe(identity.values('species'));
		expect(held).toEqual(['Adelie', 'Chinstrap', 'Gentoo', null, 'Emperor']);
	});

	it('owns both directions of the bijection, and they agree', async () => {
		// The reverse map used to be rebuilt per scale, with a
		// length-based self-heal because the array it mirrored was live and owned
		// elsewhere. One writer now rewrites both in a single pass.
		await identity.ensureColumns('penguins', { categorical: ['species'] });

		const fi = identity.identity('species');
		expect(fi.values).toEqual(['Adelie', 'Chinstrap', 'Gentoo', null]);
		for (let id = 0; id < fi.values.length; id++) {
			expect(fi.ids.get(fi.values[id])).toBe(id);
		}
		expect(fi.ids.size).toBe(fi.values.length);
	});

	it('grows both directions together when a second table appends', async () => {
		await identity.ensureColumns('penguins', { categorical: ['species'] });
		// Adopted before the second table exists, as a scale does at setup.
		const held = identity.identity('species');
		expect(held.ids.get('Emperor')).toBeUndefined();

		await db.run(`CREATE TABLE more_penguins (species VARCHAR)`);
		await db.run(`INSERT INTO more_penguins VALUES ('Emperor')`);
		await identity.ensureColumns('more_penguins', { categorical: ['species'] });

		// Same object, both directions extended — no staleness test anywhere.
		expect(held).toBe(identity.identity('species'));
		expect(held.values[4]).toBe('Emperor');
		expect(held.ids.get('Emperor')).toBe(4);
		expect(held.ids.size).toBe(held.values.length);
	});

	it('labels stay aligned with the ids in the view', async () => {
		await identity.ensureColumns('penguins', { categorical: ['species'] });
		const labels = identity.values('species');

		const rows = await db.all(
			`SELECT species, "${identity.idColumn('species')}" AS idx ` +
				`FROM "${identity.sourceFor('penguins', ['species'])}" WHERE species IS NOT NULL`
		);
		for (const row of rows) {
			expect(labels[row.idx as number]).toBe(row.species);
		}
	});

	// -----------------------------------------------------------------------
	// Reset
	// -----------------------------------------------------------------------

	it('reset drops views and dims and forgets state', async () => {
		await identity.ensureColumns('penguins', { categorical: ['species'] });
		const dimName = identity.dimTable('species');

		await identity.reset();

		expect(identity.sourceFor('penguins', ['species'])).toBe('penguins');
		const views = await db.all(
			`SELECT table_name FROM information_schema.tables ` +
				`WHERE table_name = '${identity.viewTable('penguins', ['species'])}'`
		);
		expect(views).toEqual([]);
		const tables = await db.all(
			`SELECT table_name FROM information_schema.tables WHERE table_name = '${dimName}'`
		);
		expect(tables).toEqual([]);
	});

	it('rebuilds from scratch after reset, renumbering against current data', async () => {
		await identity.ensureColumns('penguins', { categorical: ['species'] });
		await identity.reset();

		// Simulate a data reload that removes a category.
		await db.run(`DELETE FROM penguins WHERE species = 'Adelie'`);
		await identity.ensureColumns('penguins', { categorical: ['species'] });

		const rows = await db.all(
			`SELECT value, id FROM "${identity.dimTable('species')}" ORDER BY id`
		);
		expect(rows).toEqual([
			{ value: 'Chinstrap', id: 0 },
			{ value: 'Gentoo', id: 1 },
			{ value: null, id: 2 }
		]);
	});

	// -----------------------------------------------------------------------
	// Naming
	// -----------------------------------------------------------------------

	it('keeps bare identifiers clean and disambiguates the rest', () => {
		expect(identity.idColumn('species')).toBe('__dplot_species_idx');

		// Both sanitize to the same token, so they must not share a dim.
		expect(identity.idColumn('a.b')).not.toBe(identity.idColumn('a-b'));
		expect(identity.dimTable('a.b')).not.toBe(identity.dimTable('a-b'));
	});

	it('names an expression key by hash, so identifiers stay short', () => {
		// Sanitizing the text instead gave 150+ characters for this expression,
		// growing without bound with the expression itself.
		const expr = `CASE WHEN mass < 3700 THEN 'Light'
		                   WHEN mass < 4500 THEN 'Medium'
		                   ELSE 'Heavy' END`;
		expect(identity.idColumn(expr).length).toBeLessThan(32);
		expect(identity.dimTable(expr).length).toBeLessThan(40);

		// Still keyed on the exact text: whitespace differences are different
		// fields, which is accepted as duplicated-but-correct.
		expect(identity.idColumn(expr)).not.toBe(identity.idColumn(expr.replace(/\s+/g, ' ')));
	});

	it('handles a field name needing sanitization end to end', async () => {
		await db.run(`CREATE TABLE odd ("my field" VARCHAR)`);
		await db.run(`INSERT INTO odd VALUES ('x'), ('y')`);

		await identity.ensureColumns('odd', { categorical: ['my field'] });

		const rows = await db.all(
			`SELECT "${identity.idColumn('my field')}" AS idx FROM "${identity.sourceFor('odd', ['my field'])}" ORDER BY idx`
		);
		expect(rows).toEqual([{ idx: 0 }, { idx: 1 }]);
	});

	describe('cardinality is a property of the dim, not of one table', () => {
		// The pre-flight check runs approx_count_distinct against a single
		// source table, but the dim spans every table that registers the field, and
		// the dim is what sizes the slot table. Two tables under the limit
		// individually can union to a dim over it.

		it('refuses when a second table pushes the dim over the limit', async () => {
			await exec.exec(`CREATE TABLE lo AS SELECT 'a' || i AS k FROM range(6000) t(i)`);
			await exec.exec(`CREATE TABLE hi AS SELECT 'b' || i AS k FROM range(6000) t(i)`);

			// Each table on its own is comfortably under MAX_IDENTITY_CARDINALITY.
			await identity.ensureColumns('lo', { categorical: ['k'] });
			expect(identity.values('k').length).toBe(6000);

			// Together they are not. The pre-flight cannot see this; the dim size can.
			await expect(identity.ensureColumns('hi', { categorical: ['k'] })).rejects.toThrow(
				/across every table registering it/
			);
		});

		it('names the page-wide buffer budget only in the dim-size refusal', async () => {
			await exec.exec(`CREATE TABLE huge AS SELECT 'v' || i AS k FROM range(12000) t(i)`);

			// The single-table pre-flight fires first here, and it must NOT claim the
			// shared-buffer reasoning — it has only looked at one table.
			await expect(identity.ensureColumns('huge', { categorical: ['k'] })).rejects.toThrow(
				/distinct values in this table/
			);
		});
	});

	describe('dim id order and colour domain order', () => {
		// The SQL stack path orders its cumulative window by the series channel,
		// which since `58b0023` carries a dim id. Its comment claims that
		// reproduces the legend's stacking order "for free". That is true only
		// because TWO independent orderings agree:
		//
		//   the dim   ROW_NUMBER() OVER (ORDER BY value)      -> ids
		//   the scale SELECT DISTINCT color ORDER BY color    -> legend order
		//
		// Nothing enforces the agreement, and nothing would fail if it broke —
		// the chart would simply stack in a different order than it lists. These
		// pin it, so whoever changes either side gets a failure instead.

		beforeEach(async () => {
			// Deliberately not inserted in alphabetical order: if either side
			// happened to use insertion order, that would look correct here.
			await db.run(`CREATE TABLE sales (grade VARCHAR)`);
			await db.run(`INSERT INTO sales VALUES ('medium'), ('high'), ('low'), ('high')`);
		});

		it('assigns ids in the same order the colour domain is fetched in', async () => {
			await identity.ensureColumns('sales', { categorical: ['grade'] });
			const ids = identity.identity('grade').ids;

			// Exactly the query domain-queries runs for an ordinal colour scale.
			const domain = (await db.all(`SELECT DISTINCT grade FROM sales ORDER BY grade`)).map(
				(r) => r.grade as string
			);

			const idsInDomainOrder = domain.map((v) => ids.get(v)!);
			expect(idsInDomainOrder).toEqual([...idsInDomainOrder].sort((a, b) => a - b));
			expect(idsInDomainOrder).toEqual([0, 1, 2]);
		});

		it('DIVERGES once a second table appends to the dim', async () => {
			// The known limit, pinned as behaviour rather than left to be
			// discovered. The dim is append-only, so a second table's new
			// categories get ids AFTER every existing one instead of interleaving
			// alphabetically. A stacked mark on that table then orders by
			// insertion epoch, not by its legend.
			await identity.ensureColumns('sales', { categorical: ['grade'] });
			await db.run(`CREATE TABLE sales2 AS SELECT * FROM (VALUES ('critical'), ('low')) t(grade)`);
			await identity.ensureColumns('sales2', { categorical: ['grade'] });

			const ids = identity.identity('grade').ids;
			const domain = (await db.all(`SELECT DISTINCT grade FROM sales2 ORDER BY grade`)).map(
				(r) => r.grade as string
			);

			// 'critical' sorts first but was appended last, so domain order and
			// id order disagree. If this ever starts passing as ascending, the
			// dim stopped being append-only, and ids are no longer stable.
			const idsInDomainOrder = domain.map((v) => ids.get(v)!);
			expect(idsInDomainOrder).not.toEqual([...idsInDomainOrder].sort((a, b) => a - b));
			expect(ids.get('critical')).toBeGreaterThan(ids.get('low')!);
		});
	});

	it('keeps refusing an oversized dim, rather than only the first time', async () => {
		// The refusal used to fire exactly once: it threw AFTER marking the table
		// done, so a mark re-running setup hit `tables.has(table)`, returned
		// early, and rendered against the dim that had just been rejected.
		await db.run(`CREATE TABLE huge AS SELECT i::VARCHAR AS c FROM range(10001) t(i)`);

		await expect(identity.ensureColumns('huge', { categorical: ['c'] })).rejects.toThrow(
			/distinct values across every table/
		);
		// The retry is the case that regressed. Same error, not a silent pass.
		await expect(identity.ensureColumns('huge', { categorical: ['c'] })).rejects.toThrow(
			/distinct values across every table/
		);
	});

	it('refuses a second, smaller table on a dim that was already refused', async () => {
		// What the docstring always claimed: the dim IS too big, so inheriting it
		// must fail regardless of which table asks next.
		await db.run(`CREATE TABLE huge2 AS SELECT i::VARCHAR AS c2 FROM range(10001) t(i)`);
		await db.run(`CREATE TABLE tiny2 AS SELECT 'a' AS c2`);

		await expect(identity.ensureColumns('huge2', { categorical: ['c2'] })).rejects.toThrow();
		await expect(identity.ensureColumns('tiny2', { categorical: ['c2'] })).rejects.toThrow(
			/distinct values across every table/
		);
	});
});
