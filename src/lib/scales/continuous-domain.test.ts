/**
 * A continuous axis's extent as layers (ContinuousDomain): per source a data
 * extent and a fit that shadows it, their union niced, the pins on top; and
 * the scales that resolve through it (linear, log, time).
 */
import { describe, it, expect } from 'vitest';
import { scaleLinear } from 'd3-scale';
import { ContinuousDomain, applyPins, fitHolds } from './ContinuousDomain';
import { LinearScaleState } from './LinearScaleState.svelte';
import { LogScaleState } from './LogScaleState.svelte';
import { TimeScaleState } from './TimeScaleState.svelte';

const niced = (lo: number, hi: number) =>
	scaleLinear().domain([lo, hi]).nice(5).domain() as [number, number];

function model(sanitize?: (v: number) => number) {
	return new ContinuousDomain({
		sanitize,
		nice: (lo, hi, out) => {
			out[0] = lo;
			out[1] = hi;
		}
	});
}

function resolved(m: ContinuousDomain): number[] | null {
	const out = new Float64Array(2);
	return m.resolve(out) ? Array.from(out) : null;
}

describe('ContinuousDomain', () => {
	it('is the union of the sources, ends in either order', () => {
		const m = model();
		m.setData('a', 10, 0);
		m.setData('b', 5, 20);
		expect(resolved(m)).toEqual([0, 20]);
		expect(m.size).toBe(2);
	});

	it('has nothing to resolve without a source, and leaves out alone', () => {
		const m = model();
		const out = new Float64Array([3, 4]);
		expect(m.resolve(out)).toBe(false);
		expect(Array.from(out)).toEqual([3, 4]);
	});

	it("a source's fit shadows its data, whichever is written last", () => {
		const m = model();
		m.setData('a', 0, 100);
		m.setData('b', 40, 50);
		m.setFit('a', 45, 48);
		expect(resolved(m)).toEqual([40, 50]);
		m.setData('a', 0, 500);
		expect(resolved(m)).toEqual([40, 50]);
	});

	it('clearing the fit returns to the data written meanwhile', () => {
		const m = model();
		m.setData('a', 0, 100);
		m.setFit('a', 45, 48);
		m.setData('a', 0, 500);
		expect(m.clearFit('a')).toBe(true);
		expect(m.clearFit('a')).toBe(false);
		expect(resolved(m)).toEqual([0, 500]);
	});

	it('a fit without data counts as a source', () => {
		const m = model();
		m.setFit('a', 1, 2);
		expect(m.size).toBe(1);
		expect(resolved(m)).toEqual([1, 2]);
	});

	it('removing a source drops both layers', () => {
		const m = model();
		m.setData('a', 0, 100);
		m.setFit('a', 45, 48);
		m.setData('b', 40, 50);
		expect(m.remove('a')).toBe(true);
		expect(m.hasFit('a')).toBe(false);
		expect(resolved(m)).toEqual([40, 50]);
		expect(m.remove('a')).toBe(false);
	});

	it('sanitizes fits as it does data', () => {
		const m = model((v) => Math.max(v, 1e-10));
		m.setFit('a', 0, 10);
		expect(resolved(m)).toEqual([1e-10, 10]);
	});
});

describe('applyPins', () => {
	const out = new Float64Array(2);

	it('puts a pinned end in place of the extent', () => {
		expect(applyPins([10, 90], 0, null, out)).toBe(true);
		expect(Array.from(out)).toEqual([0, 90]);
	});

	it('refuses pins that leave no range', () => {
		expect(applyPins([-50, -10], 0, null, out)).toBe(false);
	});
});

/** A scale with data on it, entered and ready, so a reset lands where it aims when instant. */
function linear(data: [number, number] = [13, 87]) {
	const s = new LinearScaleState('y');
	s.entered = true;
	s.addMark(data, 'mark-1', { instant: true });
	s.setReady();
	return s;
}

describe('a linear scale through its layers', () => {
	it('a filter round trip returns to the load target', () => {
		const s = linear([13, 870]);
		const load = s.domain.target;
		s.addMark([13, 120], 'mark-1', { instant: true });
		expect(s.domain.target).toEqual(niced(13, 120));
		s.addMark([13, 870], 'mark-1', { instant: true });
		expect(s.domain.target).toEqual(load);
	});

	it('a fit narrows the axis (not rounded), and its release returns it to the data', () => {
		const s = linear([0, 870]);
		s.setFit([210, 290], 'mark-1', { instant: true });
		expect(s.effectiveExtent).toEqual([210, 290]);
		expect(s.domain.target).toEqual([210, 290]);
		s.clearFit('mark-1');
		expect(s.effectiveExtent).toEqual(niced(0, 870));
	});

	it("a data write under a fit waits behind it (a rebin's result)", () => {
		const s = linear([0, 870]);
		s.setFit([200, 300], 'mark-1', { instant: true });
		s.addMark([0, 5000], 'mark-1', { instant: true });
		expect(s.effectiveExtent).toEqual([200, 300]);
		s.clearFit('mark-1');
		expect(s.effectiveExtent).toEqual(niced(0, 5000));
	});

	it("another mark's data still joins a fitted axis", () => {
		const s = linear([0, 870]);
		s.setFit([200, 300], 'mark-1', { instant: true });
		s.addMark([250, 410], 'mark-2', { instant: true });
		// Not rounded either while a fit is in the union.
		expect(s.effectiveExtent).toEqual([200, 410]);
	});

	it('removing the mark takes its fit along', () => {
		const s = linear([0, 870]);
		s.addMark([0, 50], 'mark-2', { instant: true });
		s.setFit([200, 300], 'mark-1', { instant: true });
		s.removeMark('mark-1');
		expect(s.effectiveExtent).toEqual(niced(0, 50));
		expect(s.hasDomain).toBe(true);
	});

	it("a fit's jump to a domain that does not overlap springs", () => {
		const s = linear([0, 100]);
		s.setFit([1000, 2000], 'mark-1');
		expect(s.domain.target).toEqual([1000, 2000]);
		expect(Array.from(s.domain.current)).toEqual([0, 100]);
	});

	it('after a fit, a data change that does not overlap snaps again (not sticky)', () => {
		const s = linear([0, 100]);
		s.setFit([20, 40], 'mark-1', { instant: true });
		s.clearFit('mark-1');
		s.removeMark('mark-1');
		s.addMark([5000, 6000], 'mark-2');
		expect(Array.from(s.domain.current)).toEqual([5000, 6000]);
	});

	it('a scale made after its chart entered takes its first extent at once', () => {
		// A column switch on a chart that has drawn: the new column's scale is
		// marked entered as it is swapped in, before its extent arrives. Its
		// constructor's [0, 100] is a placeholder, never a place to travel from.
		for (const [ready, extent] of [
			[false, [0, 1]],
			[true, [-6000, 6000]],
			[true, [0, 200]]
		] as const) {
			const s = new LinearScaleState('x');
			s.entered = true;
			if (ready) s.setReady();
			s.addMark([extent[0], extent[1]], 'mark-1');
			expect(Array.from(s.domain.current)).toEqual(s.domain.target);
		}
	});

	it('after its first extent, a later one on an entered scale springs as before', () => {
		const s = new LinearScaleState('x');
		s.entered = true;
		s.setReady();
		s.addMark([0, 1], 'mark-1');
		const first = Array.from(s.domain.current);
		s.addMark([0, 5], 'mark-2');
		expect(s.domain.target).toEqual(niced(0, 5));
		expect(Array.from(s.domain.current)).toEqual(first);
	});

	it('zoom depth is measured against the pinned extent the limits use', () => {
		const s = linear([0, 100]);
		s.setPinnedDomain([0, 1000]);
		s.resetZoom(true);
		s.setZoomLimit(100);
		s.accumulateZoom(0.5, 1e6);
		s._applyInput();
		const [lo, hi] = s.domain.target;
		expect(hi - lo).toBeCloseTo(1000 / 100, 9);
	});
});

describe('a log scale through its layers', () => {
	function log(data: [number, number]) {
		const s = new LogScaleState('y');
		s.entered = true;
		s.addMark(data, 'mark-1', { instant: true });
		return s;
	}

	it('rounds the data to powers of ten', () => {
		expect(log([3, 870]).effectiveExtent).toEqual([1, 1000]);
	});

	it('a pin does not stay in the extent after it is unset', () => {
		const s = log([3, 870]);
		s.setPinnedDomain([0.5, null]);
		expect(s.effectiveExtent).toEqual([0.5, 1000]);
		// A data change while pinned rounded the pinned range and kept it as the data's.
		s.addMark([3, 880], 'mark-1', { instant: true });
		s.setPinnedDomain(null);
		expect(s.effectiveExtent).toEqual([1, 1000]);
	});

	it("a fit's zero baseline is clamped like data", () => {
		const s = log([3, 870]);
		s.setFit([0, 50], 'mark-1', { instant: true });
		const [lo, hi] = s.effectiveExtent;
		expect(lo).toBeGreaterThan(0);
		expect(hi).toBe(100);
	});
});

describe('a time scale through its layers', () => {
	function time() {
		const s = new TimeScaleState('t', [0, 1], 'time', [10, 100], {}, null);
		s.entered = true;
		return s;
	}
	const day = 86_400;

	it('a fit in offsets narrows the axis and does not move t0', () => {
		const s = time();
		s.addDatetimeExtent([new Date('2024-01-01'), new Date('2024-12-31')], 'mark-1', {
			instant: true
		});
		const t0 = s.t0!.getTime();
		s.setFit([30 * day, 60 * day], 'mark-1', { instant: true });
		expect(s.t0!.getTime()).toBe(t0);
		const [lo, hi] = s.effectiveExtent;
		// Rounded out to the weeks its ticks are on.
		expect(lo).toBeGreaterThan(23 * day);
		expect(hi).toBeLessThan(67 * day);
		s.clearFit('mark-1');
		expect(s.offsetToDate(s.effectiveExtent[1])!.getTime()).toBeGreaterThanOrEqual(
			new Date('2024-12-31').getTime()
		);
	});

	it('a fit before there is an origin is ignored', () => {
		const s = time();
		s.setFit([0, 10], 'mark-1', { instant: true });
		expect(s.hasDomain).toBe(false);
	});

	it("a departed mark's range leaves the domain (t0 stays)", () => {
		const s = time();
		s.addDatetimeExtent([new Date('2024-01-01'), new Date('2024-02-01')], 'mark-1', {
			instant: true
		});
		s.addDatetimeExtent([new Date('2024-01-01'), new Date('2030-01-01')], 'mark-2', {
			instant: true
		});
		const t0 = s.t0!.getTime();
		s.removeMark('mark-2');
		expect(s.t0!.getTime()).toBe(t0);
		expect(s.offsetToDate(s.effectiveExtent[1])!.getTime()).toBeLessThan(
			new Date('2025-01-01').getTime()
		);
	});

	it('takes a data extent in offsets without moving t0', () => {
		const s = time();
		s.addDatetimeExtent([new Date('2024-01-01'), new Date('2024-02-01')], 'mark-1', {
			instant: true
		});
		const t0 = s.t0!.getTime();
		s.addMark([-400 * day, 10 * day], 'mark-2', { instant: true });
		expect(s.t0!.getTime()).toBe(t0);
		expect(s.offsetToDate(s.effectiveExtent[0])!.getTime()).toBeLessThan(
			new Date('2023-01-01').getTime()
		);
	});
});

describe('a fitted axis is not rounded', () => {
	it('the model asks for rounding only while no fit is in the union', () => {
		const calls: boolean[] = [];
		const m = new ContinuousDomain({
			nice: (lo, hi, out, round) => {
				calls.push(round);
				out[0] = lo;
				out[1] = hi;
			}
		});
		m.setData('a', 0, 7);
		resolved(m);
		m.setFit('a', 0, 7.35);
		resolved(m);
		m.clearFit('a');
		resolved(m);
		expect(calls).toEqual([true, false, true]);
	});

	it('a linear scale: data rounded to nice ends, a fit taken as it is', () => {
		const s = linear([0, 6.6]);
		expect(s.effectiveExtent).toEqual(niced(0, 6.6));
		s.setFit([0, 7.35], 'mark-1', { instant: true });
		expect(s.effectiveExtent).toEqual([0, 7.35]);
	});
});

describe('fitHolds: a small correction leaves the axis where it is', () => {
	it('inside the target and filling 85 % of it: holds', () => {
		expect(fitHolds([0, 95.55], [0, 99.75])).toBe(true);
		expect(fitHolds([0, 85], [0, 99.75])).toBe(true);
	});

	it('outgrowing the target, or shrinking well inside it (a change of unit): moves', () => {
		expect(fitHolds([0, 104], [0, 99.75])).toBe(false);
		expect(fitHolds([0, 26.25], [0, 99.75])).toBe(false);
	});

	it('a signed fit must sit inside at both ends', () => {
		expect(fitHolds([-45, 65], [-50, 70])).toBe(true);
		expect(fitHolds([-55, 65], [-50, 70])).toBe(false);
	});

	it('no target width: moves', () => {
		expect(fitHolds([0, 1], [0, 0])).toBe(false);
	});
});

describe('a held fit on a shared axis', () => {
	it('every mark’s fit is stored though the axis holds: no stale fit narrows it later', () => {
		const s = linear([0, 870]);
		s.setFit([0, 1000], 'mark-1', { instant: true });
		s.setFit([0, 200], 'mark-b', { instant: true });
		expect(s.effectiveExtent).toEqual([0, 1000]);
		// B grows inside the axis: a small correction, the axis holds.
		s.setFit([0, 945], 'mark-b', { instant: true });
		expect(s.effectiveExtent).toEqual([0, 1000]);
		// A drops: the union is of B's current fit, [0, 945], not its old
		// [0, 200], which narrowed the axis to [0, 315] and clipped B. Inside the
		// axis and filling it, the union holds.
		s.setFit([0, 315], 'mark-1', { instant: true });
		expect(s.effectiveExtent).toEqual([0, 1000]);
		// B shrinks well inside: the axis follows the union of both current fits.
		s.setFit([0, 400], 'mark-b', { instant: true });
		expect(s.effectiveExtent).toEqual([0, 400]);
	});

	it('a fit that outgrows the axis, or shrinks well inside it, moves it', () => {
		const s = linear([0, 870]);
		s.setFit([0, 1000], 'mark-1', { instant: true });
		s.setFit([0, 1100], 'mark-1', { instant: true });
		expect(s.effectiveExtent).toEqual([0, 1100]);
		s.setFit([0, 300], 'mark-1', { instant: true });
		expect(s.effectiveExtent).toEqual([0, 300]);
	});
});
