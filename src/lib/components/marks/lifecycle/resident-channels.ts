/**
 * What a mark's resident channels hold: for each channel the mark says it
 * draws from its table's rows, the column of the table (TableColumnSpec), or
 * the reason the mark cannot be resident. Pure: over what the mark declared,
 * the table's schema and the fields with identity. The columns themselves
 * are ResidentColumns'.
 *
 * A mark is resident by the channels it declares, not by what it is: nothing
 * here names one.
 */

import { column as sqlColumn, isNode } from '@uwdata/mosaic-sql';
import { identityKeyFor } from '$lib/query-engine/identity-key';
import { tableColumnExpr, type TableColumnSpec } from '$lib/query-engine/table-columns';
import type { FieldRef } from '$lib/types';
import { isCategoricalScale, isTemporalScale } from '$lib/scales/scale-categories';

/** One channel a mark would draw from a resident column. */
export interface ResidentChannel {
	/** The channel, which its column is held under. */
	readonly channel: string;
	/**
	 * `number`: the column's own value, as f32. `id`: a category, as its
	 * dim's identity id, joined in rowid order. `slot`: the row's entity, by
	 * the column `source` names.
	 */
	readonly kind: 'number' | 'id' | 'slot';
	/**
	 * A number: what the mark's select holds for the channel, a column name or
	 * an expression. An id: the field, as the mark was given it (the select's
	 * own value would be the identity view's id column).
	 */
	readonly source: unknown;
	/** A positional number: its axis's scale type. */
	readonly scaleType?: string | null;
	/**
	 * On a time axis: the epoch seconds its values count from (the axis's
	 * origin t0 and its query origin, near the view), as the mark's query
	 * counts them. Required for a channel on a time axis.
	 */
	readonly from?: number;
}

/**
 * A position's channel on its axis: a category's id on a band axis, as its
 * query would carry it, by the `field` the mark was given; else the number, or
 * the time, its select holds.
 */
export function positionChannel(
	channel: 'x' | 'y',
	axis: {
		readonly scaleType: string | null | undefined;
		readonly field: unknown;
		readonly selected: unknown;
		readonly from?: number;
	}
): ResidentChannel {
	const { scaleType, field, selected, from } = axis;
	if (isCategoricalScale(scaleType)) return { channel, kind: 'id', source: field };
	return { channel, kind: 'number', source: selected, scaleType, from };
}

/** A field's identity over the mark's table, or null: it has none there. */
export type ResidentIdentity = (key: string) => { keySql: string; dim: string } | null;

/**
 * The spec of each channel, in the order given, or the first reason one
 * cannot be resident, said as the mark's author would read it.
 */
export function residentSpecs(
	channels: readonly ResidentChannel[],
	schema: { get(column: string): { jsType?: string } | undefined },
	identityOf: ResidentIdentity
): Record<string, TableColumnSpec> | string {
	const specs: Record<string, TableColumnSpec> = {};
	for (const { channel, kind, source, scaleType, from } of channels) {
		if (kind === 'id') {
			const key = identityKeyFor(source as FieldRef)?.key;
			const identity = key != null ? identityOf(key) : null;
			if (key == null || identity === null) return `its ${channel} channel has no identity`;
			specs[channel] = { encoding: 'id', field: key, keySql: identity.keySql, dim: identity.dim };
			continue;
		}
		if (kind === 'slot') {
			specs[channel] = { encoding: 'slot', expr: sqlColumn(source as string).toString() };
			continue;
		}
		if (isTemporalScale(scaleType)) {
			// Seconds from an origin near the view, as the mark's query counts them
			// (MarkLifecycleV2 #inlineTimeOffsets): a date or a timestamp, not a
			// number. Its SQL is the column read's (tableColumnSql).
			const expr =
				typeof source === 'string'
					? sqlColumn(source).toString()
					: isNode(source)
						? String(source)
						: null;
			if (expr === null) return `its ${channel} channel is not a column or an expression`;
			if (from === undefined || !Number.isFinite(from)) return `its ${channel} axis has no origin`;
			specs[channel] = { encoding: 'time', expr, from };
			continue;
		}
		if (typeof source === 'string') {
			if (schema.get(source)?.jsType !== 'number') return `its ${channel} channel is not a number`;
			specs[channel] = { encoding: 'f32', expr: sqlColumn(source).toString() };
		} else if (isNode(source)) {
			specs[channel] = { encoding: 'f32', expr: String(source) };
		} else return `its ${channel} channel is not a column or an expression`;
	}
	return specs;
}

/** Each channel's SQL over the table, for rawRowPath: one row's own expression, or not. */
export function residentChannelSql(
	specs: Readonly<Record<string, TableColumnSpec>>
): Record<string, string> {
	const channels: Record<string, string> = {};
	for (const channel in specs) {
		const spec = specs[channel];
		channels[channel] = spec.encoding === 'id' ? spec.keySql : spec.expr;
	}
	return channels;
}

/**
 * The columns as one string, so they are held again only when what is held
 * would change: the rows, and each channel's column (an id's, with its dim).
 */
export function residentKey(
	rows: number,
	specs: Readonly<Record<string, TableColumnSpec>>
): string {
	let key = `${rows}`;
	for (const channel in specs) {
		const spec = specs[channel];
		key += `\u001f${channel}=${tableColumnExpr(spec)}`;
		if (spec.encoding === 'id') key += `@${spec.dim}`;
	}
	return key;
}

/** Whether every column's rows are on the GPU. */
export function columnsLanded(
	columns: Readonly<Record<string, { version: number; buffer: unknown } | undefined>>
): boolean {
	for (const channel in columns) {
		const column = columns[channel];
		if (column && !(column.version > 0 && column.buffer)) return false;
	}
	return true;
}
