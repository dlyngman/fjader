import { describe, expect, it } from 'vitest';
import { bandOnly } from './TooltipManager.svelte';

describe('a grouped mark’s row, as a click reads it', () => {
	const point = { island: 'Dream', species: 'Adelie', count: 56, __bandIdX: 1, __facetId: 2 };

	it('keeps the band’s category, and nothing of the sub-band', () => {
		const config = { bandDomains: { x: ['Dream'] }, channelFields: { x: 'island' } };
		expect(bandOnly(point, config)).toEqual({ island: 'Dream', __bandIdX: 1, __facetId: 2 });
	});

	it('keeps a NULL category, which a click selects', () => {
		const config = { bandDomains: { y: [null] }, channelFields: { y: 'island' } };
		expect(bandOnly({ island: null, species: 'Adelie' }, config)).toEqual({ island: null });
	});
});
