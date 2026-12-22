import { describe, expect, it } from 'vitest';
import { createOverridable } from './overridable.svelte';

// Vitest compiles $derived for the server, where a prop does not change under
// a channel: an override set over another prop stands in for one that has.
describe('createOverridable', () => {
	it('says what is set over the prop, and nothing while it follows it', () => {
		const channel = createOverridable<string>(() => 'price');
		expect(channel.override).toBeUndefined();
		channel.current = 'weight';
		expect(channel.override).toEqual({ value: 'weight', base: 'price' });
		channel.current = 'price';
		expect(channel.override).toBeUndefined();
		channel.current = 'weight';
		channel.reset();
		expect([channel.current, channel.override]).toEqual(['price', undefined]);
	});

	it('restores an override over the same prop, and follows a prop that changed since', () => {
		const channel = createOverridable<string>(() => 'volume');
		const overVolume = { value: 'weight', base: 'volume' };
		const overPrice = { value: 'weight', base: 'price' };
		expect([channel.valueOf(overVolume), channel.valueOf(overPrice)]).toEqual(['weight', 'volume']);

		channel.restore(overVolume);
		expect([channel.current, channel.override]).toEqual(['weight', overVolume]);
		channel.restore(overPrice);
		expect([channel.current, channel.override]).toEqual(['volume', undefined]);
		channel.current = 'date';
		channel.restore(undefined);
		expect(channel.current).toBe('volume');
	});

	it('compares props as Object.is does: NaN is unchanged', () => {
		const channel = createOverridable(() => NaN);
		channel.restore({ value: 3, base: NaN });
		expect(channel.current).toBe(3);
	});
});
