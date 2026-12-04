import { describe, it, expect } from 'vitest';
import { tooltipRowColor } from './TooltipManager.svelte';

/** A colour scale with identity: ids 0 and 1 are 'a' and 'b'; null is the null colour. */
const scale = {
	identity: {},
	getColor: (value: unknown) => (value === null ? 'NULL' : `value:${String(value)}`),
	getColorById: (id: number) => `id:${id}`
};
const row = (over: Partial<Parameters<typeof tooltipRowColor>[0]>) =>
	tooltipRowColor({
		scale,
		colorId: undefined,
		colorValue: undefined,
		raw: false,
		constantColor: 'CONSTANT',
		...over
	});

describe('a tooltip swatch’s colour', () => {
	it('by the row’s id, where the colour column carries one: an Other bucket’s too', () => {
		expect(row({ colorId: 3, colorValue: 'Other' })).toBe('id:3');
	});

	it('a NULL row’s id, -1, in the null colour', () => {
		expect(row({ colorId: -1, colorValue: null })).toBe('NULL');
	});

	it('a raw row’s colour column is its value, not an id: by value', () => {
		// A resident scatter coloured by year: 2020 is a year, not id 2020.
		expect(row({ raw: true, colorId: 2020, colorValue: 2020 })).toBe('value:2020');
		expect(row({ raw: true, colorId: null, colorValue: null })).toBe('NULL');
	});

	it('a scale without identity colours by value, a NULL included', () => {
		const plain = { getColor: scale.getColor };
		expect(row({ scale: plain, colorId: 0.5, colorValue: 0.5 })).toBe('value:0.5');
		expect(row({ scale: plain, colorValue: null })).toBe('NULL');
	});

	it('no colour value: the mark’s constant colour', () => {
		expect(row({ scale: null })).toBe('CONSTANT');
		expect(row({ colorValue: undefined })).toBe('CONSTANT');
	});
});
