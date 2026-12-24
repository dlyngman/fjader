import { isBinExpression } from '$lib/sql/bin';
import type { Transform } from '$lib/types';
import { SPREAD_SIDE } from '$lib/gpu/sub-band';

/** The side of its band a violin is drawn on: across an x band, or across a y one. */
export type SpreadSide = 'left' | 'right' | 'top' | 'bottom';

/** An area spread across the bands of its value axis, worked out from its props. */
export interface BandSpreadPlan {
	/** Which way its curves go from the middle of the band: a SPREAD_SIDE. */
	side: number;
	/** Both edges are curves: a mirrored violin, outlined on each. */
	mirrored: boolean;
	/** Why it cannot be drawn as asked, for reportPropProblem. */
	problem: string | null;
}

const SIDES: Record<'x' | 'y', Partial<Record<SpreadSide, number>>> = {
	x: { left: SPREAD_SIDE.start, right: SPREAD_SIDE.end },
	// Screen y runs down.
	y: { top: SPREAD_SIDE.start, bottom: SPREAD_SIDE.end }
};

/** The `mirror` prop: both ways (a violin's default), or two groups back to back. */
export type MirrorProp = boolean | 'split' | undefined;

/**
 * What an area with a category on its value axis `axis` draws: a violin, a
 * curve for each category, mirrored about the middle of its band, or on one
 * `side` of it; or, split, one of two groups on each side. `lo` and `hi` are
 * the explicit edges, `dim` the other axis.
 */
export function bandSpreadPlan(args: {
	name: string;
	axis: 'x' | 'y';
	dim: unknown;
	lo: unknown;
	hi: unknown;
	mirror: MirrorProp;
	side: string | undefined;
	stack: boolean | undefined;
	order: unknown;
	transforms: readonly Transform[];
}): BandSpreadPlan {
	const { name, axis, dim, mirror, side, stack, transforms } = args;
	const d = axis === 'x' ? 'y' : 'x';
	const [first, second] = Object.keys(SIDES[axis]);
	const oneWay = side === undefined ? undefined : SIDES[axis][side as SpreadSide];
	const split = mirror === 'split';
	const problem = (() => {
		if (args.lo !== undefined || args.hi !== undefined) {
			return `${name}: ${axis}1 and ${axis}2 are two edges on a value axis, and ${axis} is a category. Leave them out: spread="…" says how wide it is.`;
		}
		if (side !== undefined && oneWay === undefined) {
			return `${name}: side="${side}" is not a side of a band on ${axis}. It is "${first}" or "${second}".`;
		}
		if (mirror !== undefined && typeof mirror !== 'boolean' && !split) {
			return `${name}: mirror="${mirror}" is not a way to draw a violin. It is true, false with a side, or "split" for two groups back to back.`;
		}
		if (side !== undefined && split) {
			return `${name}: mirror="split" draws a group on each side, and side is one of them. Leave out side.`;
		}
		if (side !== undefined && mirror) {
			return `${name}: side draws one half and mirror both. Give one of them.`;
		}
		if (mirror === false && side === undefined) {
			return `${name}: mirror={false} does not say which half to draw. Give side="${first}" or side="${second}".`;
		}
		if (stack === true || transforms.some((t) => t.type === 'stack')) {
			return `${name}: a stack within a category's band is not drawn yet. Leave out the stack: the series overlay.`;
		}
		if (args.order != null) {
			return `${name}: order is for a path in its own order, and each category's runs along its bins.`;
		}
		if (!isBinExpression(dim)) {
			return `${name}: across a category on ${axis}, ${d} needs bins: ${d}={bin("…")}.`;
		}
		return null;
	})();
	return {
		side: split ? SPREAD_SIDE.split : (oneWay ?? SPREAD_SIDE.mirror),
		mirrored: !split && oneWay === undefined,
		problem
	};
}

/** Why an area with no category on its value axis cannot take a violin's props, or null. */
export function noBandProblem(args: {
	name: string;
	axis: 'x' | 'y';
	spread: unknown;
	mirror: unknown;
	side: unknown;
	group: unknown;
}): string | null {
	const { name, axis } = args;
	const given = (['spread', 'mirror', 'side', 'group'] as const).filter(
		(prop) => args[prop] != null && !(prop === 'group' && args.group === false)
	);
	if (given.length === 0) return null;
	return `${name}: ${given.join(' and ')} ${given.length > 1 ? 'are' : 'is'} for a category on ${axis}, and ${axis} is none.`;
}

/** The widest of a violin's values: what fills half its band. Its gaps (NaN) are none. */
export function widestOf(values: ArrayLike<number>): number {
	let widest = 0;
	for (let i = 0; i < values.length; i++) if (values[i] > widest) widest = values[i];
	return widest;
}

/**
 * The two groups a split violin draws back to back, in legend order: the first
 * towards the band's start (left, top). `ids` are the groups of the field as
 * the whole table has them, so a filter neither swaps the sides nor hides that
 * there are too many. A NULL group is one like any other, unless the mark
 * drops its rows: the field's scale lists it still, for the marks that do not.
 */
export function splitGroups(args: {
	name: string;
	ids: readonly number[];
	nullId: number | null;
	dropsNull: boolean;
}): { ids: readonly number[]; problem: string | null } {
	const { name, nullId, dropsNull } = args;
	const ids = dropsNull ? args.ids.filter((id) => id !== nullId) : args.ids;
	const problem = (() => {
		if (ids.length <= 2) return null;
		const said = `${name}: mirror="split" draws two groups back to back, and there are ${ids.length}`;
		return nullId !== null && ids.length === 3 && ids.includes(nullId)
			? `${said}, one of them the rows with none (NULL). Leave those out: nulls="drop".`
			: `${said}. Draw them side by side: group, without mirror="split".`;
	})();
	return { ids: problem ? [] : ids, problem };
}
