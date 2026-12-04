import { describe, it, expect } from 'vitest';
import { COLOR_SCALE_FUNCTIONS, NULL_COLOR_RANK, OTHER_COLOR_RANK } from './ColorScaleShaderLib';

/**
 * An ordinal colour scale's rank table holds a palette rank per id, -1 for a
 * category outside the scale's domain (transparent), NULL_COLOR_RANK for one
 * drawn in the null colour (the NULL category) and OTHER_COLOR_RANK for one
 * drawn in the Other colour (an Other bucket, a category a pinned domain
 * leaves out). The shader must test for both before it falls through to
 * transparent, the Other rank first since it is the lower: the CPU rank alone
 * does not show what is drawn.
 */
describe('samplePalette and the null and Other ranks', () => {
	const body =
		/fn samplePalette\([^)]*\)[^{]*\{([\s\S]*?)\n\}/.exec(COLOR_SCALE_FUNCTIONS)?.[1] ?? '';

	it('takes both colours', () => {
		expect(COLOR_SCALE_FUNCTIONS).toMatch(
			/fn samplePalette\([^)]*nullColor: vec4<f32>,\s*otherColor: vec4<f32>\s*\)/
		);
		expect(COLOR_SCALE_FUNCTIONS).toMatch(
			/fn getColorFromScale\([^)]*nullColor: vec4<f32>,\s*otherColor: vec4<f32>\s*\)/
		);
	});

	it('returns the Other colour, then the null colour, before transparent', () => {
		const other = body.indexOf('return otherColor;');
		const nullCheck = body.indexOf('return nullColor;');
		const transparent = body.indexOf('return vec4<f32>(0.0, 0.0, 0.0, 0.0);');
		expect(other).toBeGreaterThan(0);
		expect(other).toBeLessThan(nullCheck);
		expect(nullCheck).toBeLessThan(transparent);
	});

	it('separates the ranks by their thresholds', () => {
		// -1 transparent, NULL_COLOR_RANK below -1.5, OTHER_COLOR_RANK below -2.5.
		expect(NULL_COLOR_RANK).toBeLessThan(-1.5);
		expect(NULL_COLOR_RANK).toBeGreaterThan(-2.5);
		expect(OTHER_COLOR_RANK).toBeLessThan(-2.5);
		expect(body).toContain('slot < -1.5');
		expect(body).toContain('slot < -2.5');
	});
});
