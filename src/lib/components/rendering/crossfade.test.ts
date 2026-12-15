/**
 * A rebin crossfade's outgoing rows: held while the new rows fade in, then
 * out, from the share they had when it started (BaseGPURenderer).
 */

import { describe, expect, it } from 'vitest';
import { crossfadeOut } from './BaseGPURenderer.svelte';

describe('the outgoing rows of a rebin crossfade', () => {
	it('hold their share through the first half, then fade to nothing', () => {
		expect(crossfadeOut(1, 0)).toBe(1);
		expect(crossfadeOut(1, 0.5)).toBe(1);
		expect(crossfadeOut(1, 0.75)).toBeCloseTo(0.5);
		expect(crossfadeOut(1, 1)).toBe(0);
	});

	it('start from the share they had: a rebin during a crossfade does not jump', () => {
		expect(crossfadeOut(0.6, 0)).toBeCloseTo(0.6);
		expect(crossfadeOut(0.6, 1)).toBe(0);
	});

	it('never rise as the fade goes on', () => {
		let last = Infinity;
		for (let t = 0; t <= 1; t += 0.05) {
			const v = crossfadeOut(1, t);
			expect(v).toBeLessThanOrEqual(last);
			last = v;
		}
	});
});
