import { describe, it, expect, beforeAll } from 'vitest';
import { tableSchemaService } from '$lib/data/TableSchemaService.svelte';
import { sql } from '@uwdata/mosaic-sql';
import { inferMarkScaleType } from './inferMarkScaleType';
import { bin } from '$lib/sql/bin';
import { RollingAvgNode } from '$lib/sql/rolling-avg';

describe('inferMarkScaleType', () => {
	beforeAll(() => {
		tableSchemaService.setQueryEngine({
			describe: async (table: string) => {
				if (table === 'broken') throw new Error('no such table');
				return [
					{ name: 'started', type: 'TIMESTAMP' },
					{ name: 'n', type: 'DOUBLE' }
				];
			},
			onSourceMade: () => () => {},
			onIdentityReset: () => () => {}
		} as never);
	});

	it('waits (null) only while the schema loads', async () => {
		expect(inferMarkScaleType('started', 'tasks', null)).toBeNull();
		await tableSchemaService.ensure('tasks');
		expect(inferMarkScaleType('started', 'tasks', null)).toBe('time');
		expect(inferMarkScaleType('n', 'tasks', null)).toBe('linear');
	});

	it('a column the loaded schema lacks is linear, so the query says what is wrong', async () => {
		await tableSchemaService.ensure('tasks');
		expect(inferMarkScaleType('Started', 'tasks', null)).toBe('linear');
		expect(inferMarkScaleType('derived_by_transform', 'tasks', null)).toBe('linear');
	});

	it('a failed schema fetch does not hold the mark back', async () => {
		await tableSchemaService.ensure('broken');
		expect(inferMarkScaleType('started', 'broken', null)).toBe('linear');
	});

	it('a constant has no column: linear', () => {
		expect(inferMarkScaleType(1, 'tasks', null)).toBe('linear');
	});

	it("a bin() takes its column's type: a bin of timestamps is on a time axis", async () => {
		await tableSchemaService.ensure('tasks');
		expect(inferMarkScaleType(bin('started'), 'tasks', null)).toBe('time');
		expect(inferMarkScaleType(bin('n'), 'tasks', null)).toBe('linear');
		// Of an expression: no column to look up.
		expect(inferMarkScaleType(bin(sql`n * 2`), 'tasks', null)).toBe('linear');
	});

	it('a rolling average, a recipe for a window, is a number: linear', () => {
		expect(inferMarkScaleType(new RollingAvgNode('n', 'started', null, 2), 'tasks', null)).toBe(
			'linear'
		);
	});
});
