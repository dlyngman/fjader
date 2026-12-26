/**
 * A picked row (gpu/Picks) of what it was drawn from. Of a result, read in
 * memory: its columns
 * by channel, as a lookup in a tooltip table gives them, for TooltipManager to
 * name and format alike.
 */
import type { Table } from '@uwdata/flechette';
import type { DataAccessor } from '$lib/data/DataAccessor';
import type { RowLayout } from './row-layout';
import { NO_TYPES, temporalColumns, type FieldTypes } from '$lib/interactors/temporal-columns';
import { exactAlias } from '$lib/sql/double-column';

/**
 * What a commit's rows are of. A result, and the seconds each axis's time
 * channels count from; or the table's own rows, at a version of it: one of them
 * is fetched by its number (tableRowSql).
 */
export type DrawnRows = ResultRows | TableRowsDrawn;

export interface TableRowsDrawn {
	table: string;
	tableVersion: number;
}

export interface ResultRows {
	data: DataAccessor;
	origins: { x?: number; y?: number };
	/** A distribution's: how its rows are laid out, and whether they are a bin window's only (shareBelow). */
	bins?: { layout: RowLayout; windowed: boolean };
}

const POSITIONS = new Set(['x', 'x1', 'x2', 'y', 'y1', 'y2']);

/** The table a result arrived as, under what JS transforms laid over it. */
function arrowOf(data: DataAccessor): Table | null {
	let at = data as { arrowTable?: Table; base?: DataAccessor };
	while (!at.arrowTable && at.base) at = at.base as typeof at;
	return at.arrowTable ?? null;
}

/**
 * Row `row`: a measure by its exact value where the result has one
 * (exact-measures.ts), a time bin's edge by its own, and any other time
 * channel with its query's origin added back, as tooltip-copy.ts does. The
 * `__dplot_` columns are the query's own, and left out.
 */
export function pickedRow(
	{ data, origins }: ResultRows,
	row: number
): { row: Record<string, unknown>; types: FieldTypes } {
	const out: Record<string, unknown> = {};
	for (const name of data.columnNames) {
		if (name.startsWith('__dplot_')) continue;
		let value: unknown = data.getColumn(name)?.[row];
		if (POSITIONS.has(name)) {
			const edge = (data as { binEdges?: (channel: string) => Float64Array | null }).binEdges?.(
				name
			)?.[row];
			const origin = origins[name[0] as 'x' | 'y'];
			if (edge !== undefined) value = edge;
			else if (origin && typeof value === 'number') value += origin;
		}
		const exact = data.getColumn(exactAlias(name))?.[row];
		if (typeof exact === 'number' && !Number.isNaN(exact)) value = exact;
		out[name] = value;
	}
	const table = arrowOf(data);
	return { row: out, types: table ? temporalColumns(table) : NO_TYPES };
}
