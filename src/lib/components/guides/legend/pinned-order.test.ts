import { describe, it, expect } from 'vitest';
import { inPinnedOrder } from './pinned-order';

describe('a legend in its pinned order', () => {
	const sorted = ['0', '1–4', '11+', '5–10'];

	it('lists the pinned values in pinned order, as the bands stack', () => {
		expect(inPinnedOrder(sorted, ['0', '1–4', '5–10', '11+'])).toEqual(['0', '1–4', '5–10', '11+']);
	});

	it('lists values the pin leaves out after, in sorted order; pinned values absent are skipped', () => {
		expect(inPinnedOrder(['a', 'b', 'c', 'd'], ['c', 'z', 'a'])).toEqual(['c', 'a', 'b', 'd']);
	});

	it('matches by string form, as the dim lookup does', () => {
		expect(inPinnedOrder([1, 2, 3], ['3', '1'])).toEqual([3, 1, 2]);
	});

	it('keeps the domain as it is with no pin', () => {
		expect(inPinnedOrder(sorted, null)).toEqual(sorted);
	});
});
