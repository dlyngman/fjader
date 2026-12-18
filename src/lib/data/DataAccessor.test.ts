/**
 * A result's column as it arrived: the buffer itself where the reader can
 * give it (a REAL column of one batch with no NULL is the Float32Array the
 * GPU takes), decoded where it must be (text, an ENUM, a DATE), and the same
 * values whether the result came in one batch or several.
 */

import { describe, it, expect, vi } from 'vitest';
import {
	bool,
	columnFromArray,
	dateDay,
	dictionary,
	float32,
	float64,
	int32,
	int64,
	tableFromColumns,
	tableFromIPC,
	tableToIPC,
	utf8
} from '@uwdata/flechette';
import { ArrowDataAccessor } from './DataAccessor';

/** A one-column table as a result arrives: through IPC, in `batches` record batches. */
function tableOf(values: unknown[], type: unknown, batches: number) {
	const maxBatchRows = batches === 1 ? Infinity : Math.ceil(values.length / batches);
	const column = columnFromArray(values, type as never, { maxBatchRows });
	const table = tableFromIPC(tableToIPC(tableFromColumns({ c: column }), {})!);
	expect(table.getChild('c')!.data.length).toBe(batches);
	return table;
}
const read = (values: unknown[], type: unknown, batches: number) =>
	new ArrowDataAccessor(tableOf(values, type, batches)).getColumn('c');
const list = (column: ArrayLike<unknown> | null) => Array.from(column ?? []);

const DAY = 86_400_000;
const DATES = [0, 1, 2, 3].map((d) => new Date(Date.UTC(2024, 0, 2) + d * DAY));

describe('ArrowDataAccessor.getColumn', () => {
	it('a REAL column of one batch is the buffer that arrived: no copy', () => {
		const table = tableOf([1.5, 2.5, 3.5, 4.5], float32(), 1);
		const column = new ArrowDataAccessor(table).getColumn('c');
		expect(column).toBeInstanceOf(Float32Array);
		expect(column).toBe(table.getChild('c')!.data[0].values);
	});

	it('a REAL column of several batches is still a Float32Array, of the same values', () => {
		const column = read([1.5, 2.5, 3.5, 4.5], float32(), 2);
		expect(column).toBeInstanceOf(Float32Array);
		expect(list(column)).toEqual([1.5, 2.5, 3.5, 4.5]);
	});

	it.each([
		['an ENUM', ['b', 'a', 'b', 'c'], dictionary(utf8()), ['b', 'a', 'b', 'c']],
		['text', ['b', 'a', 'b', 'c'], utf8(), ['b', 'a', 'b', 'c']],
		['a BOOLEAN', [true, false, true, true], bool(), [true, false, true, true]],
		['a DATE', DATES, dateDay(), DATES.map((d) => d.getTime())],
		['a BIGINT', [5n, 6n, 7n, 8n], int64(), [5, 6, 7, 8]],
		['an INTEGER', [5, 6, 7, 8], int32(), [5, 6, 7, 8]],
		['a DOUBLE', [1.5, 2.5, 3.5, 0.1], float64(), [1.5, 2.5, 3.5, 0.1]],
		['a REAL with a NULL', [1.5, null, 3.5, 4.5], float32(), [1.5, null, 3.5, 4.5]],
		['a DOUBLE with a NULL', [1.5, null, 3.5, 4.5], float64(), [1.5, null, 3.5, 4.5]]
	])('%s reads the same in one batch and in several', (_name, values, type, expected) => {
		expect(list(read(values, type, 1))).toEqual(expected);
		expect(list(read(values, type, 2))).toEqual(expected);
	});

	it('a DOUBLE keeps its precision: it is not rounded to f32 for what reads it on the CPU', () => {
		expect(read([0.1, 0.2], float64(), 1)).toBeInstanceOf(Float64Array);
	});

	it('reads a column once an accessor: the same array to every reader of it', () => {
		const table = tableOf([1.5, 2.5, 3.5, 4.5], float32(), 2);
		const toArray = vi.spyOn(table.getChild('c')!, 'toArray');
		const data = new ArrowDataAccessor(table);
		const first = data.getColumn('c');
		expect(data.getColumn('c')).toBe(first);
		expect(toArray).toHaveBeenCalledTimes(1);
		// The cache is the accessor's, not the table's: a table the query cache
		// keeps does not keep the joined arrays of an accessor that is gone.
		expect(new ArrowDataAccessor(table).getColumn('c')).not.toBe(first);
	});

	it('says whether it has a column without reading it', () => {
		const table = tableOf([1.5, 2.5, 3.5, 4.5], float32(), 2);
		const toArray = vi.spyOn(table.getChild('c')!, 'toArray');
		const data = new ArrowDataAccessor(table);
		expect(data.hasColumn('c')).toBe(true);
		expect(data.hasColumn('other')).toBe(false);
		expect(toArray).not.toHaveBeenCalled();
	});

	it('is null for a column the result does not have', () => {
		expect(new ArrowDataAccessor(tableOf([1], float32(), 1)).getColumn('other')).toBeNull();
	});
});
