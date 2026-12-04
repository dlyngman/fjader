import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { column, count, isBetween } from '@uwdata/mosaic-sql';
import { QueryEngine, type DuckDBConnection } from './QueryEngine';
import { FilterGroup } from './FilterGroup.svelte';
import type { MarkHandle } from './MarkHandle.svelte';
import { TransformCompiler } from '$lib/transforms/TransformCompiler';
import { buildQueryParts } from '$lib/components/marks/lifecycle/query-builder';

/**
 * A mark keeps the result of its LATEST query. A query answered from the
 * cache lands at once, past one still running; that one landed after it with
 * older rows, and stayed. Clearing a brush while the mark's last brushed
 * query ran left the brushed rows drawn under a domain sprung back.
 */

const CHART_A = { name: 'A' };
const CHART_B = { name: 'B' };

let engine: QueryEngine;
let group: FilterGroup;

/** A registered mark, its first query sent (pushing its params, as a mark does). */
function mark(): MarkHandle {
	const handle = engine.registerMark(
		'm',
		{
			table: 't',
			baseTable: 't',
			parts: buildQueryParts({ x: column('a'), n: count() }, null, false),
			schema: new Map(),
			transformCompiler: new TransformCompiler([]),
			route: { reads: [], chart: CHART_B }
		},
		group
	);
	handle.updateParams({ sort: undefined, limit: undefined });
	return handle;
}

const settle = () => new Promise((r) => setTimeout(r, 0));

describe('results landing out of order', () => {
	/** Each mark query in flight: its resolve and reject, in send order. */
	let pending: { resolve: (t: unknown) => void; reject: (e: Error) => void }[];

	beforeEach(() => {
		engine = new QueryEngine({ query: async () => [] as never, close: async () => {} });
		group = new FilterGroup();
		group.setEngine(engine);
		pending = [];
		vi.spyOn(engine, 'query').mockImplementation((_sql, opts) => {
			if (!opts?.callerId) return Promise.resolve([] as never);
			return new Promise((resolve, reject) =>
				pending.push({ resolve: resolve as (t: unknown) => void, reject })
			);
		});
	});

	afterEach(() => engine.destroy());

	it('an earlier query landing after a later one changes nothing', async () => {
		const h = mark();
		h.setBinWindow([0, 10], true);
		h.setBinWindow(null, true);
		expect(pending).toHaveLength(3);
		const latest = { numRows: 3 };

		pending[2].resolve(latest);
		await settle();
		expect(h.arrowTable).toBe(latest);
		const version = h.dataVersion;

		pending[1].resolve({ numRows: 2 });
		pending[0].resolve({ numRows: 1 });
		await settle();
		expect(h.arrowTable).toBe(latest);
		expect(h.resultWindow).toBeNull();
		expect(h.dataVersion).toBe(version);
	});

	it('an earlier query landing first is shown, then the later one', async () => {
		const h = mark();
		h.setBinWindow([0, 10], true);
		const first = { numRows: 1 };
		const second = { numRows: 2 };

		expect(pending).toHaveLength(2);
		pending[0].resolve(first);
		await settle();
		expect(h.arrowTable).toBe(first);
		pending[1].resolve(second);
		await settle();
		expect(h.arrowTable).toBe(second);
		expect(h.resultWindow).toEqual([0, 10]);
	});

	it('an earlier query failing after a later one landed sets no error', async () => {
		const h = mark();
		h.setBinWindow([0, 10], true);
		pending[1].resolve({ numRows: 2 });
		await settle();
		pending[0].reject(new Error('older'));
		await settle();
		expect(h.error).toBeNull();
	});

	it('a later query failing after an earlier one landed is shown', async () => {
		const h = mark();
		h.setBinWindow([0, 10], true);
		pending[0].resolve({ numRows: 1 });
		await settle();
		pending[1].reject(new Error('newer'));
		await settle();
		expect(h.error?.message).toBe('newer');
	});
});

describe('a cleared brush, its last query still running', () => {
	/** The queries the connection holds back, by a fragment of their SQL. */
	let held: Map<string, () => void>;
	let rows: (sql: string) => unknown;

	beforeEach(() => {
		held = new Map();
		const conn: DuckDBConnection = {
			async query(sql: string) {
				const fragment = [...held.keys()].find((f) => sql.includes(f));
				if (fragment) {
					await new Promise<void>((release) => held.set(fragment, release));
				}
				return rows(sql) as never;
			},
			async close() {}
		};
		engine = new QueryEngine(conn);
		group = new FilterGroup();
		group.setEngine(engine);
		rows = (sql) => ({ filtered: sql.includes('BETWEEN'), sql });
	});

	afterEach(() => engine.destroy());

	it('keeps the unfiltered rows the cache answers with at once', async () => {
		const h = mark();
		await vi.waitFor(() => expect(h.dataVersion).toBe(1));
		const unfiltered = h.arrowTable;
		expect(unfiltered).toMatchObject({ filtered: false });

		// The brush's query: held while it runs.
		held.set('BETWEEN', () => {});
		const brush = group.register('brush', { chart: CHART_A });
		brush.update(isBetween(column('a'), [0, 5]), [0, 5]);
		await vi.waitFor(() => expect(h.queriesInFlight).toBe(1));

		// Cleared while it runs: the unfiltered query again, answered from the
		// cache at once. The brushed one still counts as in flight.
		brush.clear();
		await settle();
		expect(h.queriesInFlight).toBe(1);
		expect(h.arrowTable).toBe(unfiltered);

		// The brushed query lands last.
		held.get('BETWEEN')!();
		await settle();
		await settle();
		expect(h.arrowTable).toBe(unfiltered);
		expect(h.resultFilter).toEqual([]);
	});
});
