import { describe, it, expect, vi } from 'vitest';
import { tableSchemaService } from './TableSchemaService.svelte';
import type { QueryEngine } from '$lib/query-engine/QueryEngine';

/** An engine whose table is made later: DESCRIBE fails until `make()`. */
function lateEngine() {
	let made = false;
	const sourceMade = new Set<(name: string) => void>();
	const describe = vi.fn(async (table: string) => {
		if (!made) throw new Error(`Catalog Error: Table with name ${table} does not exist!`);
		return [{ name: 'day', type: 'DATE' }];
	});
	const engine = {
		describe,
		onSourceMade: (listener: (name: string) => void) => {
			sourceMade.add(listener);
			return () => sourceMade.delete(listener);
		},
		onIdentityReset: () => () => {}
	} as unknown as QueryEngine;
	const make = () => {
		made = true;
		for (const listener of sourceMade) listener('late');
	};
	return { engine, describe, make };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('a schema asked for before its table is made', () => {
	it('reads as no columns for now, and is asked again once the table is made', async () => {
		const { engine, describe, make } = lateEngine();
		tableSchemaService.setQueryEngine(engine);
		vi.spyOn(console, 'warn').mockImplementation(() => {});

		expect(tableSchemaService.getSchema('late')).toBeNull();
		await settle();
		// Failed: no columns for now, so a mark is not held back waiting.
		expect(tableSchemaService.getSchema('late')?.size).toBe(0);
		expect(tableSchemaService.getColumnType('late', 'day')).toBeNull();
		// And not asked again on every read until something changes.
		tableSchemaService.getSchema('late');
		await settle();
		expect(describe).toHaveBeenCalledTimes(1);

		// Made: asked again, and its columns are known.
		make();
		expect(tableSchemaService.getSchema('late')).toBeNull();
		await settle();
		expect(tableSchemaService.getColumnType('late', 'day')).toBe('date');
		expect(describe).toHaveBeenCalledTimes(2);
	});

	it('is asked once however many ask at the same time', async () => {
		const { engine, describe, make } = lateEngine();
		tableSchemaService.setQueryEngine(engine);
		make();
		await Promise.all([tableSchemaService.ensure('late'), tableSchemaService.ensure('late')]);
		tableSchemaService.getSchema('late');
		expect(describe).toHaveBeenCalledTimes(1);
	});

	it('drops a failure answered after the table was made, and asks again', async () => {
		let failFirst: (e: Error) => void = () => {};
		let calls = 0;
		const sourceMade = new Set<(name: string) => void>();
		const describe = vi.fn((table: string) => {
			calls++;
			// The first was sent before the table existed; its answer comes late.
			if (calls === 1) return new Promise((_, reject) => (failFirst = reject));
			return Promise.resolve([{ name: 'day', type: 'DATE' }]);
		});
		tableSchemaService.setQueryEngine({
			describe,
			onSourceMade: (listener: (name: string) => void) => {
				sourceMade.add(listener);
				return () => sourceMade.delete(listener);
			},
			onIdentityReset: () => () => {}
		} as unknown as QueryEngine);
		vi.spyOn(console, 'warn').mockImplementation(() => {});

		tableSchemaService.getSchema('late');
		for (const listener of sourceMade) listener('late');
		// Read again, as a consumer does on the version moving.
		tableSchemaService.getSchema('late');
		failFirst(new Error('Catalog Error: Table with name late does not exist!'));
		await settle();
		expect(tableSchemaService.getColumnType('late', 'day')).toBe('date');
		expect(describe).toHaveBeenCalledTimes(2);
	});
});
