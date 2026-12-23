import { describe, expect, it } from 'vitest';
import { jitterPart } from './jitter';

describe('jitterPart', () => {
	it('is a part of the band: the default, or the one given', () => {
		expect(jitterPart(true)).toBe(0.6);
		expect(jitterPart(0.3)).toBe(0.3);
		expect(jitterPart(4)).toBe(1);
	});

	it('is none for no jitter, or no number', () => {
		for (const none of [false, null, undefined, 0, -1, NaN]) expect(jitterPart(none)).toBe(0);
	});
});
