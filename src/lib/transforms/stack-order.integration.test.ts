/**
 * A stack takes its series in the fill's pinned order (MarkConfig.seriesOrder),
 * its first value at the base, in SQL and in JS alike. Without one, in id
 * order: the values' sorted order, which for levels like `0`, `1–4`, `5–10`,
 * `11+` is not the order they mean (`11+` sorts before `5–10`).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import duckdb from 'duckdb';
import { Query, column, type SelectQuery } from '@uwdata/mosaic-sql';
import { stackY } from './index';
import { ColumnDataAccessor } from '$lib/data/DataAccessor';
import type { JsTransform, MarkConfig, SqlTransform } from '$lib/types';

interface DB {
	run(sql: string): Promise<void>;
	all(sql: string): Promise<Record<string, unknown>[]>;
	close(): Promise<void>;
}

function openDB(): DB {
	const db = new duckdb.Database(':memory:');
	return {
		run: (sql) => new Promise((res, rej) => db.run(sql, (e: Error | null) => (e ? rej(e) : res()))),
		all: (sql) =>
			new Promise((res, rej) =>
				db.all(sql, (e: Error | null, rows: Record<string, unknown>[]) => (e ? rej(e) : res(rows)))
			),
		close: () => new Promise((res, rej) => db.close((e: Error | null) => (e ? rej(e) : res())))
	};
}

// One month; the level ids as a dim gives them, by sorted value:
// 0 '0', 1 '1–4', 2 '11+', 3 '5–10'; and 4, a level the pin leaves out.
const ROWS = [
	{ x: 0, s: 0, y: 40 },
	{ x: 0, s: 1, y: 30 },
	{ x: 0, s: 2, y: 5 },
	{ x: 0, s: 3, y: 20 },
	{ x: 0, s: 4, y: 5 }
];
const VALUES = ROWS.map((r) => `(${r.x}, ${r.s}, ${r.y}.0)`).join(', ');
const query = (): SelectQuery =>
	Query.from('levels_t').select({ x: column('x'), s: column('s'), y: column('y') }) as SelectQuery;

/** The meant order: '0', '1–4', '5–10', '11+'. */
const PINNED = [0, 1, 3, 2];
const config = (extra: Partial<MarkConfig> = {}): MarkConfig =>
	({
		markType: 'areaY',
		x: 'x',
		y: 'y',
		fill: 's',
		identity: { s: { dim: 'levels', size: 5, positional: false } },
		...extra
	}) as MarkConfig;

/** Series ids from the base up, by where each one's band starts. */
function stackedOrder(rows: { s: unknown; y0: unknown }[]): number[] {
	return [...rows].sort((a, b) => Number(a.y0) - Number(b.y0)).map((r) => Number(r.s));
}

describe('a stack takes its series in the pinned order', () => {
	let db: DB;
	beforeAll(async () => {
		db = openDB();
		await db.run(`CREATE TABLE levels_t AS SELECT * FROM (VALUES ${VALUES}) v(x, s, y)`);
	});
	afterAll(async () => await db.close());

	it('SQL: pinned first, in pinned order; an unlisted series after', async () => {
		const q = (stackY() as SqlTransform).apply(query(), config({ seriesOrder: PINNED }));
		const rows = await db.all(q.toString());
		expect(stackedOrder(rows as never)).toEqual([0, 1, 3, 2, 4]);
	});

	it('SQL: in id order without a pin, or before identity lands', async () => {
		for (const cfg of [config(), config({ seriesOrder: PINNED, identity: {} })]) {
			const q = (stackY() as SqlTransform).apply(query(), cfg);
			const rows = await db.all(q.toString());
			expect(stackedOrder(rows as never)).toEqual([0, 1, 2, 3, 4]);
		}
	});

	it('SQL: a 100% stack in pinned order reaches 1 at the top', async () => {
		const q = (stackY({ offset: 'expand' }) as SqlTransform).apply(
			query(),
			config({ seriesOrder: PINNED })
		);
		const rows = await db.all(q.toString());
		const top = rows.find((r) => Number(r.s) === 4)!;
		expect(Number(top.y1)).toBeCloseTo(1, 6);
		const base = rows.find((r) => Number(r.s) === 0)!;
		expect(Number(base.y0)).toBe(0);
	});

	it('JS: the same order, each row’s boundaries at its own index', () => {
		const data = new ColumnDataAccessor(
			{ x: ROWS.map((r) => r.x), s: ROWS.map((r) => r.s), y: ROWS.map((r) => r.y) },
			ROWS.length
		);
		const out = (stackY({ engine: 'js' }) as JsTransform).apply(
			data,
			config({ seriesOrder: PINNED })
		);
		const y0 = out.getColumn('y0')!;
		const rows = ROWS.map((r, i) => ({ s: r.s, y0: y0[i] }));
		expect(stackedOrder(rows)).toEqual([0, 1, 3, 2, 4]);
		// '11+' (id 2) sits on '5–10' (id 3): 40 + 30 + 20.
		expect(Number(y0[2])).toBe(90);
	});

	it('JS: in arrival order without a pin', () => {
		const data = new ColumnDataAccessor(
			{ x: ROWS.map((r) => r.x), s: ROWS.map((r) => r.s), y: ROWS.map((r) => r.y) },
			ROWS.length
		);
		const out = (stackY({ engine: 'js' }) as JsTransform).apply(data, config());
		const y0 = out.getColumn('y0')!;
		expect(stackedOrder(ROWS.map((r, i) => ({ s: r.s, y0: y0[i] })))).toEqual([0, 1, 2, 3, 4]);
	});
});
