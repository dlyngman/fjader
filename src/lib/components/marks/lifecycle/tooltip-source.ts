/**
 * A raw-row mark's hover lookup over its table itself: the rows it draws are
 * the table's under its own clauses, so a hover reads them where they are,
 * not a copy (`_tt_<markId>`). TooltipManager wraps the query this builds in
 * its nearest-row search (distance, window minimum, LIMIT 20).
 */
import { column as sqlColumn, isColumnParam, isColumnRef, isNode } from '@uwdata/mosaic-sql';
import type { TooltipBox } from '$lib/interactors/TooltipManager.svelte';
import { buildColumnRef, intervalPredicate } from '$lib/sql/predicates';
import { dimMatch } from '$lib/sql/text';
import { rawSql } from '$lib/transforms/shared';

export interface TableLookup {
	/** The base table: never the identity view, whose join a hover's scan would pay for. */
	table: string;
	/**
	 * The mark's channels and tip fields, as its select gives them: a column's
	 * name or an expression over the table. A raw-row mark's are each one
	 * row's own (rawRowPath).
	 */
	select: Record<string, unknown>;
	/** Predicates the rows must pass, ANDed: the mark's own, then each clause that filters it. */
	where: readonly string[];
	box: TooltipBox;
	/**
	 * Whether a column holds integers (its SQL type): the box's edges on it are
	 * rounded outwards to whole numbers. Compared with a fractional bound, an
	 * integer column is cast for every row and the scan cannot filter it
	 * (measured at 1M rows, SMALLINT: 20.1 ms against 12.5 with whole bounds,
	 * the copy's 12.8). The exact box is the nearest-row search's, outside.
	 */
	isInteger?: (column: string) => boolean;
	/**
	 * A time axis's origin, in epoch seconds (TimeScaleState.originSeconds):
	 * the box and the hover are in seconds from it, as the scale's domain is,
	 * so the channel is read as those seconds and the box asked of the column
	 * itself against the instants, as a brush is (buildColumnRef,
	 * intervalPredicate). A date or timestamp compared with a number fails.
	 */
	timeOrigins?: { x?: number | null; y?: number | null };
}

/** A channel's column, when it is one: its name, or a column node (not a param's). */
function columnName(value: unknown): string | null {
	if (typeof value === 'string') return value;
	if (isNode(value) && isColumnRef(value) && !isColumnParam(value)) {
		return (value as unknown as { column: string }).column;
	}
	return null;
}

/** A double for SQL: finite only (a box edge at infinity is no edge). */
const finite = (range: [number, number] | null): range is [number, number] =>
	!!range && Number.isFinite(range[0]) && Number.isFinite(range[1]);

/**
 * One flat SELECT over the table: each channel as it is drawn (x and y as
 * DOUBLE, as the copy held them; a colour as the column's own value), the
 * row's `rowid` (the resident order's row) as `__dplot_rowid`, which a
 * tooltip never shows, and WHERE the rows' predicates and the hover's box on
 * the columns themselves, uncast, so the scan can skip what the box
 * excludes. A value in the select that is neither a column nor an
 * expression (a constant) is left out: it is no row's.
 */
export function tableLookupSql({
	table,
	select,
	where,
	box,
	isInteger,
	timeOrigins
}: TableLookup): string {
	const columns: string[] = [];
	const conditions = [...where.map((w) => `(${w})`)];
	for (const key in select) {
		const value = select[key];
		const node = typeof value === 'string' ? sqlColumn(value) : isNode(value) ? value : null;
		if (node === null) continue;
		const expr = String(node);
		const positional = key === 'x' || key === 'y';
		const origin = positional ? timeOrigins?.[key] : null;
		const offset = origin != null ? buildColumnRef(node, { originSeconds: origin }) : null;
		if (offset !== null) {
			columns.push(`${offset} AS ${sqlColumn(key)}`);
			const range = box[key];
			if (finite(range)) conditions.push(String(intervalPredicate(offset, range[0], range[1])));
			continue;
		}
		columns.push(`${positional ? `CAST(${expr} AS DOUBLE)` : expr} AS ${sqlColumn(key)}`);
		const range = positional ? box[key] : null;
		if (finite(range)) {
			const name = columnName(value);
			const whole = name !== null && !!isInteger?.(name);
			const lo = whole ? Math.floor(range[0]) : range[0];
			const hi = whole ? Math.ceil(range[1]) : range[1];
			conditions.push(`${expr} BETWEEN ${lo} AND ${hi}`);
		}
	}
	columns.push(`rowid AS "__dplot_rowid"`);
	const whereSql = conditions.length ? ` WHERE ${conditions.join(' AND ')}` : '';
	return `SELECT ${columns.join(', ')} FROM ${sqlColumn(table)}${whereSql}`;
}

export interface TableRow {
	table: string;
	/** The mark's channels and tip fields, as TableLookup.select. */
	select: Record<string, unknown>;
	/** The channels that hold a category: its value over the table, and its dim (identitySqlFor, dimTableFor). */
	ids: Readonly<Record<string, { keySql: string; dim: string }>>;
	/** The row's number in the resident order, which is its rowid (tableRowsSql). */
	row: number;
	timeOrigins?: TableLookup['timeOrigins'];
}

/**
 * One row of the table, by its number: what a pick found (gpu/Picks). As
 * tableLookupSql gives it but for its categories, which are their identity ids
 * (-1: none), as a query's result holds them, so that it is read as one: a band
 * axis's too, whose label is no number.
 */
export function tableRowSql({ table, select, ids, row, timeOrigins }: TableRow): string {
	const own: Record<string, unknown> = {};
	const channels = Object.keys(ids).filter((channel) => select[channel] != null);
	for (const channel in select) if (!channels.includes(channel)) own[channel] = select[channel];
	channels.forEach((channel, i) => (own[`__dplot_key${i}`] = rawSql(ids[channel].keySql)));
	const inner = tableLookupSql({
		table,
		select: own,
		where: [`rowid = ${Math.floor(row)}`],
		box: { x: null, y: null },
		timeOrigins
	});
	if (channels.length === 0) return inner;
	const keys = channels.map((_, i) => sqlColumn(`__dplot_key${i}`));
	const named = channels.map(
		(channel, i) => `CAST(COALESCE(d${i}.id, -1) AS INTEGER) AS ${sqlColumn(channel)}`
	);
	const joins = channels.map(
		(channel, i) =>
			`LEFT JOIN ${sqlColumn(ids[channel].dim)} d${i} ON ${dimMatch(`t.${keys[i]}`, `d${i}`)}`
	);
	return `SELECT t.* EXCLUDE (${keys.join(', ')}), ${named.join(', ')} FROM (${inner}) t ${joins.join(' ')}`;
}

/**
 * For measuring, set by a test page before its marks mount
 * (`/test/dashboard-30?tooltip=copy`): `copy` makes a resident mark write
 * its rows to `_tt_<markId>` and look them up there, as before it read its
 * table, so one build compares the two. `pick: false` makes a large scatter
 * look its rows up, as before they were picked (`/test/pick-hover`).
 */
export const tooltipLookup = { copy: false, pick: true };
