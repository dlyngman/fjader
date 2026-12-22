/**
 * A stack under a `group`: each sub-band is a stack of its own. Penguins by
 * island, the species stacked within each year. The SQL stack in DuckDB, and
 * the JS one on the same rows.
 */
import { afterAll, describe, expect, it } from 'vitest';
import duckdb from 'duckdb';
import { Query, column, type SelectQuery } from '@uwdata/mosaic-sql';
import { ObjectDataAccessor } from '$lib/data/DataAccessor';
import type { MarkConfig } from '$lib/types';
import { stackY } from './stack';

const db = new duckdb.Database(':memory:');
afterAll(() => new Promise<void>((resolve) => db.close(() => resolve())));

// island, species, year (group), count
const ROWS = [
	[0, 0, 0, 10],
	[0, 1, 0, 5],
	[0, 0, 1, 7],
	[0, 1, 1, 3],
	[1, 0, 0, 2],
	[1, 0, 1, 4]
].map(([x, fill, group, y2]) => ({ x, fill, group, y2 }));

const config = (over: Partial<MarkConfig>) =>
	({ markType: 'bary', table: 't', x: 'x', y: 'y2', fill: 'fill', ...over }) as MarkConfig;
const GROUPED = config({ series: 'group', group: 'group' });

const key = (r: Record<string, unknown>) => `${r.x} ${r.group} ${r.fill}`;
async function inSql(c: MarkConfig) {
	const values = ROWS.map((r) => `(${r.x}, ${r.fill}, ${r.group}, ${r.y2}::DOUBLE)`).join(', ');
	const base = Query.from('t').select(
		Object.fromEntries(['x', 'fill', 'group', 'y2'].map((c) => [c, column(c)]))
	) as SelectQuery;
	const text = `WITH t AS (SELECT * FROM (VALUES ${values}) v(x, fill, "group", y2)) SELECT * FROM (${stackY().apply(base, c)})`;
	const rows = await new Promise<Record<string, unknown>[]>((resolve, reject) =>
		db.all(text, (e: Error | null, r: Record<string, unknown>[]) => (e ? reject(e) : resolve(r)))
	);
	return new Map(rows.map((r) => [key(r), [Number(r.y0), Number(r.y1)]]));
}
function inJs(c: MarkConfig) {
	const out = stackY({ engine: 'js' }).apply(new ObjectDataAccessor(ROWS), c);
	const [y0, y1] = ['y0', 'y1'].map((n) => out.getColumn(n) as Float32Array);
	return new Map(ROWS.map((r, i) => [key(r), [y0[i], y1[i]]]));
}

describe('a stack within each sub-band', () => {
	it.each([
		['SQL', inSql],
		['JS', inJs]
	])('%s: the fill stacks from 0 in every group', async (_name, run) => {
		const at = await run(GROUPED);
		// Island 0, year 0: 10, then 5 on it. Year 1 starts again from 0.
		expect(at.get('0 0 0')).toEqual([0, 10]);
		expect(at.get('0 0 1')).toEqual([10, 15]);
		expect(at.get('0 1 0')).toEqual([0, 7]);
		expect(at.get('0 1 1')).toEqual([7, 10]);
		expect(at.get('1 0 0')).toEqual([0, 2]);
		expect(at.get('1 1 0')).toEqual([0, 4]);
	});

	it('with no fill, a bar a group, each from 0', async () => {
		const plain = config({ fill: undefined, series: 'group', group: 'group' });
		const only = await inSql(plain);
		expect(only.get('1 0 0')).toEqual([0, 2]);
		expect(only.get('1 1 0')).toEqual([0, 4]);
	});
});
