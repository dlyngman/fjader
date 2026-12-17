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
 */
import { sql, sum, isNode, type ExprNode } from '@uwdata/mosaic-sql';
import { isBinExpression, binSpillSQL } from '$lib/sql/bin';
import { isKdeTransform, KDE_LEFT, KDE_RIGHT } from '$lib/transforms/kde';
import type { BinPadding, Transform } from '$lib/types';

export interface KdeSpill {
	/** The binned axis. */
	axis: 'x' | 'y';
	/** The value channels the sums are of: `y`, and an area's `y2` when it is the same value. */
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

/**
 * The mark's linear binning, worked out once from what it was given: a kde()
 * that bins linearly, a bin() on x or y, and a count() or sum() on the other
 * axis. Null when any is missing.
 */
export function kdeSpillOf(
	select: Record<string, unknown>,
	transforms: readonly Transform[]
): KdeSpill | null {
	const kde = transforms.find(isKdeTransform);
	if (!kde || kde.kde.binning !== 'linear') return null;
	const axis = isBinExpression(select.x) ? 'x' : isBinExpression(select.y) ? 'y' : null;
	if (!axis) return null;
	const value = axis === 'x' ? 'y' : 'x';
	const first = [value, `${value}2`].find((ch) => weightOf(select[ch]) !== null);
	if (!first) return null;
	const weight = weightOf(select[first])!;
	const same = String(select[first]);
	const channels = [value, `${value}1`, `${value}2`].filter(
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
 * The value axis of a mark that smooths with kde() along a binned axis: a
 * line's or an area's y over bins on x, an AreaMarkX's x over bins on y.
 */
export function kdeValueAxis(
	select: Record<string, unknown>,
	transforms: readonly Transform[]
): 'x' | 'y' | null {
	if (!transforms.some(isKdeTransform)) return null;
	return isBinExpression(select.x) ? 'y' : isBinExpression(select.y) ? 'x' : null;
}

/** What locks a KDE's value axis, as a histogram's count axis is (RectYMark). */
export interface KdeAxisConfig {
	select: Record<string, unknown>;
	transforms?: readonly Transform[];
	scaleRequirements?: Partial<
		Record<'x' | 'y', { type: string; priority?: number; config?: Record<string, unknown> } | null>
	>;
	zeroBaseline?: { x?: boolean; y?: boolean };
}

/**
 * `config` with a KDE's value axis held as a histogram's count axis is: no
 * user zoom or pan on it (`disableZoom`, OR'd across the chart's marks), and
 * zero in its domain (`zeroBaseline`). A density follows the data; and with
 * reflected ends a bounded one can stay above zero everywhere, its axis then
 * starting above 0 with the curve floating. The config itself when there is no
 * such axis.
 */
export function withKdeValueAxis<C extends KdeAxisConfig>(config: C): C {
	const axis = kdeValueAxis(config.select, config.transforms ?? []);
	const requirement = axis ? config.scaleRequirements?.[axis] : null;
	if (!axis || !requirement) return config;
	return {
		...config,
		scaleRequirements: {
			...config.scaleRequirements,
			[axis]: { ...requirement, config: { ...requirement.config, disableZoom: true } }
		},
		zeroBaseline: { ...config.zeroBaseline, [axis]: true }
	};
}
