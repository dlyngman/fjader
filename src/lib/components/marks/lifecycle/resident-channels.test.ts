import { describe, expect, it } from 'vitest';
import { sql } from '@uwdata/mosaic-sql';
import {
	columnsLanded,
	residentChannelSql,
	residentKey,
	positionChannel,
	residentSpecs,
	type ResidentChannel,
	type ResidentIdentity
} from './resident-channels';

const schema = new Map([
	['ts', { jsType: 'date' }],
	['price', { jsType: 'number' }],
	['weight', { jsType: 'number' }],
	['name', { jsType: 'string' }]
]);
const identity: ResidentIdentity = (key) =>
	key === 'species' ? { keySql: '"species"', dim: 'dim_species' } : null;

const xy: ResidentChannel[] = [
	{ channel: 'x', kind: 'number', source: 'price', scaleType: 'linear' },
	{ channel: 'y', kind: 'number', source: 'weight', scaleType: 'linear' }
];

describe('residentSpecs', () => {
	it('holds a numeric column as f32, by its quoted name', () => {
		expect(residentSpecs(xy, schema, identity)).toEqual({
			x: { encoding: 'f32', expr: '"price"' },
			y: { encoding: 'f32', expr: '"weight"' }
		});
	});

	it('holds an expression as its SQL', () => {
		const specs = residentSpecs(
			[{ channel: 'x', kind: 'number', source: sql`price * 2`, scaleType: 'linear' }],
			schema,
			identity
		);
		expect(specs).toEqual({ x: { encoding: 'f32', expr: 'price * 2' } });
	});

	it('holds a category as the id of its dim', () => {
		const specs = residentSpecs(
			[...xy, { channel: 'fill', kind: 'id', source: 'species' }],
			schema,
			identity
		);
		expect(specs).toMatchObject({
			fill: { encoding: 'id', field: 'species', keySql: '"species"', dim: 'dim_species' }
		});
	});

	it('keeps the channels in the order given, under their own names', () => {
		const specs = residentSpecs(
			[
				...xy,
				{ channel: 'stroke', kind: 'id', source: 'species' },
				{ channel: 'size', kind: 'number', source: 'weight' },
				{ channel: '__facet', kind: 'id', source: 'species' }
			],
			schema,
			identity
		);
		expect(Object.keys(specs)).toEqual(['x', 'y', 'stroke', 'size', '__facet']);
	});

	it('holds a position on a band axis as its category, by the field the mark was given', () => {
		const x = positionChannel('x', { scaleType: 'band', field: 'species', selected: '__id' });
		const y = positionChannel('y', { scaleType: 'linear', field: 'bill', selected: 'bill' });
		expect(x).toEqual({ channel: 'x', kind: 'id', source: 'species' });
		const specs = residentSpecs([x], schema, identity);
		expect(specs).toMatchObject({ x: { encoding: 'id', field: 'species' } });
		expect(y).toMatchObject({ kind: 'number', source: 'bill', scaleType: 'linear' });
	});

	it('holds a time column as its seconds from an origin near the view, with that origin', () => {
		const from = 2_000_000_000;
		const specs = residentSpecs(
			[{ channel: 'x', kind: 'number', source: 'ts', scaleType: 'time', from }, xy[1]],
			schema,
			identity
		);
		expect(specs).toEqual({
			x: { encoding: 'time', expr: '"ts"', from },
			y: { encoding: 'f32', expr: '"weight"' }
		});
	});

	it('reads a time column again at another origin: another key, the same source', () => {
		const at = (from: number) =>
			residentSpecs(
				[{ channel: 'x', kind: 'number', source: 'ts', scaleType: 'time', from }, xy[1]],
				schema,
				identity
			) as Record<string, { expr: string }>;
		const a = at(1_000);
		const b = at(2_048);
		expect(residentKey(100, a as never)).not.toBe(residentKey(100, b as never));
		expect(a.x.expr).toBe(b.x.expr);
	});

	it('refuses a time axis with no origin, said as such', () => {
		expect(
			residentSpecs(
				[{ channel: 'x', kind: 'number', source: 'ts', scaleType: 'utc' }, xy[1]],
				schema,
				identity
			)
		).toBe('its x axis has no origin');
	});

	it('refuses a column that is not a number, or not in the table', () => {
		const of = (source: unknown) =>
			residentSpecs(
				[{ channel: 'y', kind: 'number', source, scaleType: 'linear' }],
				schema,
				identity
			);
		expect(of('name')).toBe('its y channel is not a number');
		expect(of('missing')).toBe('its y channel is not a number');
	});

	it('refuses what is neither a column nor an expression', () => {
		for (const source of [undefined, null, 3, () => 1]) {
			expect(residentSpecs([{ channel: 'r', kind: 'number', source }], schema, identity)).toBe(
				'its r channel is not a column or an expression'
			);
		}
	});

	it('refuses a category without identity over the table', () => {
		expect(residentSpecs([{ channel: 'fill', kind: 'id', source: 'name' }], schema, identity)).toBe(
			'its fill channel has no identity'
		);
	});

	it('gives the first reason, in the order of the channels', () => {
		expect(
			residentSpecs(
				[
					{ channel: 'x', kind: 'number', source: 'name', scaleType: 'linear' },
					{ channel: 'fill', kind: 'id', source: 'name' }
				],
				schema,
				identity
			)
		).toBe('its x channel is not a number');
	});
});

describe('residentChannelSql', () => {
	it("is a number's expression and a category's key", () => {
		expect(
			residentChannelSql({
				x: { encoding: 'f32', expr: '"price"' },
				fill: { encoding: 'id', field: 'species', keySql: '"species"', dim: 'dim_species' }
			})
		).toEqual({ x: '"price"', fill: '"species"' });
	});
});

describe('residentKey', () => {
	const specs = {
		x: { encoding: 'f32', expr: '"price"' },
		fill: { encoding: 'id', field: 'species', keySql: '"species"', dim: 'dim_species' }
	} as const;

	it('is the same for the same rows and columns', () => {
		expect(residentKey(100, specs)).toBe(residentKey(100, { ...specs }));
	});

	it("moves with the rows, a column, a channel and an id column's dim", () => {
		const key = residentKey(100, specs);
		expect(residentKey(101, specs)).not.toBe(key);
		expect(residentKey(100, { ...specs, x: { encoding: 'f32', expr: '"weight"' } })).not.toBe(key);
		expect(residentKey(100, { x: specs.x })).not.toBe(key);
		expect(residentKey(100, { ...specs, fill: { ...specs.fill, dim: 'dim_species_2' } })).not.toBe(
			key
		);
	});
});

describe('columnsLanded', () => {
	const landed = { version: 1, buffer: {} };

	it('is every column with rows on the GPU', () => {
		expect(columnsLanded({ x: landed, y: landed })).toBe(true);
		expect(columnsLanded({ x: landed, y: { version: 0, buffer: null } })).toBe(false);
		// A read that failed: a version, and no buffer.
		expect(columnsLanded({ x: landed, y: { version: 1, buffer: null } })).toBe(false);
	});

	it('does not wait for a channel with no column', () => {
		expect(columnsLanded({ x: landed, fill: undefined })).toBe(true);
	});
});
