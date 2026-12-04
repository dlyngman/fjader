import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ChartReadout, READOUT_FADE_MS, READOUT_HOLD_MS } from './ChartReadout.svelte';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('ChartReadout', () => {
	it('holds a readout after its last event, fades it, then lets the spot go', () => {
		const r = new ChartReadout();
		r.show('a', 'x', '7 d');
		expect(r.holds('a', 'x')).toBe(true);
		expect(r.x.text).toBe('7 d');
		vi.advanceTimersByTime(READOUT_HOLD_MS - 1);
		expect(r.x.fading).toBe(false);
		vi.advanceTimersByTime(1);
		expect(r.x.fading).toBe(true);
		expect(r.holds('a', 'x')).toBe(true);
		vi.advanceTimersByTime(READOUT_FADE_MS);
		expect(r.holds('a', 'x')).toBe(false);
		r.destroy();
	});

	it('a gesture’s events push the hold back, with one timer', () => {
		const r = new ChartReadout();
		const set = vi.spyOn(globalThis, 'setTimeout');
		for (let i = 0; i < 10; i++) {
			r.show('a', 'x', `${i} h bins`);
			vi.advanceTimersByTime(300);
		}
		// Ten events over 3 s: held all along, the last text up.
		expect(r.x.fading).toBe(false);
		expect(r.x.text).toBe('9 h bins');
		expect(set.mock.calls.length).toBeLessThan(10);
		vi.advanceTimersByTime(READOUT_HOLD_MS + READOUT_FADE_MS);
		expect(r.holds('a', 'x')).toBe(false);
		set.mockRestore();
		r.destroy();
	});

	it('an event while it fades brings it back, held again', () => {
		const r = new ChartReadout();
		r.show('a', 'x', '1 h bins');
		vi.advanceTimersByTime(READOUT_HOLD_MS + READOUT_FADE_MS / 2);
		expect(r.x.fading).toBe(true);
		r.show('a', 'x', '2 h bins');
		expect(r.x.fading).toBe(false);
		vi.advanceTimersByTime(READOUT_FADE_MS);
		expect(r.holds('a', 'x')).toBe(true);
		vi.advanceTimersByTime(READOUT_HOLD_MS + READOUT_FADE_MS);
		expect(r.holds('a', 'x')).toBe(false);
		r.destroy();
	});

	it('x and y are independent spots, each in the cell it was asked in', () => {
		const r = new ChartReadout();
		r.show('a', 'x', '7 d');
		r.show('a', 'y', 'Δ 12');
		expect(r.holds('a', 'x') && r.holds('a', 'y')).toBe(true);
		expect(r.holds('b', 'x')).toBe(false);
		r.destroy();
	});
});

describe('a brush moved', () => {
	it('fades a readout at once, without its hold', () => {
		const r = new ChartReadout();
		r.show('a', 'x', '7 d');
		r.hush('a', 'x', true);
		expect(r.x.fading).toBe(true);
		vi.advanceTimersByTime(READOUT_FADE_MS);
		expect(r.holds('a', 'x')).toBe(false);
		r.destroy();
	});

	it('keeps the spot empty in its cell until it ends', () => {
		const r = new ChartReadout();
		r.hush('a', 'x', true);
		expect(r.hushed('a', 'x')).toBe(true);
		expect(r.hushed('b', 'x')).toBe(false);
		expect(r.hushed('a', 'y')).toBe(false);
		r.hush('b', 'x', false); // another cell's end lifts nothing here
		expect(r.hushed('a', 'x')).toBe(true);
		r.hush('a', 'x', false);
		expect(r.hushed('a', 'x')).toBe(false);
		r.destroy();
	});
});

describe('a readout placed on its axis', () => {
	it('is drawn where it was put while the axis stays, and not once it moves', () => {
		const r = new ChartReadout();
		r.show('a', 'x', '7 d', { px: 120, domain: [0, 1000] });
		expect(r.x.px).toBe(120);
		expect(r.shows('a', 'x', () => [0, 1000])).toBe(true);
		// A pan, a zoom, a linked chart's domain: gone at once.
		expect(r.shows('a', 'x', () => [10, 1010])).toBe(false);
		expect(r.shows('a', 'x', () => [0, 900])).toBe(false);
		r.destroy();
	});

	it('one at the pointer is drawn whatever the axis does', () => {
		const r = new ChartReadout();
		r.show('a', 'x', '1 h bins');
		expect(r.shows('a', 'x', () => [10, 1010])).toBe(true);
		r.destroy();
	});

	it('does not read the domain while nothing is held', () => {
		const r = new ChartReadout();
		let reads = 0;
		expect(
			r.shows('a', 'x', () => {
				reads++;
				return [0, 1];
			})
		).toBe(false);
		expect(reads).toBe(0);
		r.destroy();
	});
});
