/**
 * A line grouped by a numeric stroke: the stroke is a continuous colour, so
 * its channel keeps the raw values for the ramp, and the series it groups by
 * travels as that field's dim ids on a channel of its own (SERIES_CHANNEL),
 * 0..N-1. Raw values there (years, 1-based ids) are not series ids: the GPU
 * drops rows whose series is not below the series count.
 *
 * The query assembled as the lifecycle assembles it (id column from the
 * identity view for a window line; the dim joined after grouping for an
 * aggregate one), run in native DuckDB.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import duckdb from 'duckdb';
import { avg, cast, column, isNode, isColumnRef, isColumnParam } from '@uwdata/mosaic-sql';
import { assembleMarkSQL, buildQueryParts, type IdJoin } from '$lib/query-engine/query-builder';
import { TransformCompiler } from '$lib/transforms/TransformCompiler';
import { CategoricalIdentity } from '$lib/query-engine/categorical-identity';
import { SERIES_CHANNEL, categoricalChannels, channelRoles, channelSource } from './channel-roles';

let db: duckdb.Database;
const run = (q: string) =>
	new Promise<void>((res, rej) => db.run(q, (e: Error | null) => (e ? rej(e) : res())));
const all = (q: string) =>
	new Promise<Record<string, unknown>[]>((res, rej) =>
		db.all(q, (e: Error | null, rows: Record<string, unknown>[]) => (e ? rej(e) : res(rows)))
	);

let identity: CategoricalIdentity;

beforeAll(async () => {
	db = new duckdb.Database(':memory:');
	// Three years, one missing in between, and a row with no year.
	await run(`CREATE TABLE s AS
		SELECT i % 10 AS t, [2020, 2021, 2023][1 + i // 10]::BIGINT AS year, (i % 7)::DOUBLE AS v
		FROM range(30) r(i)
		UNION ALL SELECT 0, NULL, 1.0`);
	identity = new CategoricalIdentity(
		{
			isBaseTable: (table: string) => table === 's',
			exec: async (sql: string | string[]) => {
				for (const stmt of Array.isArray(sql) ? sql : [sql]) await run(stmt);
			},
			queryRows: all
		} as never,
		'series01'
	);
	await identity.ensureColumns('s', { categorical: ['year'] });
});
afterAll(() => new Promise<void>((res) => db.close(() => res())));

// A line coloured by its stroke, as LineMark declares it: its series scale
// (MarkSeries) reads the series ids.
const roles = channelRoles({
	colorChannel: 'stroke',
	_orderConfig: { seriesChannel: 'stroke' },
	seriesScale: true
});

function sqlFor(select: Record<string, unknown>, table: string, idJoins?: IdJoin[]): string {
	const passthrough = new Map<string, string>();
	for (const [channel, value] of Object.entries(select)) {
		if (typeof value === 'string') passthrough.set(channel, value);
		else if (isNode(value) && isColumnRef(value) && !isColumnParam(value)) {
			passthrough.set(channel, (value as { column: string }).column);
		}
	}
	const parts = buildQueryParts(
		select,
		{ seriesChannel: 'stroke', dimensionChannel: 'x' },
		false,
		passthrough
	);
	const withJoins = idJoins ? { ...parts, idJoins } : parts;
	return assembleMarkSQL({
		table,
		parts: withJoins,
		schema: null,
		transformCompiler: new TransformCompiler([]),
		filter: [],
		binWindow: null,
		cast: false
	})!;
}

describe('a numeric stroke’s series', () => {
	it('is a categorical channel of its own once the colour is known to be continuous', () => {
		const facts = {
			xScaleType: 'linear',
			yScaleType: 'linear',
			ordinalColor: false,
			faceted: false
		};
		expect(categoricalChannels(roles, { ...facts, continuousColor: true })).toEqual([
			SERIES_CHANNEL
		]);
		// Before the colour scale attaches: nothing, not a series of its own.
		expect(categoricalChannels(roles, facts)).toEqual([]);
		// An ordinal colour carries the ids itself.
		expect(categoricalChannels(roles, { ...facts, ordinalColor: true })).toEqual(['stroke']);
		expect(channelSource(SERIES_CHANNEL, roles, { stroke: 'year' }, null)).toBe('year');
	});

	it('a window line: ids 0..N-1 from the view, the raw year kept for the colour, rows by series', async () => {
		const select = {
			x: 't',
			y: avg('v').partitionby('stroke').orderby('x'),
			stroke: 'year',
			[SERIES_CHANNEL]: cast(column(identity.idColumn('year')), 'REAL')
		};
		const rows = await all(sqlFor(select, identity.sourceFor('s', ['year'])));
		const pairs = new Map<number, unknown>();
		for (const r of rows)
			pairs.set(Number(r[SERIES_CHANNEL]), r.stroke == null ? null : Number(r.stroke));
		// Ordered by id: 2020 → 0, 2021 → 1, 2023 → 2, NULL last as the dim has it.
		expect([...pairs.entries()]).toEqual([
			[0, 2020],
			[1, 2021],
			[2, 2023],
			[3, null]
		]);
		const ids = rows.map((r) => Number(r[SERIES_CHANNEL]));
		expect(ids).toEqual([...ids].sort((a, b) => a - b));
		expect(identity.values('year').map((v) => (v == null ? null : Number(v)))).toEqual([
			2020,
			2021,
			2023,
			null
		]);
	});

	it('an aggregate line: the dim joined after grouping gives the same ids', async () => {
		const select = { x: 't', y: avg('v'), stroke: 'year', [SERIES_CHANNEL]: 'year' };
		const rows = await all(
			sqlFor(select, 's', [{ channel: SERIES_CHANNEL, dim: identity.dimTable('year') }])
		);
		const pairs = new Map<number, unknown>();
		for (const r of rows)
			pairs.set(Number(r[SERIES_CHANNEL]), r.stroke == null ? null : Number(r.stroke));
		expect([...pairs.entries()]).toEqual([
			[0, 2020],
			[1, 2021],
			[2, 2023],
			[3, null]
		]);
	});
});
