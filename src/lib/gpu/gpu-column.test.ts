import { describe, expect, it } from 'vitest';
import { rebased, type GpuColumn } from './gpu-column';

const column = (key: Record<string, unknown> | undefined, length = 10): GpuColumn =>
	({
		buffer: null,
		length,
		version: 1,
		resident: true,
		hold: () => true,
		release: () => {},
		...(key && { key })
	}) as GpuColumn;

const time = { table: 't', tableVersion: 1, order: 'rowid', base: 'ts' };

describe('rebased', () => {
	it('is a time column of the same rows read at another origin', () => {
		expect(rebased(column(time), column({ ...time }))).toBe(true);
	});

	it('is not without a base, or with another', () => {
		const plain = { table: 't', tableVersion: 1, order: 'rowid' };
		expect(rebased(column(plain), column(plain))).toBe(false);
		expect(rebased(column(time), column({ ...time, base: 'other' }))).toBe(false);
	});

	it('is not across tables, table versions, orders or lengths', () => {
		expect(rebased(column(time), column({ ...time, table: 'u' }))).toBe(false);
		expect(rebased(column(time), column({ ...time, tableVersion: 2 }))).toBe(false);
		expect(rebased(column(time), column({ ...time, order: 'by:country' }))).toBe(false);
		expect(rebased(column(time, 10), column(time, 11))).toBe(false);
	});

	it('is not from nothing, or from a column that says nothing of its rows', () => {
		expect(rebased(null, column(time))).toBe(false);
		expect(rebased(column(undefined), column(time))).toBe(false);
	});
});
