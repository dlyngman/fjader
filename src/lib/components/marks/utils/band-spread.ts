import { identityKeyFor } from '$lib/query-engine/identity-key';
import { isBinExpression } from '$lib/sql/bin';
import type { Transform } from '$lib/types';

/** The side of its band a violin is drawn on: across an x band, or across a y one. */
export type SpreadSide = 'left' | 'right' | 'top' | 'bottom';

/** An area spread across the bands of its value axis, worked out from its props. */
export interface BandSpreadPlan {
	/** Which way its bottom and top edges go from the middle of the band (SpreadScaleState.setSides). */
	sides: { bottom: number; top: number };
	/** Both edges are curves: a mirrored violin, outlined on each. */
	mirrored: boolean;
	/** Why it cannot be drawn as asked, for reportPropProblem. */
	problem: string | null;
}

const SIDES: Record<'x' | 'y', Partial<Record<SpreadSide, number>>> = {
	x: { left: -1, right: 1 },
	// Screen y runs down.
	y: { top: -1, bottom: 1 }
};

/**
 * What an area with a category on its value axis `axis` draws: a violin, a
 * curve for each category, mirrored about the middle of its band, or on one
 * `side` of it. `lo` and `hi` are the explicit edges, `dim` the other axis.
 */
export function bandSpreadPlan(args: {
	name: string;
	axis: 'x' | 'y';
	dim: unknown;
	lo: unknown;
	hi: unknown;
	mirror: boolean | undefined;
	side: string | undefined;
	stack: boolean | undefined;
	order: unknown;
	transforms: readonly Transform[];
}): BandSpreadPlan {
	const { name, axis, dim, mirror, side, stack, transforms } = args;
	const d = axis === 'x' ? 'y' : 'x';
	const [first, second] = Object.keys(SIDES[axis]);
	const factor = side === undefined ? undefined : SIDES[axis][side as SpreadSide];
	const problem = (() => {
		if (args.lo !== undefined || args.hi !== undefined) {
			return `${name}: ${axis}1 and ${axis}2 are two edges on a value axis, and ${axis} is a category. Leave them out: spread="…" says how wide it is.`;
		}
		if (side !== undefined && factor === undefined) {
			return `${name}: side="${side}" is not a side of a band on ${axis}. It is "${first}" or "${second}".`;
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
		sides: factor === undefined ? { bottom: -1, top: 1 } : { bottom: 0, top: factor },
		mirrored: factor === undefined,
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
}): string | null {
	const { name, axis } = args;
	const given = (['spread', 'mirror', 'side'] as const).filter((prop) => args[prop] != null);
	if (given.length === 0) return null;
	return `${name}: ${given.join(' and ')} ${given.length > 1 ? 'are' : 'is'} for a category on ${axis}, and ${axis} is none.`;
}

/** The widest of a violin's values: what fills half its band. Its gaps (NaN) are none. */
export function widestOf(values: ArrayLike<number>): number {
	let widest = 0;
	for (let i = 0; i < values.length; i++) if (values[i] > widest) widest = values[i];
	return widest;
}

/** Whether a violin's series is the field of its band: a curve a band, not several over each other. */
export function oneCurve(band: unknown, series: unknown): boolean {
	const key = identityKeyFor(band)?.key;
	return key != null && key === identityKeyFor(series)?.key;
}
