/**
 * Integration test: a brush on a log or symlog axis reads the same rows from
 * a preagg table as from the base table. The brush's bins are a pixel wide on
 * the axis, so they are uniform in the scale's space, not in data units:
 * binned in those, one bin holds whole decades.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import duckdb from 'duckdb';
import { column, count, isBetween } from '@uwdata/mosaic-sql';
import { QueryEngine, type DuckDBConnection } from './QueryEngine';
import { FilterGroup, type SourceHandle } from './FilterGroup.svelte';
import type { MarkHandle } from './MarkHandle.svelte';
import { TransformCompiler } from '$lib/transforms/TransformCompiler';
import { buildQueryParts } from './query-builder';
import {
	fromSpace,
	toSpace,
	LINEAR_SPACE,
	LOG_SPACE,
	type ScaleSpace
} from '$lib/scales/scale-space';
import { expectReadParity } from './preagg/read-parity.test.helper';

// Every preagg read is assembled both ways and compared (read-parity.test.helper).
vi.mock('./preagg/plan', async (original) =>
	(await import('./preagg/read-parity.test.helper')).checked(await original())
);
afterEach(() => expectReadParity());

const PX = 600;
const BRUSH = 'interval-x-A';

// Six decades with 1,000 rows each, their negatives, zeros, NULLs and the
// values a DOUBLE column can hold beside numbers.
const SEED_SQL = `
CREATE TABLE t AS
SELECT v, (row_number() OVER ()) % 3 AS g FROM (
	SELECT exp(ln(10) * (i + 0.37) / 1000) AS v FROM range(6000) r(i)
	UNION ALL SELECT -exp(ln(10) * (i + 0.37) / 1000) FROM range(6000) r(i)
	UNION ALL SELECT 0.0 FROM range(50)
	UNION ALL SELECT NULL FROM range(40)
	UNION ALL SELECT unnest(['inf'::DOUBLE, '-inf'::DOUBLE, 'nan'::DOUBLE])
)`;

let all: (sql: string) => Promise<Record<string, unknown>[]>;
let queries: string[];
let engine: QueryEngine;
let group: FilterGroup;
let handle: MarkHandle;
let source: SourceHandle;
let warn: ReturnType<typeof vi.spyOn>;
/** The brushed axis now, as an interval reads it from its scale. */
let axis: { domain: [number, number]; space: ScaleSpace };

beforeEach(async () => {
	warn = vi.spyOn(console, 'warn');
	const db = new duckdb.Database(':memory:');
	all = (sql) =>
		new Promise((res, rej) =>
			db.all(sql, (e: Error | null, rows: Record<string, unknown>[]) => (e ? rej(e) : res(rows)))
		);
	queries = [];
	await all(SEED_SQL);
	const conn: DuckDBConnection = {
		async query(sql: string) {
			queries.push(sql);
			return (await all(sql)) as never;
		},
		async exec(sql: string) {
			queries.push(sql);
			await all(sql);
		},
		close: () =>
			new Promise<void>((res, rej) => db.close((e: Error | null) => (e ? rej(e) : res())))
	};
	engine = new QueryEngine(conn);
	group = new FilterGroup();
	group.setEngine(engine);
	handle = engine.registerMark(
		'bars',
		{
			table: 't',
			baseTable: 't',
			parts: buildQueryParts({ g: column('g'), n: count() }, null, false),
			schema: new Map(),
			transformCompiler: new TransformCompiler([]),
			route: { reads: [], chart: { name: 'B' } }
		},
		group
	);
	await settle(() => handle.updateParams({ sort: undefined, limit: undefined }));
	source = group.register(BRUSH, {
		activeDims: () => [
			{
				kind: 'bin',
				columnRef: column('v'),
				domain: axis.domain,
				pixelExtent: PX,
				space: axis.space
			}
		],
		view: (out) => {
			out[0] = axis.domain[0];
			out[1] = axis.domain[1];
			out[2] = PX;
		},
		spaceOf: () => axis.space
	});
});

afterEach(async () => {
	const failed = warn.mock.calls.filter((args) => String(args[0]).includes('preagg failed'));
	warn.mockRestore();
	await engine.destroy();
	expect(failed.map((args) => args.map(String).join(' '))).toEqual([]);
});

async function settle(action: () => void): Promise<void> {
	const version = handle.dataVersion;
	action();
	await vi.waitFor(() => expect(handle.dataVersion).toBeGreaterThan(version));
}

async function hover(): Promise<void> {
	const activate = vi.spyOn(engine, 'activate');
	source.activate();
	await activate.mock.results.at(-1)!.value;
	activate.mockRestore();
}

const byGroup = (rows: Record<string, unknown>[]) =>
	rows.map((r) => [Number(r.g), Number(r.n)]).sort((a, b) => a[0] - b[0]);

/**
 * Drag to [lo, hi], a range not dragged to before (its query would be cached,
 * and none sent): whether a preagg table answered, having checked that it did as the base table does.
 */
async function drag(lo: number, hi: number): Promise<'preagg' | 'base'> {
	await settle(() => source.update(isBetween(column('v'), [lo, hi]), [lo, hi]));
	const got = byGroup(handle.arrowTable as never);
	const base = await all(
		`SELECT g, count(*) AS n FROM t WHERE v BETWEEN '${lo}'::DOUBLE AND '${hi}'::DOUBLE GROUP BY g`
	);
	expect(got).toEqual(byGroup(base));
	const last = queries.filter((q) => !q.startsWith('CREATE')).at(-1)!;
	return last.includes('__dplot_preagg_') ? 'preagg' : 'base';
}

/**
 * The value on the axis at pixel `px`, moved off the bin edge it is on: the
 * brush's lower end just above it, its upper end just below, so the bins cover
 * the same rows as BETWEEN does.
 */
function at(px: number, end: 'lo' | 'hi'): number {
	const [a, b] = axis.domain.map((v) => toSpace(axis.space, v));
	return fromSpace(axis.space, a + ((px + (end === 'lo' ? 1e-6 : -1e-6)) * (b - a)) / PX);
}

const SYMLOG: ScaleSpace = { kind: 'symlog', constant: 1 };
// None with 0 on a bin's edge, where a brush ending beside the edge would not
// cover the bin's rows.
const AXES: [string, [number, number], ScaleSpace][] = [
	['linear', [-3.3, 1000], LINEAR_SPACE],
	['log', [1, 1e6], LOG_SPACE],
	['log, below 1', [1e-3, 1e3], LOG_SPACE],
	['symlog', [-0.7, 1e6], SYMLOG],
	['symlog, both signs', [-1e6, 3e6], SYMLOG],
	['symlog, constant 100', [-1e6, 3e6], { kind: 'symlog', constant: 100 }]
];

describe('a brush read from a preagg table', () => {
	for (const [name, domain, space] of AXES) {
		it(`counts what the base table does (${name})`, async () => {
			axis = { domain, space };
			await hover();
			// Along the axis, a pixel wide, and into the margins beside the view.
			for (const [lo, hi] of [
				[100, 200],
				[300, 400],
				[0, 600],
				[250, 251],
				[-300, 50],
				[550, 900]
			]) {
				expect(await drag(at(lo, 'lo'), at(hi, 'hi'))).toBe('preagg');
			}
			// Past the binned window: not the table's to answer.
			expect(await drag(at(-700, 'lo'), at(100, 'hi'))).toBe('base');
		});
	}

	it('has no answer on a log axis for a brush that reaches 0 or below', async () => {
		axis = { domain: [1, 1e6], space: LOG_SPACE };
		await hover();
		expect(await drag(0, 100)).toBe('base');
		expect(await drag(-10, 100)).toBe('base');
		expect(await drag(at(100, 'lo'), at(200, 'hi'))).toBe('preagg');
	});

	it('is of the axis’s scale type now, also with no new hover since it changed', async () => {
		axis = { domain: [1, 1e6], space: LINEAR_SPACE };
		await hover();
		axis = { domain: [1, 1e6], space: LOG_SPACE };
		expect(await drag(10.0001, 99.9999)).toBe('base');
		await hover();
		expect(await drag(at(100, 'lo'), at(200, 'hi'))).toBe('preagg');
		axis = { domain: [1, 1e6], space: SYMLOG };
		expect(await drag(20.0001, 89.9999)).toBe('base');
		await hover();
		expect(await drag(at(100, 'lo'), at(200, 'hi'))).toBe('preagg');
		axis = { domain: [1, 1e6], space: { kind: 'symlog', constant: 10 } };
		expect(await drag(30.0001, 79.9999)).toBe('base');
	});

	it('is made for the widest axis a DOUBLE can hold', async () => {
		axis = { domain: [1e-300, 1e300], space: LOG_SPACE };
		await hover();
		expect(await drag(at(299, 'lo'), at(305, 'hi'))).toBe('preagg');
		axis = { domain: [-1e300, 3e300], space: SYMLOG };
		await hover();
		expect(await drag(at(299, 'lo'), at(305, 'hi'))).toBe('preagg');
	});
});
