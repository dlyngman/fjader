/**
 * A continuous axis's pinned domain (ChartContainer xDomain / yDomain): its
 * ends replace the data's in the extent, so the domain, the zoom and pan
 * limits and a reset all follow them; an end left null stays the data's.
 */
import { describe, it, expect, vi } from 'vitest';
import { scaleLinear } from 'd3-scale';
import { LinearScaleState, DEFAULT_PAN_LIMIT, DEFAULT_ZOOM_LIMIT } from './LinearScaleState.svelte';
import { LogScaleState } from './LogScaleState.svelte';
import { TimeScaleState } from './TimeScaleState.svelte';

/** A scale with data [13, 87] on it, entered, so a reset lands where it aims. */
function withData<T extends LinearScaleState>(scale: T, data: [number, number] = [13, 87]): T {
	scale.entered = true;
	scale.addMark(data, 'mark-1', { instant: true });
	return scale;
}

const niced = (lo: number, hi: number) =>
	scaleLinear().domain([lo, hi]).nice(5).domain() as [number, number];

describe('a pinned domain', () => {
	it('replaces both ends of the data extent, exactly', () => {
		const s = withData(new LinearScaleState('y'));
		s.setPinnedDomain([0, 1]);
		expect(s.effectiveExtent).toEqual([0, 1]);
		s.resetZoom(true);
		expect(s.domain.target).toEqual([0, 1]);
		expect(s.fullyPinned).toBe(true);
	});

	it('leaves a null end to the data, nice-rounded as before', () => {
		const s = withData(new LinearScaleState('y'));
		s.setPinnedDomain([0, null]);
		expect(s.effectiveExtent).toEqual([0, niced(13, 87)[1]]);
		expect(s.fullyPinned).toBe(false);

		s.setPinnedDomain([null, 50]);
		expect(s.effectiveExtent).toEqual([niced(13, 87)[0], 50]);
	});

	it('follows new data at a free end, and holds the pinned one', () => {
		const s = withData(new LinearScaleState('y'));
		s.setPinnedDomain([0, null]);
		s.addMark([13, 430], 'mark-1', { instant: true });
		expect(s.effectiveExtent).toEqual([0, niced(13, 430)[1]]);
	});

	it('sets the zoom and pan limits from the pinned range', () => {
		const s = withData(new LinearScaleState('y'));
		s.setPinnedDomain([0, 200]);
		expect(s.domainLimits.min).toBe(0 - DEFAULT_PAN_LIMIT * 200);
		expect(s.domainLimits.max).toBe(200 + DEFAULT_PAN_LIMIT * 200);
		expect(s.domainLimits.minWidth).toBe(200 / DEFAULT_ZOOM_LIMIT);
	});

	it('is where a reset returns after a zoom', () => {
		const s = withData(new LinearScaleState('y'));
		s.setPinnedDomain([0, 100]);
		s.domain.set([40, 60], { instant: true });
		s.resetZoom(true);
		expect(s.domain.target).toEqual([0, 100]);
	});

	it('unset (null or [null, null]), gives the axis back to the data', () => {
		const s = withData(new LinearScaleState('y'));
		const data = s.effectiveExtent;
		s.setPinnedDomain([0, 1]);
		s.setPinnedDomain(null);
		expect(s.effectiveExtent).toEqual(data);
		s.setPinnedDomain([0, 1]);
		s.setPinnedDomain([null, null]);
		expect(s.effectiveExtent).toEqual(data);
	});

	it('the same ends again change nothing (a new array each render)', () => {
		const s = withData(new LinearScaleState('y'));
		s.setPinnedDomain([0, 100]);
		s.domain.set([40, 60], { instant: true });
		s.setPinnedDomain([0, 100]);
		expect(s.domain.target).toEqual([40, 60]);
	});

	it('an empty range with the data falls back to the data, with a warning', () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const s = withData(new LinearScaleState('y'), [-50, -10]);
		s.setPinnedDomain([0, null]);
		expect(s.effectiveExtent).toEqual(niced(-50, -10));
		expect(warn).toHaveBeenCalled();
		warn.mockRestore();
	});

	it('ignores an end that is not a finite number', () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const s = withData(new LinearScaleState('y'));
		s.setPinnedDomain([Number.NaN, 100]);
		expect(s.effectiveExtent).toEqual([niced(13, 87)[0], 100]);
		expect(s.fullyPinned).toBe(false);
		warn.mockRestore();
	});
});

describe('a pinned domain on a log axis', () => {
	it('ignores an end that is not positive', () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const s = withData(new LogScaleState('y'), [3, 870]);
		const data = s.effectiveExtent;
		s.setPinnedDomain([0, 1000]);
		expect(s.effectiveExtent).toEqual([data[0], 1000]);
		expect(warn).toHaveBeenCalled();
		warn.mockRestore();
	});

	it('takes positive ends', () => {
		const s = withData(new LogScaleState('y'), [3, 870]);
		s.setPinnedDomain([1, 1000]);
		expect(s.effectiveExtent).toEqual([1, 1000]);
	});
});

describe('a pinned domain on a time axis', () => {
	function timeScale() {
		const s = new TimeScaleState('t', [0, 1], 'time', [10, 100], {}, null);
		s.entered = true;
		return s;
	}

	it('takes dates, ISO strings and epoch ms, as offsets from the origin', () => {
		const s = timeScale();
		s.addDatetimeExtent([new Date('2023-03-10'), new Date('2024-08-20')], 'mark-1', {
			instant: true
		});
		const from = new Date('2022-01-01');
		const to = new Date('2025-01-01');
		for (const domain of [
			[from, to],
			['2022-01-01', '2025-01-01'],
			[from.getTime(), to.getTime()]
		] as const) {
			s.setPinnedDomain(domain);
			const [lo, hi] = s.effectiveExtent;
			expect(s.offsetToDate(lo)!.getTime()).toBe(from.getTime());
			expect(s.offsetToDate(hi)!.getTime()).toBe(to.getTime());
			s.setPinnedDomain(null);
		}
	});

	it('applies once the data gives an origin, and follows it when it moves', () => {
		const s = timeScale();
		const from = new Date('2022-01-01');
		s.setPinnedDomain([from, null]);
		s.addDatetimeExtent([new Date('2023-03-10'), new Date('2024-08-20')], 'mark-1', {
			instant: true
		});
		expect(s.offsetToDate(s.effectiveExtent[0])!.getTime()).toBe(from.getTime());
		// An earlier mark moves the origin: the pinned date stays the same date.
		s.addDatetimeExtent([new Date('2022-06-01'), new Date('2023-01-01')], 'mark-2', {
			instant: true
		});
		expect(s.offsetToDate(s.effectiveExtent[0])!.getTime()).toBe(from.getTime());
	});
});
