/**
 * Integration test: a click on a category filters by it, whatever type its
 * column has. The value goes from the field's dim through JS and back into
 * SQL; in the browser a date or a time makes that trip as a number, which
 * DuckDB does not compare with one. So on the browser's engine, not node's.
 */

import { afterAll, beforeAll, beforeEach, describe, it, expect, vi } from 'vitest';
import { column, count } from '@uwdata/mosaic-sql';
import { QueryEngine } from './QueryEngine';
import { FilterGroup } from './FilterGroup.svelte';
import type { MarkHandle } from './MarkHandle.svelte';
import { TransformCompiler } from '$lib/transforms/TransformCompiler';
import { buildQueryParts } from './query-builder';
import { BandScaleState } from '$lib/scales/BandScaleState.svelte';
import { openWasm } from './wasm-connection.test.helper';

/** An expression over i = 0..11 with several categories, by its type. */
const TYPES: Record<string, string> = {
	VARCHAR: `'c' || (i % 3)`,
	ENUM: `('e' || (i % 3))::ENUM('e0', 'e1', 'e2')`,
	INTEGER: `i % 3`,
	DOUBLE: `(i % 3) / 7`,
	'DECIMAL(9,2)': `((i % 3) / 10)::DECIMAL(9,2)`,
	BOOLEAN: `i % 2 = 0`,
	DATE: `DATE '2024-01-01' + (i % 3)::INTEGER`,
	'DATE, before 1970': `DATE '1912-04-14' + (i % 3)::INTEGER`,
	TIMESTAMP: `TIMESTAMP '2024-01-01 08:30:00.123456' + to_microseconds(i % 3)`,
	'TIMESTAMP, before 1970': `TIMESTAMP '1912-04-14 23:40:00.000001' + to_microseconds(i % 3)`,
	TIMESTAMP_S: `(TIMESTAMP '2024-01-01' + INTERVAL (i % 3) SECOND)::TIMESTAMP_S`,
	TIMESTAMP_MS: `(TIMESTAMP '2024-01-01' + INTERVAL (i % 3) MILLISECOND)::TIMESTAMP_MS`,
	TIMESTAMP_NS: `(TIMESTAMP '2024-01-01' + to_microseconds(i % 3))::TIMESTAMP_NS`,
	TIMESTAMPTZ: `('2024-01-01 08:30:00.12345' || (i % 3) || '+02')::TIMESTAMPTZ`,
	TIME: `TIME '08:30:00.5' + to_microseconds(i % 3)`
};

let engine: QueryEngine;
let group: FilterGroup;
let made = 0;
beforeAll(async () => {
	engine = new QueryEngine(await openWasm());
}, 30_000);
afterAll(() => engine.destroy());
beforeEach(() => {
	group = new FilterGroup();
	group.setEngine(engine);
});

/** A table with the field `f` of this type (and one NULL row), its categories known, and a mark counting it. */
async function setup(expr: string): Promise<{ table: string; f: string; mark: MarkHandle }> {
	const n = made++;
	const [table, f] = [`t${n}`, `f${n}`];
	await engine.exec(
		`CREATE TABLE ${table} AS SELECT ${expr} AS ${f}, i % 2 AS g FROM range(12) r(i)
		 UNION ALL SELECT NULL, 0`
	);
	await engine.ensureColumns(table, { categorical: [f] });
	const mark = engine.registerMark(
		`m${n}`,
		{
			table,
			baseTable: table,
			parts: buildQueryParts({ g: column('g'), n: count() }, null, false),
			schema: new Map(),
			transformCompiler: new TransformCompiler([]),
			route: { reads: [], chart: null }
		},
		group
	);
	await settle(mark, () => mark.updateParams({ sort: undefined, limit: undefined }));
	return { table, f, mark };
}

/** The rows the mark counts once `action` has re-queried it; its error, if it has one. */
async function settle(mark: MarkHandle, action: () => void): Promise<number> {
	const version = mark.dataVersion;
	action();
	await vi.waitFor(
		() => {
			if (mark.error) throw mark.error;
			expect(mark.dataVersion).toBeGreaterThan(version);
		},
		{ interval: 2 }
	);
	let n = 0;
	for (const row of mark.arrowTable!.toArray() as { n: number }[]) n += Number(row.n);
	return n;
}

describe('a category’s label', () => {
	const labels = async (type: string) => {
		const { f } = await setup(TYPES[type]);
		const band = new BandScaleState(f, [], { sourceField: f });
		band.setIdentity(engine.identityFor(f));
		return engine.categoryValues(f).map(band.categoryFormat());
	};

	it('of a date or a time reads as one, apart from every other, and NULL as (null)', async () => {
		for (const type of Object.keys(TYPES).filter((t) => /^(DATE|TIME)/.test(t))) {
			const written = await labels(type);
			expect(new Set(written).size, type).toBe(4);
			expect(written.pop(), type).toBe('(null)');
			for (const label of written) {
				expect(label, type).toMatch(type === 'TIME' ? /8:30:00\.5/ : /\b(2024|1912)\b/);
			}
		}
	});

	it('of any other type is the value', async () => {
		expect(await labels('VARCHAR')).toEqual(['c0', 'c1', 'c2', '(null)']);
		expect(await labels('INTEGER')).toEqual(['0', '1', '2', '(null)']);
	});
});

describe('a click on a category', () => {
	for (const [type, expr] of Object.entries(TYPES)) {
		it(`filters by it, and by NULL (${type})`, async () => {
			const { f, mark } = await setup(expr);
			const values = engine.categoryValues(f);
			const each = 12 / (values.length - 1);
			const toggle = group.registerToggle(f);
			for (const value of values) {
				expect(await settle(mark, () => toggle.set([[value]]))).toBe(value === null ? 1 : each);
			}
			expect(await settle(mark, () => toggle.set([[values[0]], [values[1]], [null]]))).toBe(
				2 * each + 1
			);
		});
	}

	it('filters by a date from a preagg table that holds the values themselves', async () => {
		const { table, f, mark } = await setup(TYPES.DATE);
		// Rows the dim has not seen, so the preagg table has no ids to go by.
		const more = `${table}_more`;
		await engine.exec(`CREATE TABLE ${more} AS SELECT * FROM ${table}`);
		const other = engine.registerMark(
			`${more}_mark`,
			{
				table: more,
				baseTable: more,
				parts: buildQueryParts({ g: column('g'), n: count() }, null, false),
				schema: new Map(),
				transformCompiler: new TransformCompiler([]),
				route: { reads: [], chart: null }
			},
			group
		);
		await settle(other, () => other.updateParams({ sort: undefined, limit: undefined }));
		const toggle = group.registerToggle(f);
		const sent: string[] = [];
		const stop = engine.observeStatements((s) => sent.push(s.sql));
		const activate = vi.spyOn(engine, 'activate');
		toggle.activate();
		await activate.mock.results[0].value;
		expect(sent.some((s) => s.includes('__dplot_preagg_'))).toBe(true);
		const value = engine.categoryValues(f)[1];
		expect(await settle(other, () => toggle.set([[value]]))).toBe(4);
		expect(sent.filter((s) => s.includes('IN (')).some((s) => s.includes('__active0'))).toBe(true);
		expect(mark.error).toBe(null);
		stop();
	});

	it('of two fields, one a date, filters by both', async () => {
		const { table, f, mark } = await setup(TYPES.DATE);
		await engine.ensureColumns(table, { categorical: [f, 'g'] });
		const toggle = group.registerToggle([f, 'g']);
		const day = engine.categoryValues(f)[1];
		expect(await settle(mark, () => toggle.set([[day, 1]]))).toBe(2);
	});
});
