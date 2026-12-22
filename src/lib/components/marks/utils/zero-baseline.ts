import { isNode } from '@uwdata/mosaic-sql';

/**
 * The `zeroBaseline` of a mark drawn from a baseline (a bar, an area, a
 * histogram): 0 is in its value axis's domain where the value is an aggregate.
 *
 * By the node's `type`, not its class name: a bundler renames classes, so a
 * name that matches on the dev server does not in a production build.
 */
export function zeroBaselineFor(
	axis: 'x' | 'y',
	value: unknown
): { x?: boolean; y?: boolean } | null {
	if (!isNode(value) || value.type !== 'AGGREGATE') return null;
	return axis === 'x' ? { x: true } : { y: true };
}

/**
 * The `zeroBaseline` of a mark with a start of its own to give (`y1`, `x1`):
 * none where it gives one, as a box from its lower quartile, which has no
 * business with 0. A constant start is in the domain anyway (constantEnds).
 */
export function zeroBaselineFrom(
	axis: 'x' | 'y',
	start: unknown,
	value: unknown
): { x?: boolean; y?: boolean } | null {
	return start === undefined ? zeroBaselineFor(axis, value) : null;
}
