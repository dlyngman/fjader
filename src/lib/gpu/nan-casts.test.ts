import { describe, it, expect } from 'vitest';
import { COLOR_SCALE_FUNCTIONS } from './ColorScaleShaderLib';
import { scaleTemplateSystem } from './ScaleTemplateSystem';
import { isNanExpr } from './NanShaderLib';

/**
 * A category value cast to u32 is tested for NaN first, by its bits: u32() of
 * a NaN is indeterminate in WGSL, and a float test of a NaN is folded away on
 * Apple GPUs. A NULL category arrives as -1 today; these hold if one arrives
 * as NaN.
 */
function body(code: string, signature: string): string {
	const start = code.indexOf(signature);
	expect(start, signature).toBeGreaterThanOrEqual(0);
	const next = code.indexOf('\nfn ', start + signature.length);
	return code.slice(start, next < 0 ? undefined : next);
}

describe('a NaN category', () => {
	it('takes the null colour before the ordinal cast', () => {
		const fn = body(COLOR_SCALE_FUNCTIONS, 'fn getColorFromScale(');
		const nan = fn.indexOf(isNanExpr('value'));
		expect(nan).toBeGreaterThanOrEqual(0);
		expect(nan).toBeLessThan(fn.indexOf('u32(value)'));
	});

	it('is placed off-screen by a band scale before the cast', () => {
		const code = (
			scaleTemplateSystem as unknown as {
				_buildImplementations(t: { x: string; y: string }): string;
			}
		)._buildImplementations({ x: 'band', y: 'linear' });
		const fn = body(code, 'fn scaleBandXFrom(');
		const nan = fn.indexOf(isNanExpr('value'));
		expect(nan).toBeGreaterThanOrEqual(0);
		expect(nan).toBeLessThan(fn.indexOf('u32(value)'));
	});
});
