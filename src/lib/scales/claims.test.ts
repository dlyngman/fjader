import { describe, it, expect, vi } from 'vitest';
import { LinearScaleState, DEFAULT_PAN_LIMIT, DEFAULT_ZOOM_LIMIT } from './LinearScaleState.svelte';
import { TimeScaleState } from './TimeScaleState.svelte';
import { HoverPoint } from './HoverPoint.svelte';

/** Charts a, b and c sharing one axis scale, each asking its own of it. */
function shared(): LinearScaleState {
	const s = new LinearScaleState('x');
	s.addMark([10, 90], 'mark-1', { instant: true });
	s.entered = true;
	return s;
}

describe('the limits of a shared scale', () => {
	const limits = (s: LinearScaleState) => [s.zoomLimits.min, s.zoomLimits.max, s.disableZoom];
	const NONE = [DEFAULT_ZOOM_LIMIT, DEFAULT_PAN_LIMIT, false];

	it('are the tightest any chart asks for, whoever asked last', () => {
		for (const order of [
			[5, 50],
			[50, 5]
		]) {
			const s = shared();
			order.forEach((n, i) => s.claim(`c${i}:x`, { zoomLimit: n, panLimit: n / 5 }));
			expect(limits(s)).toEqual([5, 1, false]);
		}
	});

	it('go with the chart that asked, to what the others ask for', () => {
		const s = shared();
		s.claim('a:x', { zoomLimit: 50 });
		s.claim('b:x', { zoomLimit: 5, panLimit: 1, disableZoom: true });
		expect(limits(s)).toEqual([5, 1, true]);
		s.claim('b:x', null);
		expect(limits(s)).toEqual([50, DEFAULT_PAN_LIMIT, false]);
		s.claim('a:x', {});
		expect(limits(s)).toEqual(NONE);
	});

	it('can be looser than the default: a chart that names none asks for nothing', () => {
		const s = shared();
		s.claim('a:x', { zoomLimit: 10_000 });
		s.claim('b:x', { disableZoom: false });
		expect(limits(s)).toEqual([10_000, DEFAULT_PAN_LIMIT, false]);
	});

	it('leave a scale made without zoom without it', () => {
		const s = new LinearScaleState('x', [0, 1], 'linear', undefined, { disableZoom: true });
		s.claim('a:x', { disableZoom: true });
		s.claim('a:x', null);
		expect(s.disableZoom).toBe(true);
	});

	it('bound a zoom as they are combined', () => {
		const s = shared();
		s.claim('a:x', { zoomLimit: 50 });
		s.claim('b:x', { zoomLimit: 5 });
		s.accumulateZoom(0.5, 1e6);
		s._applyInput();
		const [lo, hi] = s.domain.target;
		const [from, to] = s.effectiveExtent;
		expect((to - from) / (hi - lo)).toBeCloseTo(5, 6);
	});
});

describe('the pinned ends of a shared scale', () => {
	const pinned = (...ranges: ([unknown, unknown] | null)[]) => {
		const s = shared();
		ranges.forEach((r, i) => s.claim(`c${i}:x`, { pinned: r }));
		return s;
	};

	it('are the widest range, in any order', () => {
		expect(pinned([0, 50], [20, 80]).effectiveExtent).toEqual([0, 80]);
		expect(pinned([20, 80], [0, 50]).effectiveExtent).toEqual([0, 80]);
		expect(pinned([20, 80], [30, 40], null).effectiveExtent).toEqual([20, 80]);
	});

	it('are each the end of the chart that pins it, where the other leaves it open', () => {
		expect(pinned([0, null], [null, 200]).effectiveExtent).toEqual([0, 200]);
		expect(pinned([0, null], [20, 80]).effectiveExtent).toEqual([0, 80]);
	});

	it('go with the chart, back to the others’ or the data', () => {
		const data = shared().effectiveExtent;
		const s = pinned([0, 50], [20, 80]);
		s.claim('c0:x', null);
		expect(s.effectiveExtent).toEqual([20, 80]);
		s.claim('c1:x', { pinned: [null, null] });
		expect(s.effectiveExtent).toEqual(data);
	});

	it('are compared as dates on a time axis, however each is written', () => {
		const s = new TimeScaleState('t', [0, 1], 'time', [1, 1e12], {}, null);
		s.addDatetimeExtent([new Date(Date.UTC(2024, 0, 1)), new Date(Date.UTC(2024, 11, 31))], 'm', {
			instant: true
		});
		s.claim('a:x', { pinned: ['2023-06-01', new Date(Date.UTC(2024, 5, 1))] });
		s.claim('b:x', { pinned: [Date.UTC(2023, 0, 1), '2025-01-01'] });
		const [lo, hi] = s.effectiveExtent.map((v) => s.offsetToDate(v)!.toISOString().slice(0, 10));
		expect([lo, hi]).toEqual(['2023-01-01', '2025-01-01']);
	});

	it('that are no place on the axis give way to one that is', () => {
		// The first is refused, with a warning, while it is the only one.
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		expect(pinned([NaN, 50], [20, 80]).effectiveExtent).toEqual([20, 80]);
		expect(pinned([20, 80], [NaN, 50]).effectiveExtent).toEqual([20, 80]);
		for (const infinite of [
			[-Infinity, 50],
			[30, Infinity]
		] as [number, number][]) {
			expect(pinned(infinite, [20, 80]).effectiveExtent).toEqual([20, 80]);
			expect(pinned([20, 80], infinite).effectiveExtent).toEqual([20, 80]);
		}
		warn.mockRestore();
	});
});

describe('the hover point of a shared scale', () => {
	it('is any chart’s to take over, and only the last one’s to clear', () => {
		const h = new HoverPoint();
		h.set('a', 1);
		h.set('b', 2);
		expect(h.value).toBe(2);
		h.clear('a');
		expect(h.value).toBe(2);
		h.clear('b');
		expect(h.value).toBe(null);
		h.set('a', 0);
		expect(h.value).toBe(0);
	});
});
