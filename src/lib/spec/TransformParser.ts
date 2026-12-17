/**
 * Converts TransformSpec objects from JSON specs into Transform instances
 * that marks accept in their `transforms` prop.
 */

import { sql } from '@uwdata/mosaic-sql';
import {
	filter,
	having,
	limit,
	orderby,
	topN,
	stackY,
	stackX,
	normalize,
	dodge,
	kde
} from '$lib/transforms';
import type { Transform } from '$lib/types';
import type { TransformSpec } from './types';

/**
 * Convert a raw SQL string into a Mosaic SQL expression node.
 * Uses the sql tagged template by constructing a TemplateStringsArray.
 */
function rawSql(str: string) {
	const strings = Object.assign([str], { raw: [str] }) as TemplateStringsArray;
	return sql(strings);
}

/**
 * The transforms of a spec, in order. A stack or a normalize after a JS
 * transform (kde()) runs in JS too: SQL precedes JS (TransformCompiler), and
 * the values it stacks are the JS transform's. One given `engine: 'js'` (as
 * export writes a JS normalize) stays JS.
 */
export function parseTransforms(specs: TransformSpec[]): Transform[] {
	let afterJs = false;
	return specs.map((spec) => {
		const engine = (spec as { engine?: string }).engine;
		const transform = parseTransform(spec, afterJs || engine === 'js');
		if (transform.stage === 'js') afterJs = true;
		return transform;
	});
}

function parseTransform(spec: TransformSpec, js: boolean): Transform {
	switch (spec.transform) {
		case 'filter':
			return filter(rawSql(spec.condition));
		case 'having':
			return having(rawSql(spec.condition));
		case 'limit':
			return limit(spec.value);
		case 'orderby':
			return orderby(...spec.fields.map((f) => rawSql(f)));
		case 'topN':
			return topN(spec.n, { by: spec.by, includeOthers: spec.includeOthers });
		case 'stackY':
			return js
				? stackY({ offset: spec.offset ?? undefined, engine: 'js' })
				: stackY({ offset: spec.offset ?? undefined });
		case 'stackX':
			return js
				? stackX({ offset: spec.offset ?? undefined, engine: 'js' })
				: stackX({ offset: spec.offset ?? undefined });
		case 'normalize':
			return js ? normalize({ by: spec.by, engine: 'js' }) : normalize({ by: spec.by });
		case 'dodge':
			return dodge({ bandwidth: spec.bandwidth });
		case 'kde':
			return kde({
				bandwidth: spec.bandwidth,
				stat: spec.stat,
				common: spec.common,
				boundary: spec.boundary,
				adjust: spec.adjust,
				binning: spec.binning
			});
		default:
			throw new Error(`Unknown transform type: ${(spec as TransformSpec).transform}`);
	}
}
