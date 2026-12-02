import { describe, it, expect } from 'vitest';
import { column, sql } from '@uwdata/mosaic-sql';
import { tableLookupSql } from './tooltip-source';

const NO_BOX = { x: null, y: null };

describe('a lookup over the table itself', () => {
	it('selects the channels as drawn, the rowid, from the base table', () => {
		expect(
			tableLookupSql({
				table: 'flights',
				select: { x: 'distance', y: 'delay', fill: 'carrier', origin: 'origin' },
				where: [],
				box: NO_BOX
			})
		).toBe(
			'SELECT CAST("distance" AS DOUBLE) AS "x", CAST("delay" AS DOUBLE) AS "y", ' +
				'"carrier" AS "fill", "origin" AS "origin", rowid AS "__dplot_rowid" FROM "flights"'
		);
	});

	it("puts the box on the columns themselves, uncast, beside the rows' predicates", () => {
		const q = tableLookupSql({
			table: 'flights',
			select: { x: 'distance', y: 'delay' },
			where: ['"delay" IS NOT NULL', '"carrier" IN (\'AA\')'],
			box: { x: [100, 200], y: [-5, 30] }
		});
		expect(q).toContain(
			'WHERE ("delay" IS NOT NULL) AND ("carrier" IN (\'AA\')) AND ' +
				'"distance" BETWEEN 100 AND 200 AND "delay" BETWEEN -5 AND 30'
		);
	});

	it('reads an expression channel as its expression, and leaves out a constant', () => {
		const q = tableLookupSql({
			table: 't',
			select: { x: sql`"a" * 2`, y: 'b', r: 3 },
			where: [],
			box: { x: [0, 10], y: null }
		});
		expect(q).toContain('CAST("a" * 2 AS DOUBLE) AS "x"');
		expect(q).toContain('"a" * 2 BETWEEN 0 AND 10');
		expect(q).not.toContain('AS "r"');
	});

	it('takes no box edge at infinity', () => {
		const q = tableLookupSql({
			table: 't',
			select: { x: 'a', y: 'b' },
			where: [],
			box: { x: [-Infinity, 10], y: [0, NaN] }
		});
		expect(q).not.toContain('BETWEEN');
	});
});

describe('the box on an integer column', () => {
	it('is rounded outwards to whole numbers, so the scan can filter it', () => {
		const q = tableLookupSql({
			table: 't',
			select: { x: 'distance', y: 'delay' },
			where: [],
			box: { x: [-296.18, 1296.18], y: [17.05, 262.95] },
			isInteger: (column) => column === 'distance'
		});
		expect(q).toContain('"distance" BETWEEN -297 AND 1297');
		// Not an integer column: its own bounds.
		expect(q).toContain('"delay" BETWEEN 17.05 AND 262.95');
	});

	it('is rounded for a column given as a node too', () => {
		const q = tableLookupSql({
			table: 't',
			select: { x: column('distance'), y: 'delay' },
			where: [],
			box: { x: [0.5, 1.5], y: null },
			isInteger: (c) => c === 'distance'
		});
		expect(q).toContain('"distance" BETWEEN 0 AND 2');
	});

	it('is not rounded for an expression, whatever its columns hold', () => {
		const q = tableLookupSql({
			table: 't',
			select: { x: sql`"distance" / 2`, y: 'delay' },
			where: [],
			box: { x: [0.5, 1.5], y: null },
			isInteger: () => true
		});
		expect(q).toContain('"distance" / 2 BETWEEN 0.5 AND 1.5');
	});
});
