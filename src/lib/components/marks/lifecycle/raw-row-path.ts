import { isCategoricalScale, isTemporalScale } from '$lib/scales/scale-categories';
import type { TableRows } from '$lib/query-engine/table-columns';

/**
 * Whether a mark draws its table's rows as they are, from resident columns
 * (`TableColumns`), or from a query result as every mark did.
 *
 * One rule, with its reason: a mark that stays on a result can be told why,
 * once, as a transform that refuses says so. The rule is over FACTS the
 * lifecycle already has; nothing here reads data.
 */
export interface RawRowFacts {
	/** The query aggregates (`QueryParts.hasAggregates`). */
	aggregated: boolean;
	/** It groups (`QueryParts.groupKeys`, or a GROUP BY entry). */
	grouped: boolean;
	/** It has a window aggregate (`QueryParts.hasWindowAggregates`). */
	windowed: boolean;
	/** A SQL transform makes or moves rows: topN, dense, rank (a `sort`), stack. */
	sqlTransforms: boolean;
	/** A JS transform needs the rows on the CPU: dodge. */
	jsTransforms: boolean;
	/** A `limit`: the rows drawn are not the table's. */
	limited: boolean;
	/** The mark's own `filter()` or where clause. */
	ownFilter: boolean;
	/** A selection re-queries this mark (it is filtered by one). */
	filteredBySelection: boolean;
	/**
	 * The SQL of every positional and visual channel that is not a constant,
	 * by channel: one row's own expression of the table's columns.
	 */
	channels: Readonly<Record<string, string>>;
	xScaleType: string | null | undefined;
	yScaleType: string | null | undefined;
	/** The table's rowid check (`QueryEngine.tableRows`). */
	table: TableRows;
	/** The most rows a column buffer may hold on this device. */
	maxRows: number;
}

export type RawRowPath = { ok: true; rows: number } | { ok: false; why: string };

const no = (why: string): RawRowPath => ({ ok: false, why });

/**
 * A subquery or a window in a channel's SQL: not one row's own expression.
 * By the text, which over-refuses (a column named `select_x` does not match;
 * a string literal holding the word does): refusing is a result, as today.
 */
const NOT_ONE_ROW = /\bselect\b|\bover\s*\(/i;

/** The most rows a resident f32 column may have on `limits`. */
export function maxResidentRows(limits: {
	maxBufferSize: number;
	maxStorageBufferBindingSize: number;
}): number {
	return Math.floor(Math.min(limits.maxBufferSize, limits.maxStorageBufferBindingSize) / 4);
}

export function rawRowPath(facts: RawRowFacts): RawRowPath {
	if (facts.aggregated || facts.grouped) return no('its query aggregates');
	if (facts.windowed) return no('its query has a window function');
	if (facts.sqlTransforms) return no('a transform or a sort makes or orders its rows');
	if (facts.jsTransforms) return no('a JS transform needs its rows');
	if (facts.limited) return no('it has a limit');
	for (const channel in facts.channels) {
		if (NOT_ONE_ROW.test(facts.channels[channel])) {
			return no(`its ${channel} channel is not one row's own expression`);
		}
	}
	// A dot on a band axis travels between results by its row's id: a result.
	if (isCategoricalScale(facts.xScaleType) || isCategoricalScale(facts.yScaleType)) {
		return no('it is on a band axis');
	}
	// A time value needs more than one f32 once the view is narrow: resident
	// as a pair, which is not built.
	if (isTemporalScale(facts.xScaleType) || isTemporalScale(facts.yScaleType)) {
		return no('it is on a time axis');
	}
	// Both become a mask over resident rows; until then they are a query.
	if (facts.ownFilter) return no('it has a filter of its own');
	if (facts.filteredBySelection) return no('a selection filters it');
	if (facts.table.ok === false) return no(facts.table.why);
	if (facts.table.rows > facts.maxRows) {
		return no(`its table has ${facts.table.rows} rows, more than this device holds in a buffer`);
	}
	return { ok: true, rows: facts.table.rows };
}
