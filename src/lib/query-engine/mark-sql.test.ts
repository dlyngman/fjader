import { describe, it, expect, vi, beforeEach } from 'vitest';
import { column, count, sql } from '@uwdata/mosaic-sql';
import { QueryEngine, type DuckDBConnection } from './QueryEngine';
import { FilterGroup } from './FilterGroup.svelte';
import type { MarkHandle } from './MarkHandle.svelte';
import { TransformCompiler } from '$lib/transforms/TransformCompiler';
import { assembleMarkSQL, buildQueryParts } from '$lib/components/marks/lifecycle/query-builder';

/**
 * A mark's LOGICAL query, for what describes the rows it holds (its tooltip
 * table, a count of its points in view, a fit by query): the engine's own
 * assembly over the mark's table, of the result the mark holds, without the
 * REAL casts of the mark's own read.
 */
const conn: DuckDBConnection = {
	async query() {
		return [] as never;
	},
	async close() {}
};

const schema = new Map([['a', { jsType: 'number', sqlType: 'DOUBLE' }]]) as never;
const parts = (select: Record<string, unknown> = { x: column('a'), n: count() }) =>
	buildQueryParts(select, null, false);

let engine: QueryEngine;
let group: FilterGroup;
/** Each mark query in flight: its SQL and its resolve, in send order. */
let pending: { sql: string; resolve: (table: unknown) => void }[];

function mark(select?: Record<string, unknown>): MarkHandle {
	return engine.registerMark(
		'm',
		{
			table: 't',
			baseTable: 't',
			parts: parts(select),
			schema,
			transformCompiler: new TransformCompiler([]),
			route: { reads: [], chart: {} }
		},
		group
	);
}

const settle = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
	engine = new QueryEngine(conn);
	group = new FilterGroup();
	group.setEngine(engine);
	pending = [];
	vi.spyOn(engine, 'query').mockImplementation((text, opts) => {
		if (!opts?.callerId) return Promise.resolve([] as never);
		return new Promise((resolve) =>
			pending.push({ sql: String(text), resolve: resolve as (t: unknown) => void })
		);
	});
});

describe('assembleMarkSQL', () => {
	const base = {
		table: 't',
		parts: parts(),
		schema,
		transformCompiler: new TransformCompiler([]),
		filter: [],
		binWindow: null
	};

	it('casts the numeric channels to REAL for the mark’s own read', () => {
		expect(assembleMarkSQL({ ...base, cast: true })).toContain('REAL');
	});

	it('does not for a query something else reads: its values are the table’s', () => {
		const query = assembleMarkSQL({ ...base, cast: false })!;
		expect(query).not.toContain('REAL');
		expect(query).toContain('"a" AS "x"');
	});

	it('is the same query but for the casts', () => {
		const strip = (text: string) => text.replace(/\s+/g, ' ');
		const cast = strip(assembleMarkSQL({ ...base, cast: true })!);
		const plain = strip(assembleMarkSQL({ ...base, cast: false })!);
		expect(plain).toContain('FROM "t"');
		expect(cast).toContain('FROM "t"');
		expect(plain).toContain('GROUP BY');
		expect(cast.includes('GROUP BY')).toBe(true);
	});

	it('applies the limit and the selection’s filter', () => {
		const query = assembleMarkSQL({ ...base, cast: false, limit: 7, filter: [sql`a > 3`] })!;
		expect(query).toContain('LIMIT 7');
		expect(query).toContain('WHERE a > 3');
	});
});

describe('QueryEngine.markSQL', () => {
	it('is undefined for a mark that is not registered', () => {
		expect(engine.markSQL('nobody')).toBeUndefined();
	});

	it('is the mark’s query over its own table, without the casts of the query sent', async () => {
		const h = mark();
		h.updateParams({});
		await settle();
		expect(pending).toHaveLength(1);
		// What was sent is cast for the GPU; what describes it is not.
		expect(pending[0].sql).toContain('REAL');
		const query = engine.markSQL('m')!;
		expect(query).not.toContain('REAL');
		expect(query).toContain('FROM "t"');
	});

	it('is of the mark as registered before a first result', () => {
		mark();
		expect(engine.markSQL('m')).toBe(engine.markSQL('m', { current: true }));
	});

	it('is of the result held, not of a window moved while the next query flies', async () => {
		const h = mark();
		h.setBinWindow([0, 10], true);
		pending[0].resolve({ numRows: 1 });
		await settle();
		expect(h.resultWindow).toEqual([0, 10]);
		const held = engine.markSQL('m');

		h.setBinWindow([5, 15], true); // a pan: its result has not landed
		expect(h.resultWindow).toEqual([0, 10]);
		expect(engine.markSQL('m')).toBe(held);
	});

	// The limit is the mark's, not a result's: it is not stamped, and is read
	// as it is now.
	it('applies the mark’s limit', async () => {
		const h = mark();
		h.updateParams({ limit: 5 });
		await settle();
		pending[0].resolve({ numRows: 1 });
		await settle();
		expect(engine.markSQL('m')).toContain('LIMIT 5');
	});

	it('is of parts replaced since, with `current`: a re-registration’s', async () => {
		const h = mark();
		h.updateParams({});
		await settle();
		pending[0].resolve({ numRows: 1 });
		await settle();
		const held = engine.markSQL('m')!;

		mark({ x: column('b'), n: count() });
		// The result held is still the old parts'.
		expect(engine.markSQL('m')).toBe(held);
		expect(engine.markSQL('m', { current: true })).toContain('"b" AS "x"');
		expect(held).toContain('"a" AS "x"');
	});
});

describe('a mark whose query cannot be assembled', () => {
	/** A window ordered by a column the mark neither selects nor bins. */
	const unassemblable = () => ({
		x1: sql`date_trunc('hour', ${column('ts')})`,
		y: (count() as never as { orderby: (c: unknown) => unknown }).orderby(column('ts'))
	});

	it('is the mark’s error, on its handle, and nothing is sent for it', async () => {
		const h = mark(unassemblable() as never);
		expect(() => h.updateParams({})).not.toThrow();
		await settle();
		expect(pending).toHaveLength(0);
		expect(h.error?.message).toMatch(/orders or partitions by "ts"/);
	});

	it('does not keep the marks beside it from being asked', async () => {
		const broken = mark(unassemblable() as never);
		const good = engine.registerMark(
			'good',
			{
				table: 't',
				baseTable: 't',
				parts: parts(),
				schema,
				transformCompiler: new TransformCompiler([]),
				route: { reads: [], chart: {} }
			},
			group
		);
		broken.updateParams({});
		good.updateParams({});
		await settle();
		expect(pending).toHaveLength(1);
		expect(broken.error).not.toBeNull();
		expect(good.error).toBeNull();
	});
});
