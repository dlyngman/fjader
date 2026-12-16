import { describe, expect, it } from 'vitest';
import { EntityRows, MAX_ENTITIES, type EntityRowsHost } from './entity-rows.svelte';
import { FilterGroup } from '$lib/query-engine/FilterGroup.svelte';
import { NO_ROUTE } from '$lib/query-engine/CrossfilterSelection.svelte';
import type { TableEntities } from '$lib/query-engine/table-columns';

/**
 * When a mark is drawn by entity, and what it says when not. Outside a
 * browser a derived is worked out once, so each case is an instance of its
 * own, and the effects (what is asked) do not run.
 */

async function setup(
	entities: TableEntities | Error = { count: 3, unique: false },
	over: Partial<EntityRowsHost> = {},
	counted = true
) {
	const group = new FilterGroup(0);
	const slots = {} as never;
	const mask = {} as never;
	const host: EntityRowsHost = {
		markId: 'dot-1',
		table: 'gapminder',
		by: 'country',
		keys: null,
		joins: () => true,
		blocked: () => null,
		result: () => 3,
		faceted: () => false,
		path: () => ({ ok: true }),
		resident: () => ({ rows: 6, slots }),
		masked: () => group.activeCount > 0,
		mask: () => mask,
		filterGroup: group,
		route: () => NO_ROUTE,
		isColumn: (c) => ['country', 'year', 'gdp'].includes(c),
		isIntegerColumn: (c) => c === 'year',
		queryEngine: {
			tableEntities: async () => {
				if (entities instanceof Error) throw entities;
				return entities;
			},
			entitiesUniqueAt: async () => true,
			entitySlots: async () => 'slots',
			entityAttributes: async (_table, _expr, others) => others.map((sql) => sql !== '"income"'),
			tableVersion: () => 1
		},
		report() {},
		...over
	};
	const rows = new EntityRows(host);
	if (counted) await rows.count();
	return { rows, group, slots, mask };
}

describe('EntityRows', () => {
	it('with a row an entity: drawn so, whatever filters it', async () => {
		const { rows, slots, mask } = await setup({ count: 3, unique: true });
		expect(rows.state).toBe('entities');
		expect(rows.draw).toEqual({
			key: { table: 'gapminder', tableVersion: 1, order: 'by:country' },
			rows: 6,
			count: 3,
			slots,
			test: { kind: 'all' }
		});
		const { rows: filtered } = await setup(
			{ count: 3, unique: true },
			{ masked: () => true, mask: () => mask }
		);
		expect(filtered.draw!.test).toEqual({ kind: 'bits', bits: mask });
		expect(filtered.problem).toBeNull();
	});

	it('with several, and no filter or a wide one: its rows, and says so', async () => {
		const wide = new FilterGroup(0);
		wide.upsertManual('m', 'x', null, { kind: 'range', column: 'year', values: [2000, 2001] });
		const two = new FilterGroup(0);
		two.registerToggle('year').set([[2000], [2001]]);
		for (const filterGroup of [new FilterGroup(0), wide, two]) {
			const { rows } = await setup(undefined, { filterGroup });
			expect(rows.state).toBe('rows');
			expect(rows.draw).toBeNull();
			expect(rows.problem).toMatch(/more than one row .* Filter it to a single period/);
		}
	});

	it('under a single period, waits to hear whether it has one row each, saying nothing yet', async () => {
		const group = new FilterGroup(0);
		group.registerToggle('year').set([[2004]]);
		const { rows } = await setup({ count: 3, unique: false }, { filterGroup: group });
		expect(rows.state).toBe('pending');
		expect(rows.problem).toBeUndefined();
	});

	it('before anything is known: pending, and nothing said', async () => {
		const uncounted = await setup(undefined, {}, false);
		expect(uncounted.rows.problem).toBeUndefined();
		const { rows } = await setup(undefined, { path: () => null });
		expect(rows.state).toBe('pending');
		expect(rows.problem).toBeUndefined();
	});

	it('names what it cannot do on the chart: too many, no such column, a count that failed', async () => {
		const many = await setup({ count: MAX_ENTITIES + 1, unique: true });
		expect(many.rows.state).toBe('rows');
		expect(many.rows.slotSource).toBeNull();
		expect(many.rows.problem).toContain('2,000,001 values');
		const missing = await setup(undefined, { by: 'nation' });
		expect(missing.rows.problem).toContain('has no column "nation"');
		const failed = await setup(new Error('boom'));
		expect(failed.rows.problem).toContain('boom');
		expect(failed.rows.state).toBe('rows');
	});

	it('on a mark drawn another way: its rows, and nothing on the chart', async () => {
		for (const over of [
			{ path: () => ({ ok: false as const, why: 'it is a view' }) },
			{ faceted: () => true }
		]) {
			const { rows } = await setup(undefined, over);
			expect(rows.state).toBe('rows');
			expect(rows.problem).toBeNull();
		}
	});

	it('waits for its columns, and for the mask of the filter as it is', async () => {
		const facts = { count: 3, unique: true };
		const noSlots = await setup(facts, { resident: () => ({ rows: 6, slots: undefined }) });
		expect(noSlots.rows.state).toBe('pending');
		const noMask = await setup(facts, { masked: () => true, mask: () => null });
		expect(noMask.rows.state).toBe('pending');
	});

	describe('grouped by the entity', () => {
		const key = (channel: string, sql: string | null) => ({ channel, sql });

		it('has one row each whatever filters it, where its other keys are of the entity', async () => {
			const { rows } = await setup(undefined, { keys: [key('fill', '"continent"')] });
			expect(rows.grouped).toBe(true);
			expect(rows.slots).toBe('slots');
			expect(rows.problem).toBeNull();
			// Its rows are the query's: no column of the table's is held.
			expect(rows.slotSource).toBeNull();
			expect(rows.state).toBe('entities');
			expect(rows.draw).toEqual({
				key: { table: 'gapminder', tableVersion: 1, order: 'by:country' },
				rows: 3,
				count: 3,
				slots: null,
				test: { kind: 'all' }
			});
		});

		it('names the channels an entity has several values of, and what to do', async () => {
			const { rows } = await setup(undefined, {
				keys: [key('fill', '"continent"'), key('r', '"income"'), key('x', null)]
			});
			expect(rows.state).toBe('rows');
			expect(rows.problem).toMatch(
				/more than one r and x in "gapminder".*Aggregate r and x .* one value a country/
			);
		});

		it('makes no slot table where its rows are not drawn one an entity', async () => {
			const fill = [key('fill', '"continent"')];
			for (const [facts, over] of [
				[undefined, { keys: [key('r', '"income"')] }],
				[{ count: MAX_ENTITIES + 1, unique: false }, { keys: fill }],
				[undefined, { keys: fill, faceted: () => true }],
				[undefined, { keys: fill, joins: () => false }]
			] as const) {
				const { rows } = await setup(facts, over);
				// Grouped by it all the same: the same rows, with no table to join.
				expect(rows.grouped).toBe(true);
				expect(rows.slots).toBeNull();
				expect(rows.state).toBe('rows');
			}
		});

		it('waits for its first result, and is not drawn so on a band axis', async () => {
			const none = await setup(undefined, { keys: [], result: () => null });
			expect(none.rows.state).toBe('pending');
			const band = await setup(undefined, { keys: [], blocked: () => 'it is on a band axis' });
			expect(band.rows.state).toBe('rows');
			expect(band.rows.problem).toBeNull();
		});

		it('beside a window or a having(), says what is in the way', async () => {
			const { rows } = await setup(undefined, { keys: [], joins: () => false });
			expect(rows.problem).toMatch(/window function or a having\(\)/);
		});

		it('on a view too: it needs no resident rows', async () => {
			const { rows } = await setup(undefined, {
				keys: [],
				path: () => ({ ok: false, why: 'it is a view' })
			});
			expect(rows.slots).toBe('slots');
			expect(rows.problem).toBeNull();
		});
	});

	describe('drawn from its query, not aggregating (queried)', () => {
		const queried = {
			keys: null,
			queried: true,
			path: () => ({ ok: false as const, why: 'text' })
		};

		it('carries its slot, and is drawn by entity under a single period once its result is there', async () => {
			const { rows } = await setup({ count: 3, unique: false }, queried);
			expect(rows.grouped).toBe(true);
			expect(rows.slotSource).toBeNull();
			expect(rows.slots).toBe('slots');
			// No filter: several rows an entity.
			expect(rows.state).toBe('rows');
			expect(rows.problem).toMatch(/more than one row .* Filter it to a single period/);
		});

		it('with a row an entity: drawn from its result, which holds its slots', async () => {
			const { rows } = await setup({ count: 3, unique: true }, queried);
			expect(rows.state).toBe('entities');
			expect(rows.draw).toEqual({
				key: { table: 'gapminder', tableVersion: 1, order: 'by:country' },
				rows: 3,
				count: 3,
				slots: null,
				test: { kind: 'all' }
			});
			const { rows: waiting } = await setup(
				{ count: 3, unique: true },
				{ ...queried, result: () => null }
			);
			expect(waiting.state).toBe('pending');
		});
	});

	it('drawing at most some (labels): draws them, and says how many are labelled', async () => {
		const { rows } = await setup({ count: 5000, unique: true }, { atMost: 4096 });
		expect(rows.state).toBe('entities');
		expect(rows.draw?.count).toBe(5000);
		expect(rows.problem).toBe('by="country" has 5,000 values: only the first 4,096 are labelled.');
		const { rows: few } = await setup({ count: 4096, unique: true }, { atMost: 4096 });
		expect(few.problem).toBeNull();
	});

	it('without by is nothing', async () => {
		const { rows } = await setup(undefined, { by: null });
		expect([rows.state, rows.slotSource, rows.problem]).toEqual(['rows', null, null]);
	});
});
