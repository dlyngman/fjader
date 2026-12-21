import { describe, it, expect } from 'vitest';
import { AsyncCache } from './shared-resources';

describe('AsyncCache', () => {
	it('makes a key once, however many acquire it while it is made', async () => {
		const cache = new AsyncCache<object>();
		let made = 0;
		let finish!: () => void;
		const gate = new Promise<void>((resolve) => (finish = resolve));
		const make = async () => {
			made++;
			await gate;
			return { made };
		};
		const a = cache.acquire('dots-linear-linear', make);
		const b = cache.acquire('dots-linear-linear', make);
		finish();
		const [first, second] = await Promise.all([a, b]);
		expect(made).toBe(1);
		expect(second).toBe(first);
		// Kept: a later acquire makes nothing.
		expect(await cache.acquire('dots-linear-linear', make)).toBe(first);
		expect(made).toBe(1);
	});

	it('keeps nothing for a make that failed, and makes it again on the next acquire', async () => {
		const cache = new AsyncCache<string>();
		let calls = 0;
		const make = () => {
			calls++;
			if (calls === 1) throw new Error('compile failed');
			return 'pipeline';
		};
		await expect(cache.acquire('k', make)).rejects.toThrow('compile failed');
		expect(cache.get('k')).toBeUndefined();
		expect(await cache.acquire('k', make)).toBe('pipeline');
		expect(calls).toBe(2);
	});

	it('does not fill a cleared cache with a make that was in flight', async () => {
		const cache = new AsyncCache<string>();
		let finish!: () => void;
		const gate = new Promise<void>((resolve) => (finish = resolve));
		const inFlight = cache.acquire('k', async () => {
			await gate;
			return 'old device';
		});
		cache.clear();
		finish();
		expect(await inFlight).toBe('old device');
		expect(cache.get('k')).toBeUndefined();
		expect(cache.size).toBe(0);
		expect(await cache.acquire('k', () => 'new device')).toBe('new device');
	});
});
