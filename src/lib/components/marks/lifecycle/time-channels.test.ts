import { describe, it, expect } from 'vitest';
import { tellScale } from './time-channels.svelte';
import { TimeScaleState } from '$lib/scales/TimeScaleState.svelte';

/**
 * What a mark tells its time scale about following the GPU origin, and what
 * the scale's guard makes of it: the rule the lifecycle's effect applies
 * (the effect itself does not run under vitest).
 */

const YEAR = 365 * 86400;
const T0 = Date.parse('2015-01-01T00:00:00Z');
const extent: [Date, Date] = [new Date(T0), new Date(T0 + 10 * YEAR * 1000)];

/** A scale with a derived scatter on it, its view deep and its origin stepped. */
function stepped(): TimeScaleState {
	const scale = new TimeScaleState('t', [0, 1], 'time', [1, 1e12], {}, null);
	scale.entered = true;
	scale.addDatetimeExtent(extent, 'dots', { instant: true, axis: 'x' });
	scale.setDerived('dots', 'x', true);
	scale.domain.set([10 * YEAR - 60, 10 * YEAR], { instant: true });
	scale.setGpuOrigin(scale.gpuOriginWanted());
	expect(scale.gpuOrigin).not.toBe(0);
	return scale;
}

const none = { hasResult: false, timeChannels: null, follows: () => false };

describe('a mark mounting on a scale whose origin has stepped', () => {
	it('that bins the axis and uploads exact edges leaves the origin where it is', () => {
		const scale = stepped();
		const g = scale.gpuOrigin;
		// As it mounts: no result, no extent on the scale yet.
		tellScale(scale, 'hist', 'x', { ...none, willDerive: false, binsAxis: true });
		scale.addDatetimeExtent(extent, 'hist', { instant: true, axis: 'x' });
		expect(scale.gpuOrigin).toBe(g);
		expect(scale.guardStats.resets).toBe(0);
		expect(scale.allDerived).toBe(true);

		// Its result, with the exact edges of both its channels.
		tellScale(scale, 'hist', 'x', {
			hasResult: true,
			timeChannels: ['x1', 'x2'],
			follows: () => true,
			willDerive: false,
			binsAxis: true
		});
		expect(scale.gpuOrigin).toBe(g);
		expect(scale.guardStats.resets).toBe(0);
	});

	it('that will draw derived columns on a deep scale leaves it too', () => {
		const scale = stepped();
		const g = scale.gpuOrigin;
		tellScale(scale, 'line', 'x', { ...none, willDerive: true, binsAxis: false });
		scale.addDatetimeExtent(extent, 'line', { instant: true, axis: 'x' });
		expect(scale.gpuOrigin).toBe(g);
	});

	it('that follows nothing puts the origin back to 0, as its extent is registered', () => {
		const scale = stepped();
		tellScale(scale, 'text', 'x', { ...none, willDerive: false, binsAxis: false });
		scale.addDatetimeExtent(extent, 'text', { instant: true, axis: 'x' });
		expect(scale.gpuOrigin).toBe(0);
		expect(scale.guardStats.resets).toBe(1);
	});

	it('whose claim comes after its extent is not believed: the origin went back', () => {
		const scale = stepped();
		scale.addDatetimeExtent(extent, 'hist', { instant: true, axis: 'x' });
		expect(scale.gpuOrigin).toBe(0);
		tellScale(scale, 'hist', 'x', { ...none, willDerive: false, binsAxis: true });
		// It may be drawing offsets: yes only with its result.
		expect(scale.allDerived).toBe(false);
	});
});

describe('a mark with a result', () => {
	it('follows when every time channel on the axis does, and there is one', () => {
		const scale = stepped();
		const told = (timeChannels: string[], following: string[]) => {
			tellScale(scale, 'hist', 'x', {
				hasResult: true,
				timeChannels,
				follows: (channel) => following.includes(channel),
				willDerive: false,
				binsAxis: true
			});
			return scale.allDerived;
		};
		scale.setDerived('hist', 'x', true);
		scale.addDatetimeExtent(extent, 'hist', { instant: true, axis: 'x' });
		expect(told(['x1', 'x2'], ['x1', 'x2'])).toBe(true);
		// One edge without its exact value: the mark draws an offset there.
		expect(told(['x1', 'x2'], ['x1'])).toBe(false);
		expect(scale.gpuOrigin).toBe(0);
		// The other axis's channels do not count for this one.
		expect(told(['x1', 'x2', 'y'], ['x1', 'x2'])).toBe(true);
		// No time channel on the axis at all: nothing follows.
		expect(told(['y'], ['y'])).toBe(false);
	});
});
