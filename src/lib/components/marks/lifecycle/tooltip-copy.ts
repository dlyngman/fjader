/**
 * The statements that write a mark's tooltip table: a copy of the rows it
 * draws (`_tt_<markId>`), which a hover looks up. Pure: SQL text from what
 * the mark's query and rows are. When the copy is written, and that it is
 * dropped, is TooltipTable's. A mark on its table's resident rows writes no
 * copy: its hover reads the table itself (tooltip-source.ts).
 */

import { isColumnParam, isColumnRef } from '@uwdata/mosaic-sql';
import type { ExprNode } from '@uwdata/mosaic-sql';
import type { DataAccessor } from '$lib/data/DataAccessor';
import { withoutOtherMembers } from '$lib/transforms';
import { ident, isPositionalChannel, measureChannels } from './query-builder';
import { binEdgeAlias } from '$lib/sql/bin';
import { timeMicrosAlias } from '$lib/sql/time-micros';

/** The name of a mark's tooltip table. */
export function tooltipTableName(markId: string): string {
	return `_tt_${markId.replace(/-/g, '_')}`;
}

/** The position channels: what a query's time origin is added back to. */
const POSITION_COLUMNS = new Set(['x', 'x1', 'x2', 'y', 'y1', 'y2']);

export interface CopyFromQuery {
	/** The tooltip table. */
	table: string;
	/** The mark's query for the rows on screen, with channel-named aliases. */
	query: string;
	/** The mark's select, as it was given. */
	select: Record<string, unknown>;
	/** The select the query was built from: its channels resolved and encoded. */
	resolved: Record<string, unknown>;
	/**
	 * The channels the query's RESULT holds as category ids
	 * (QueryParts.categoricalKeys), whatever `resolved` has for them: one whose
	 * id is joined after grouping is the field's own value there.
	 */
	idChannels?: ReadonlyMap<string, string>;
	schema: { get(column: string): { jsType?: string } | undefined } | null;
	/** `tooltip: { sortTable: true }`. */
	sorted: boolean;
	/** The mark's padded rows hold gaps (MarkConfig.gaps): a path of points. */
	gaps: boolean;
	/**
	 * A time axis's origin in whole epoch seconds, or null: what a channel's
	 * exact microseconds (sql/time-micros) are counted from to give the
	 * scale's own seconds. Left out: no channel is taken from its microseconds.
	 */
	timeOrigin?: (axis: 'x' | 'y') => number | null;
	/**
	 * What the query counted each axis's time channels from, in the scale's
	 * own seconds (QueryParts.timeOrigins): added back, so the copy holds the
	 * scale's seconds. An axis absent: 0.
	 */
	timeOrigins?: { x?: number; y?: number };
}

/** A channel's value as the scale's own seconds: its column, cast, less nothing or plus its query's origin. */
function plainChannel(c: string, origin: number | undefined): string {
	return origin ? `CAST(${c} AS DOUBLE) + ${origin}` : `CAST(${c} AS DOUBLE)`;
}

/**
 * A positional channel of the copy, exactly, where the mark's query carries
 * its exact value: a time bin's edge as it is (a DOUBLE of seconds from the
 * origin), or a row's microseconds less the origin. Null: the channel's own
 * f32, cast. A hover measures distance on these and shows them: by the f32,
 * ten years from the origin, it would hit and show the nearest 32 seconds.
 */
function exactChannel(copy: CopyFromQuery, c: string): string | null {
	const edge = binEdgeAlias(c);
	if (copy.query.includes(`"${edge}"`)) return ident(edge);
	const micros = timeMicrosAlias(c);
	const origin = copy.timeOrigin?.(c[0] === 'y' ? 'y' : 'x') ?? null;
	if (origin === null || !copy.query.includes(`"${micros}"`)) return null;
	const m = ident(micros);
	// A NULL instant (the least BIGINT) has no position: NaN, as its f32 is.
	return (
		`CASE WHEN ${m} = -9223372036854775807 - 1 THEN 'NaN'::DOUBLE ` +
		`ELSE CAST(${m} - ${BigInt(Math.round(origin * 1e6))} AS DOUBLE) / 1000000 END`
	);
}

/**
 * The copy as one statement over the mark's own query (a mark with no JS
 * transforms): a hover query never finds the table missing.
 */
export function copyFromQuery(copy: CopyFromQuery): string {
	// Pre-cast numeric axis columns to DOUBLE (avoids DECIMAL overflow
	// in distance math).
	//
	// Band/point axes: an axis WITH identity holds ids in the query's
	// result (`idChannels`), whether it selects an id column or its ids are
	// joined after grouping, so it takes the plain CAST below and the
	// tooltip table carries ids — matching TooltipManager, which translates
	// slot <-> id through the live scale (see its BAND IDENTITY section).
	//
	// There is no band axis that arrives here as raw category strings: the
	// query always selects the id column, and an axis that cannot be dimmed
	// is reported at setup.
	const replaceExprs: string[] = [];
	// A time channel's exact microseconds stay out of the copy: the channel
	// itself is replaced by its exact value below, and nothing hovers or shows
	// them. Left in, a NULL instant (the least BIGINT) is past what the Arrow
	// reader turns into a number, and reading the row throws. Only those the
	// query selects: EXCLUDE refuses a column that is not there.
	const excluded: string[] = [];
	for (const c of ['x', 'x1', 'x2', 'y', 'y1', 'y2'] as const) {
		const micros = timeMicrosAlias(c);
		if (copy.query.includes(`"${micros}"`)) excluded.push(ident(micros));
	}
	for (const c of ['x', 'x1', 'x2', 'y', 'y1', 'y2'] as const) {
		if (!(c in copy.select)) continue;
		const expr = copy.resolved[c];
		const isRawColumnRef =
			!copy.idChannels?.has(c) &&
			expr != null &&
			isColumnRef(expr as ExprNode) &&
			!isColumnParam(expr as ExprNode);
		const jsType = isRawColumnRef
			? copy.schema?.get((expr as { column: string }).column)?.jsType
			: undefined;

		if (isRawColumnRef && jsType && jsType !== 'number') {
			// A non-numeric raw column reaching a positional channel is not
			// something the tooltip can measure distance on. Left as-is.
			continue;
		}
		const origin = copy.timeOrigins?.[c[0] === 'y' ? 'y' : 'x'];
		replaceExprs.push(`${exactChannel(copy, c) ?? plainChannel(c, origin)} AS ${c}`);
	}
	const replaceClause =
		(excluded.length > 0 ? ` EXCLUDE (${excluded.join(', ')})` : '') +
		(replaceExprs.length > 0 ? ` REPLACE (${replaceExprs.join(', ')})` : '');

	// ORDER BY x, so a hover lookup's bounding box could skip row groups
	// (zone maps): only when asked (`tooltip: { sortTable: true }`). Since
	// lazy writes the sort is hover latency, and the lookups did not get
	// faster for it. Measured on a scatter, sorted against unsorted:
	// 200k rows, write 41 against 12 ms, lookup median 2.2 against 2.9 ms;
	// 2M rows (17 row groups), write 273 against 70 ms, lookup median 11.3
	// against 11.4 ms, p90 35 against 30 ms. The lookup's box is wide and
	// holds most of the cost on dense data, sorted or not.
	let orderClause = '';
	if (copy.sorted) {
		const orderCol = ['x', 'x1', 'x2'].find((c) => c in copy.select);
		if (orderCol) orderClause = ` ORDER BY ${orderCol}`;
	}

	// Without Other's member lists: every hover query is `SELECT *` from
	// this table, so lists of up to the field's cardinality would ship on
	// each one. Only those, not every `__dplot_` column as copyFromRows drops:
	// the rest are scalars (the rank, id columns), cheap to keep, and the
	// lists are the only ones whose size grows with the field.
	const withoutMembers = withoutOtherMembers(copy.query);
	// A path's gaps are rows with a NaN positional measure (a mean with no
	// data, the absent series when it is empty): nothing is drawn there,
	// so nothing is there to hover. Left in, a lookup by x alone would find
	// one and show NaN. Only the positional measures: they decide whether
	// a point is drawn, and a drawn point must stay hoverable.
	const measures = copy.gaps ? measureChannels(copy.select).filter(isPositionalChannel) : [];
	const gapWhere =
		measures.length > 0
			? ` WHERE NOT (${measures.map((c) => `isnan(${ident(c)})`).join(' OR ')})`
			: '';
	return `CREATE OR REPLACE TEMP TABLE "${copy.table}" AS SELECT *${replaceClause} FROM (${withoutMembers})${gapWhere}${orderClause}`;
}

/**
 * The copy as VALUES of the mark's transformed rows (a mark with JS
 * transforms, whose rows are not its query's): tens of rows. Null for no
 * columns to write. Band axis columns are numeric identity ids on every
 * path, so nothing is converted.
 */
export function copyFromRows(
	table: string,
	data: DataAccessor,
	/** As CopyFromQuery.timeOrigins: added to each position channel on its axis. */
	timeOrigins?: { x?: number; y?: number }
): string[] | null {
	const columns = data.columnNames.filter((c) => !c.startsWith('__dplot_'));
	if (columns.length === 0) return null;

	const columnArrays: Record<string, ArrayLike<unknown>> = {};
	for (const col of columns) {
		const colData = data.getColumn(col);
		if (colData) columnArrays[col] = colData;
	}

	// Infer schema from first row
	const schemaDef = columns
		.map((col) => {
			const sample = columnArrays[col]?.[0];
			const sqlType = typeof sample === 'number' ? 'DOUBLE' : 'VARCHAR';
			return `${ident(col)} ${sqlType}`;
		})
		.join(', ');

	const originOf = (col: string): number =>
		POSITION_COLUMNS.has(col) ? (timeOrigins?.[col[0] === 'y' ? 'y' : 'x'] ?? 0) : 0;

	// Build VALUES rows
	const valueRows: string[] = [];
	for (let i = 0; i < data.length; i++) {
		const vals = columns.map((col) => {
			const v = columnArrays[col]?.[i];
			if (v == null || (typeof v === 'number' && isNaN(v))) return 'NULL';
			if (typeof v === 'number') return (v + originOf(col)).toString();
			return `'${String(v).replace(/'/g, "''")}'`;
		});
		valueRows.push(`(${vals.join(', ')})`);
	}

	return [
		`DROP TABLE IF EXISTS "${table}"`,
		`CREATE TEMP TABLE "${table}" (${schemaDef})`,
		`INSERT INTO "${table}" VALUES ${valueRows.join(', ')}`
	];
}
