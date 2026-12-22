/**
 * withImplicitStack: Observable Plot's maybeStackY/maybeStackX, a stack added where marks overlap.
 */

import type { Transform } from '$lib/types';
import { stackSQL, stackX, stackY, type StackOffset } from './stack';

/**
 * Auto-inject a stack transform when the mark uses shorthand (y/x) without
 * explicit bounds (y1/y2 or x1/x2). Appends stack at end of the transforms
 * array so user transforms like topN run first, then stacking runs on the
 * filtered result.
 *
 * Mirrors Observable Plot's maybeStackY/maybeStackX: marks that specify only
 * `y` (not `y1`/`y2`) get automatic stacking. Specifying explicit bounds
 * opts out.
 *
 * Not after a kde(): density curves are compared by shape, so they overlay,
 * each from zero. `stack` is the mark's prop: `true` stacks them all the same,
 * `false` stacks nothing. A stack written in `transforms` always runs.
 *
 * Stack defaults to SQL, but appending it after a JS-stage transform (e.g.
 * topN with includeOthers) would violate "SQL must precede JS" — and
 * correctly so: stacking has to run on the JS-transformed result in that
 * case, which only JS can do. Force the JS engine when a JS transform
 * already precedes it; otherwise take the SQL default. A written stack after
 * one runs in JS too, so `[kde(), stackY()]` works as a spec's does.
 */
export function withImplicitStack(
	transforms: Transform[],
	hasExplicitBounds: boolean,
	direction: 'x' | 'y',
	stack?: boolean
): Transform[] {
	if (transforms.some((t) => t.type === 'stack')) return stackAfterJs(transforms);
	if (hasExplicitBounds || stack === false) return transforms;
	if (stack !== true && transforms.some((t) => t.type === 'kde')) return transforms;
	const needsJS = transforms.some((t) => t.stage === 'js');
	const implicitStack = needsJS
		? direction === 'y'
			? stackY({ engine: 'js' })
			: stackX({ engine: 'js' })
		: stackSQL(direction, {}, true);
	return [...transforms, implicitStack];
}

/**
 * Whether an area never stacks by itself, whatever its `stack`: it has explicit
 * edges, or no series. One rule for the mark and for export.
 */
export function areaOptsOut(area: {
	lo: unknown;
	hi: unknown;
	fill: unknown;
	by: unknown;
}): boolean {
	return area.lo !== undefined || area.hi !== undefined || (area.fill == null && area.by == null);
}

/** The transforms with a SQL stack that follows a JS transform run in JS; the same array when there is none. */
function stackAfterJs(transforms: Transform[]): Transform[] {
	const jsAt = transforms.findIndex((t) => t.stage === 'js');
	const late = (t: Transform, i: number) =>
		jsAt !== -1 && i > jsAt && t.type === 'stack' && t.stage === 'sql';
	if (!transforms.some(late)) return transforms;
	return transforms.map((t, i) => {
		if (!late(t, i)) return t;
		const spec = t.spec as { transform?: string; offset?: StackOffset } | undefined;
		const options = { offset: spec?.offset, engine: 'js' as const };
		return spec?.transform === 'stackX' ? stackX(options) : stackY(options);
	});
}
