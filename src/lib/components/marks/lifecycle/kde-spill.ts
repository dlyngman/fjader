/**
 * Linear binning for kde() (Wand 1994): which of a mark's value channels the
 * query adds spill sums for, and those sums (binSpillSQL). A row's weight is
 * shared between its bin's point and the nearest neighbouring one by where
 * it falls in its bin; the query sums, per bin, the shares that belong one
 * bin down (KDE_LEFT) and one bin up (KDE_RIGHT), and kde() moves them
 * (shiftLane). Plain aggregates in the select, so one scan, and a preagg
 * table holds them as it holds any sum.
 *
 * Only where a share means something: the value is a `count()` (each row
 * weighs 1) or a `sum(w)` (each row weighs w), over a numerically binned
 * axis. Any other value (an average) keeps simple binning.
 *
 * And the squared weights of a `sum(w)` (KDE_SQUARES), for a bandwidth left to
 * Silverman's rule: with linear binning or without, on a time axis too.
 */
import { sql, sum, isNode, type ExprNode } from '@uwdata/mosaic-sql';
import { isBinExpression, binSpillSQL } from '$lib/sql/bin';
import { isKdeTransform, KDE_LEFT, KDE_RIGHT, KDE_SQUARES } from '$lib/transforms/kde';
import type { BinPadding, Transform } from '$lib/types';

export interface KdeSpill {
	/** The binned axis. */
	axis: 'x' | 'y';
	/** The value channels the sums are of: `y`, and an area's `y2` when it is the same value; a violin's `spread`. */
	channels: string[];
	/** What each row weighs: 1 for a count, w for a sum(w). */
	weight: ExprNode;
}

/**
 * An aggregate's name and arguments, as mosaic-sql builds one. Not a DISTINCT
 * or a FILTERed one: its weight is not each row's, and spill sums over every
 * row of the bin would not be of it.
 */
function aggregateOf(value: unknown): { name: string; args: unknown[] } | null {
	if (!isNode(value)) return null;
	const node = value as unknown as {
		type?: string;
		name?: string;
		args?: unknown[];
		isDistinct?: boolean;
		filter?: unknown;
	};
	if (node.type !== 'AGGREGATE' || typeof node.name !== 'string') return null;
	if (node.isDistinct || node.filter) return null;
	return { name: node.name.toLowerCase(), args: node.args ?? [] };
}

/** What a row weighs under this value, or null: a value linear binning does not apply to. */
function weightOf(value: unknown): ExprNode | null {
	const agg = aggregateOf(value);
	if (!agg) return null;
	if (agg.name === 'count' && agg.args.length === 0) return sql`1` as ExprNode;
	if (agg.name === 'sum' && agg.args.length === 1 && isNode(agg.args[0])) {
		return agg.args[0] as ExprNode;
	}
	return null;
}

function binnedAxisOf(select: Record<string, unknown>): 'x' | 'y' | null {
	return isBinExpression(select.x) ? 'x' : isBinExpression(select.y) ? 'y' : null;
}

/** The channels a kde() along `axis` smooths, the first of them its bandwidth's. */
function measuresOf(select: Record<string, unknown>, axis: 'x' | 'y'): string[] {
	const value = axis === 'x' ? 'y' : 'x';
	// A violin's other axis is its band, and its measure the spread across it.
	return select.spread != null ? ['spread'] : [value, `${value}1`, `${value}2`];
}

/**
 * The mark's linear binning, worked out once from what it was given: a kde()
 * that bins linearly, a bin() on x or y, and a count() or sum() on the other
 * axis, or as the `spread`. Null when any is missing.
 */
export function kdeSpillOf(
	select: Record<string, unknown>,
	transforms: readonly Transform[]
): KdeSpill | null {
	const kde = transforms.find(isKdeTransform);
	if (!kde || kde.kde.binning !== 'linear') return null;
	const axis = binnedAxisOf(select);
	if (!axis) return null;
	const value = axis === 'x' ? 'y' : 'x';
	const measures = measuresOf(select, axis);
	const first = measures.find((ch) => ch !== `${value}1` && weightOf(select[ch]) !== null);
	if (!first) return null;
	const weight = weightOf(select[first])!;
	const same = String(select[first]);
	const channels = measures.filter(
		(ch) => select[ch] != null && weightOf(select[ch]) !== null && String(select[ch]) === same
	);
	return { axis, channels, weight };
}

/**
 * The spill sums for the bins as resolved now (`padding` by channel: the
 * point channel's, with its offset). Nothing for a time axis: its buckets are
 * not all one width.
 */
export function kdeSpillSelect(
	spill: KdeSpill,
	padding: Record<string, BinPadding> | null
): Record<string, ExprNode> {
	const bin = padding?.[spill.axis];
	if (!bin) return {};
	const left = binSpillSQL(bin, 'left');
	const right = binSpillSQL(bin, 'right');
	if (!left || !right) return {};
	const raw = (text: string) => sql([text] as unknown as TemplateStringsArray) as ExprNode;
	return {
		// The weight in parentheses: sum(a + b) weighs each row a + b.
		[KDE_LEFT]: sum(sql`(${spill.weight}) * ${raw(left)}`) as ExprNode,
		[KDE_RIGHT]: sum(sql`(${spill.weight}) * ${raw(right)}`) as ExprNode
	};
}

/**
 * The squared weights kde() counts a sum's rows by, for a binned `sum(w)` whose
 * bandwidth is left to Silverman's rule: a column to add to the select, or
 * null. A count() says how many rows it is of itself, and keeps its query. Of
 * the measure the bandwidth is worked out from (kde() takes the first).
 */
export function kdeSquaresOf(
	select: Record<string, unknown>,
	transforms: readonly Transform[]
): Record<string, ExprNode> | null {
	const axis = binnedAxisOf(select);
	if (!axis || !transforms.find(isKdeTransform)?.kde.ruled) return null;
	const first = measuresOf(select, axis).find((ch) => select[ch] != null);
	const agg = first ? aggregateOf(select[first]) : null;
	if (agg?.name !== 'sum') return null;
	const weight = weightOf(select[first!]);
	if (!weight) return null;
	// Cast before it is squared: a whole number's square can be past its type.
	const w = sql`CAST((${weight}) AS DOUBLE)`;
	return { [KDE_SQUARES]: sum(sql`${w} * ${w}`) as ExprNode };
}
