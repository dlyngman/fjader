import { describe, it, expect } from 'vitest';
import { tableFromArrays, tableFromIPC, tableToIPC, float32, float64 } from '@uwdata/flechette';
import type { Table } from '@uwdata/flechette';
import { columnBatches, maskBatches, tableColumnExpr, tableColumnSql } from './table-columns';

/**
 * A column read's result goes to the GPU as it arrived: the batches' own
 * values, each exactly its rows, nothing copied.
 */

const ipc = (values: number[], type = float32()): Table =>
	tableFromIPC(tableToIPC(tableFromArrays({ v: values }, { types: { v: type } }), {})!);

/** A result of several record batches, as a large read arrives. */
const batched = (...batches: { values: Float32Array; length: number; nullCount?: number }[]) =>
	({
		getChildAt: () => ({ data: batches.map((b) => ({ nullCount: 0, ...b })) })
	}) as unknown as Table;

describe('columnBatches', () => {
	it("is the result's own values, not a copy", () => {
		const table = ipc([1, 2, 3]);
		const [batch] = columnBatches(table);
		expect(Array.from(batch)).toEqual([1, 2, 3]);
		const own = table.getChildAt(0)!.data[0].values as Float32Array;
		expect(batch.buffer).toBe(own.buffer);
	});

	it('is one array a batch, in order, each cut to its rows', () => {
		// Arrow pads a batch's buffer: the values can be longer than its rows.
		const got = columnBatches(
			batched(
				{ values: new Float32Array([1, 2, 0, 0]), length: 2 },
				{ values: new Float32Array([3, 4, 5]), length: 3 }
			)
		);
		expect(got.map((b) => Array.from(b))).toEqual([
			[1, 2],
			[3, 4, 5]
		]);
	});

	it('leaves out an empty batch, and is empty for no rows', () => {
		expect(columnBatches(batched({ values: new Float32Array(4), length: 0 }))).toEqual([]);
		expect(columnBatches(ipc([]))).toEqual([]);
	});

	it('refuses what is not REAL, and a NULL', () => {
		expect(() => columnBatches(ipc([1, 2], float64()))).toThrow(/REAL/);
		expect(() =>
			columnBatches(batched({ values: new Float32Array(2), length: 2, nullCount: 1 }))
		).toThrow(/NULL/);
	});
});

describe('maskBatches', () => {
	const words = (...batches: { values: unknown; length: number; nullCount?: number }[]) =>
		({
			getChildAt: () => ({ data: batches.map((b) => ({ nullCount: 0, ...b })) })
		}) as unknown as Table;

	it("is the result's own words, a batch at a time, each cut to its length", () => {
		const first = new Uint32Array([1, 2, 0]);
		const got = maskBatches(
			words({ values: first, length: 2 }, { values: new Uint32Array([7]), length: 1 })
		);
		expect(got.map((b) => Array.from(b))).toEqual([[1, 2], [7]]);
		expect(got[0].buffer).toBe(first.buffer);
	});

	it('refuses words that are not 32-bit unsigned, and a NULL', () => {
		expect(() => maskBatches(words({ values: new BigUint64Array(1), length: 1 }))).toThrow(
			/UINTEGER/
		);
		expect(() =>
			maskBatches(words({ values: new Uint32Array(1), length: 1, nullCount: 1 }))
		).toThrow(/NULL/);
	});
});

describe("a column's key and statement", () => {
	it('tell an expression from an id of the same name', () => {
		const f32 = tableColumnExpr({ encoding: 'f32', expr: '"species"' });
		const id = tableColumnExpr({
			encoding: 'id',
			field: '"species"',
			keySql: '"species"',
			dim: 'd'
		});
		expect(f32).not.toBe(id);
	});

	it('tell a slot from a value of the same column', () => {
		expect(tableColumnExpr({ encoding: 'slot', expr: '"year"' })).toBe('slot:"year"');
		expect(tableColumnExpr({ encoding: 'f32', expr: '"year"' })).toBe('f32:"year"');
	});

	it('quote the table, and order by rowid', () => {
		const sql = tableColumnSql('my "t"', { encoding: 'f32', expr: 'x' });
		expect(sql).toContain('FROM "my ""t""" ORDER BY rowid');
	});
});
