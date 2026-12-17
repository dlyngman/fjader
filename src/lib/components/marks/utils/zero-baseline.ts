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
