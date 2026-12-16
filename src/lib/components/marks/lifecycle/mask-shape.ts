/**
 * The SHAPE of the mask a mark is under: which clauses filter it, on which
 * columns, without their bounds or members. A brush moving keeps its shape,
 * so the mask held for it is neither let go of nor asked for again
 * (SelectionMask); a second brush or a toggle added is another shape.
 *
 * A clause is first written down as three strings (`noteClause`), cheap to
 * compare with the shape held (`sameNotes`); the shape itself is built only
 * when they differ (`maskShapeOf`).
 */

import { column as sqlColumn } from '@uwdata/mosaic-sql';
import type { MaskClauseKey } from '$lib/gpu/TableMasks.svelte';
import type { Clause } from '$lib/query-engine/CrossfilterSelection.svelte';
import { isMaskable, pointOf } from '$lib/query-engine/mask-clauses';
import { tableColumnExpr } from '$lib/query-engine/table-columns';

/** The clause id of a mark's own filter in a mask: no selection source is named so. */
export const OWN_ID = '\u0000own';

/** In a mask shape's notes, in place of a second column: the clause is a set. */
export const SET_PART = '\u0001set';
/** And: the clause is the database's (its words are read: `bits`). */
export const SQL_PART = '\u0001sql';
/** And: the mark's own filter, a predicate that is part of the mask's key. */
export const OWN_PART = '\u0001own';

/** The clauses of a mask, without their bounds or members. */
export interface MaskShape {
	/** Source, column, second column or '', a clause: what `parts` was built from. */
	readonly signature: readonly string[];
	/**
	 * One a mask clause: axis 0 a 1D brush (or one value of an integer column,
	 * `pointOf`: an interval of that value alone), 1 and 2 a 2D brush's x and y, 3 a
	 * set of categories, whose `column` is the field's identity key, 4 a
	 * clause the database evaluates, 5 the mark's own filter, whose `column`
	 * is its SQL.
	 */
	readonly parts: { sourceId: string; id: string; column: string; axis: 0 | 1 | 2 | 3 | 4 | 5 }[];
	/** `parts` as the mask store's key. */
	readonly key: MaskClauseKey[];
}

/** The mark's own filter, noted: first in a shape, with its SQL as the column. */
export function noteOwn(notes: string[], predicate: string): void {
	notes.push(OWN_ID, predicate, OWN_PART);
}

/**
 * A clause that filters the mark, noted: source, column, and a second column
 * (a 2D brush), '' (a 1D brush) or what else the clause is.
 */
export function noteClause(
	notes: string[],
	sourceId: string,
	clause: Clause,
	isNumeric: (column: string) => boolean,
	hasCategoryIds: (key: string, values: ReadonlySet<unknown>) => boolean,
	isInteger: (column: string) => boolean
): void {
	if (!isMaskable(clause, isNumeric, hasCategoryIds)) {
		// One value of an integer column, its field without ids: an interval.
		if (pointOf(clause, isInteger) !== null) {
			notes.push(sourceId, clause.categorical!.key, '');
			return;
		}
		// The database's: its bits are read, whatever the clause is.
		notes.push(sourceId, '', SQL_PART);
		return;
	}
	if (clause.categorical) {
		notes.push(sourceId, clause.categorical.key, SET_PART);
		return;
	}
	const schema = clause.schema!;
	if (typeof schema.xColumn === 'string') {
		notes.push(sourceId, schema.xColumn, schema.yColumn as string);
	} else {
		notes.push(sourceId, schema.column as string, '');
	}
}

/** Whether a shape was built from these notes. Allocates nothing. */
export function sameNotes(signature: readonly string[], notes: readonly string[]): boolean {
	if (signature.length !== notes.length) return false;
	for (let i = 0; i < notes.length; i++) {
		if (signature[i] !== notes[i]) return false;
	}
	return true;
}

/** The shape of these notes. Keeps a copy of them: `notes` may be reused. */
export function maskShapeOf(notes: readonly string[]): MaskShape {
	const parts: MaskShape['parts'] = [];
	for (let i = 0; i < notes.length; i += 3) {
		const sourceId = notes[i];
		if (notes[i + 2] === SET_PART) {
			parts.push({ sourceId, id: sourceId, column: notes[i + 1], axis: 3 });
		} else if (notes[i + 2] === SQL_PART) {
			parts.push({ sourceId, id: sourceId, column: '', axis: 4 });
		} else if (notes[i + 2] === OWN_PART) {
			parts.push({ sourceId, id: sourceId, column: notes[i + 1], axis: 5 });
		} else if (notes[i + 2] === '') {
			parts.push({ sourceId, id: sourceId, column: notes[i + 1], axis: 0 });
		} else {
			parts.push({ sourceId, id: `${sourceId}/x`, column: notes[i + 1], axis: 1 });
			parts.push({ sourceId, id: `${sourceId}/y`, column: notes[i + 2], axis: 2 });
		}
	}
	return {
		signature: [...notes],
		parts,
		key: parts.map((part) =>
			part.axis === 3
				? { id: part.id, expr: `id:${part.column}`, kind: 'set' as const }
				: part.axis === 4
					? { id: part.id, expr: `sql:${part.id}`, kind: 'bits' as const }
					: part.axis === 5
						? { id: part.id, expr: 'sql:own', kind: 'bits' as const, sql: part.column }
						: {
								id: part.id,
								expr: tableColumnExpr({
									encoding: 'f32',
									expr: sqlColumn(part.column).toString()
								})
							}
		)
	};
}
