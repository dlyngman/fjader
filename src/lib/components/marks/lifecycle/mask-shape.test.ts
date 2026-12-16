import { describe, expect, it } from 'vitest';
import type { Clause } from '$lib/query-engine/CrossfilterSelection.svelte';
import { maskShapeOf, noteClause, noteOwn, OWN_ID, sameNotes } from './mask-shape';

const numeric = (column: string) => column !== 'name';
const integer = (column: string) => column === 'year';
const withIds = () => true;
const withoutIds = () => false;

const range = (schema: Record<string, unknown>): Clause => ({
	predicate: 'p',
	value: null,
	schema: { kind: 'range', ...schema }
});
const brush1D = (column: string) => range({ column, values: [1, 2] });
const brush2D = (xColumn: string, yColumn: string) =>
	range({ xColumn, yColumn, xValues: [1, 2], yValues: [3, 4] });
const toggle = (key: string, values: unknown[]): Clause =>
	({ predicate: 'p', value: null, categorical: { key, values: new Set(values) } }) as Clause;

/** The notes of clauses, by source, as a walk over the selection writes them. */
function notesOf(
	clauses: [string, Clause][],
	own: string | null = null,
	hasIds: (key: string, values: ReadonlySet<unknown>) => boolean = withIds
): string[] {
	const notes: string[] = [];
	if (own !== null) noteOwn(notes, own);
	for (const [sourceId, clause] of clauses) {
		noteClause(notes, sourceId, clause, numeric, hasIds, integer);
	}
	return notes;
}

describe('a mask shape', () => {
	it('is one interval for a 1D brush on a numeric column', () => {
		const shape = maskShapeOf(notesOf([['b', brush1D('price')]]));
		expect(shape.parts).toEqual([{ sourceId: 'b', id: 'b', column: 'price', axis: 0 }]);
		expect(shape.key).toHaveLength(1);
		expect(shape.key[0].id).toBe('b');
		expect(shape.key[0].kind).toBeUndefined();
	});

	it('is two intervals for a 2D brush, one a column, under ids of their own', () => {
		const shape = maskShapeOf(notesOf([['b', brush2D('price', 'weight')]]));
		expect(shape.parts).toEqual([
			{ sourceId: 'b', id: 'b/x', column: 'price', axis: 1 },
			{ sourceId: 'b', id: 'b/y', column: 'weight', axis: 2 }
		]);
		expect(shape.key.map((k) => k.id)).toEqual(['b/x', 'b/y']);
		expect(shape.key[0].expr).not.toBe(shape.key[1].expr);
	});

	it('is a set for a toggle whose values have ids', () => {
		const shape = maskShapeOf(notesOf([['t', toggle('species', ['a'])]]));
		expect(shape.parts).toEqual([{ sourceId: 't', id: 't', column: 'species', axis: 3 }]);
		expect(shape.key).toEqual([{ id: 't', expr: 'id:species', kind: 'set' }]);
	});

	it("is the database's bits for a clause the GPU cannot evaluate", () => {
		// A toggle without ids (another table's field, an Other bucket), and a
		// brush on a column that is not a number.
		for (const clause of [toggle('species', ['a']), brush1D('name')]) {
			const shape = maskShapeOf(notesOf([['s', clause]], null, withoutIds));
			expect(shape.parts).toEqual([{ sourceId: 's', id: 's', column: '', axis: 4 }]);
			expect(shape.key).toEqual([{ id: 's', expr: 'sql:s', kind: 'bits' }]);
		}
	});

	it('is an interval for one value of an integer column whose field has no ids', () => {
		const one = maskShapeOf(notesOf([['t', toggle('year', [2004])]], null, withoutIds));
		expect(one.parts).toEqual([{ sourceId: 't', id: 't', column: 'year', axis: 0 }]);
		// The column a brush on it reads, so the two share it.
		expect(one.key[0].expr).toBe(maskShapeOf(notesOf([['b', brush1D('year')]])).key[0].expr);
		// Another year is the same shape: no mask is made again for a click.
		const next = notesOf([['t', toggle('year', [2005])]], null, withoutIds);
		expect(sameNotes(one.signature, next)).toBe(true);
		// Two years are the database's; with ids, one is a set like any other.
		const two = maskShapeOf(notesOf([['t', toggle('year', [2004, 2005])]], null, withoutIds));
		expect(two.parts[0].axis).toBe(4);
		expect(maskShapeOf(notesOf([['t', toggle('year', [2004])]])).parts[0].axis).toBe(3);
	});

	it("puts the mark's own filter first, with its SQL in the key", () => {
		const shape = maskShapeOf(notesOf([['b', brush1D('price')]], '(price > 0)'));
		expect(shape.parts[0]).toEqual({
			sourceId: OWN_ID,
			id: OWN_ID,
			column: '(price > 0)',
			axis: 5
		});
		expect(shape.key[0]).toEqual({ id: OWN_ID, expr: 'sql:own', kind: 'bits', sql: '(price > 0)' });
		expect(shape.parts[1].axis).toBe(0);
	});

	it('has a key entry for each part, in order', () => {
		const shape = maskShapeOf(
			notesOf(
				[
					['a', brush2D('price', 'weight')],
					['t', toggle('species', ['a'])],
					['c', brush1D('name')]
				],
				'(x > 0)'
			)
		);
		expect(shape.parts.map((p) => p.axis)).toEqual([5, 1, 2, 3, 4]);
		expect(shape.key.map((k) => k.id)).toEqual(shape.parts.map((p) => p.id));
	});

	it('keeps a copy of its notes: the walk reuses its array', () => {
		const notes = notesOf([['b', brush1D('price')]]);
		const shape = maskShapeOf(notes);
		notes.length = 0;
		expect(shape.signature).toHaveLength(3);
	});
});

describe('sameNotes', () => {
	const held = maskShapeOf(notesOf([['b', brush1D('price')]]));

	it('holds while a brush moves: the bounds are not in the notes', () => {
		const moved = range({ column: 'price', values: [5, 9] });
		expect(sameNotes(held.signature, notesOf([['b', moved]]))).toBe(true);
	});

	it('does not for another column, another source, a clause more or a clause fewer', () => {
		expect(sameNotes(held.signature, notesOf([['b', brush1D('weight')]]))).toBe(false);
		expect(sameNotes(held.signature, notesOf([['c', brush1D('price')]]))).toBe(false);
		expect(
			sameNotes(
				held.signature,
				notesOf([
					['b', brush1D('price')],
					['t', toggle('species', ['a'])]
				])
			)
		).toBe(false);
		expect(sameNotes(held.signature, notesOf([]))).toBe(false);
	});

	it('does not when a clause changes kind under the same source', () => {
		// A toggle that gains a value without an id becomes the database's.
		const set = maskShapeOf(notesOf([['t', toggle('species', ['a'])]]));
		const asSql = notesOf([['t', toggle('species', ['a', 'Other'])]], null, withoutIds);
		expect(sameNotes(set.signature, asSql)).toBe(false);
	});

	it('does not when the own filter changes', () => {
		const own = maskShapeOf(notesOf([], '(x > 0)'));
		expect(sameNotes(own.signature, notesOf([], '(x > 1)'))).toBe(false);
		expect(sameNotes(own.signature, notesOf([], '(x > 0)'))).toBe(true);
	});
});
