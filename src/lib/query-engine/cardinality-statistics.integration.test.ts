import { tableFromIPC } from '@uwdata/flechette';
import { describe, expect, it } from 'vitest';
import { CategoricalIdentity } from './categorical-identity';
import { openWasm } from './wasm-connection.test.helper';

/**
 * A field of too many categories in one table, whose statistics say far fewer:
 * on the browser's engine, whose sample is what is off (docs/duckdb-upgrade.md).
 */
describe('a table over the category limit, by statistics that say it is under', () => {
	it('is refused alone: the field’s other tables still draw', { timeout: 60_000 }, async () => {
		const db = await openWasm();
		const queryRows = async (sql: string) => {
			const table = tableFromIPC((await db.queryIPC(sql)) as never, {});
			return table.toArray() as Record<string, unknown>[];
		};
		const identity = new CategoricalIdentity(
			{ exec: (sql: string) => db.exec(sql), queryRows, isBaseTable: () => true } as never,
			't'
		);
		for (const n of [3000, 20_000]) {
			await db.exec(
				`CREATE TABLE of_${n} AS SELECT s::INT AS s FROM range(${n}) a(s), range(5) b(x)`
			);
		}
		const [{ s }] = await queryRows('SELECT stats(s) AS s FROM of_20000 LIMIT 1');
		// What makes this the case it is: under the limit of 10,000.
		expect(Number(/Approx Unique: (\d+)/.exec(String(s))![1])).toBeLessThan(10_000);

		const ask = (table: string) => identity.ensureColumns(table, { categorical: ['s'] });
		await ask('of_3000');
		await expect(ask('of_20000')).rejects.toThrow(/distinct values in this table/);
		await expect(ask('of_3000')).resolves.toBeTruthy();
		expect(identity.identity('s').values).toHaveLength(3000);
	});
});
