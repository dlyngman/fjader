import { describe, it, expect } from 'vitest';
import { TimeScaleState } from './TimeScaleState.svelte';

/**
 * A time scale's GPU origin: the GPU's params are the domain less it, so far
 * from t0 they are numbers an f32 holds exactly enough. Nothing else knows
 * of it: t0, the domain, ticks and labels are in seconds from t0.
 */

const YEAR = 365 * 86400;
const T0 = Date.parse('2015-01-01T00:00:00Z');

function tenYears(): TimeScaleState {
	const scale = new TimeScaleState('t', [0, 1], 'time', [1, 1e12], {}, null);
	scale.entered = true;
	scale.addDatetimeExtent([new Date(T0), new Date(T0 + 10 * YEAR * 1000)], 'm', {
		instant: true
	});
	// Its one mark draws a derived column: the origin may move.
	scale.setDerived('m', undefined, true);
	return scale;
}

function show(scale: TimeScaleState, from: number, span: number): void {
	scale.domain.set([from, from + span], { instant: true });
}

/** How far the f32 the GPU gets for the domain's start is from the start, in px of 3408. */
function startError(scale: TimeScaleState, from: number, span: number): number {
	const exact = from - scale.gpuOrigin;
	return (Math.abs(Math.fround(scale.gpuState.domainMin) - exact) / span) * 3408;
}

describe('a time scale’s GPU origin', () => {
	it('is 0 until moved: the GPU sees offsets from t0, as before', () => {
		const scale = tenYears();
		show(scale, 3 * YEAR, 3600);
		expect(scale.gpuOrigin).toBe(0);
		expect(scale.gpuState.domainMin).toBe(3 * YEAR);
		expect(scale.gpuState.domainMax).toBe(3 * YEAR + 3600);
		expect(scale.gpuState.domainScale).toBeCloseTo(1 / 3600, 12);
	});

	it('is due far from the view, and taken, puts the params near zero', () => {
		const scale = tenYears();
		const from = 10 * YEAR - 60.123;
		show(scale, from, 60);
		// One f32 from t0: the view's own start is seconds off.
		expect(scale.gpuOriginDue()).toBe('hard');
		expect(startError(scale, from, 60)).toBeGreaterThan(100);

		const g = scale.gpuOriginWanted();
		expect(scale.setGpuOrigin(g)).toBe(true);
		expect(scale.setGpuOrigin(g)).toBe(false);
		expect(Number.isInteger(g)).toBe(true);
		expect(scale.gpuOriginDue()).toBe('no');
		expect(scale.gpuState.domainMin).toBeCloseTo(from - g, 6);
		expect(scale.gpuState.domainMax - scale.gpuState.domainMin).toBeCloseTo(60, 6);
		expect(scale.gpuState.domainScale).toBeCloseTo(1 / 60, 12);
		expect(startError(scale, from, 60)).toBeLessThan(0.01);
	});

	it('moves the target and the extent the GPU is told with it', () => {
		const scale = tenYears();
		show(scale, 9 * YEAR, 3600);
		scale.setGpuOrigin(scale.gpuOriginWanted());
		const g = scale.gpuOrigin;
		const out = new Float64Array(3);
		scale.gpuTargetInto(out, 0);
		expect(out[0]).toBeCloseTo(9 * YEAR - g, 6);
		expect(out[1]).toBeCloseTo(9 * YEAR + 3600 - g, 6);
		const extent = scale.gpuExtentInto(new Float64Array(2));
		expect(extent[1] - extent[0]).toBeGreaterThanOrEqual(10 * YEAR);
		expect(extent[0]).toBeLessThanOrEqual(-g);
	});

	it('under a millisecond of view, reads as due where it wants the origin it has', () => {
		// A whole-second origin up to half a second from the view: more than a
		// thousand widths of 0.3 ms. The coordinator skips such a step
		// (#stepTimeOrigins): it would end the holds for nothing every frame.
		const scale = tenYears();
		const from = 9 * YEAR + 0.4;
		show(scale, from, 0.0003);
		scale.setGpuOrigin(scale.gpuOriginWanted());
		expect(scale.gpuOriginDue()).toBe('hard');
		expect(scale.gpuOriginWanted()).toBe(scale.gpuOriginNow);
	});

	it('moves a running tween’s target with it: marks riding it mix toward the new params', () => {
		const scale = tenYears();
		show(scale, 9 * YEAR, 7200);
		scale.discrete(() => scale.domain.set([9 * YEAR, 9 * YEAR + 3600], { instant: true }));
		const before = scale.tween!.targetParams;
		expect(before.domainMin).toBeCloseTo(9 * YEAR, 3);

		scale.setGpuOrigin(scale.gpuOriginWanted());
		const g = scale.gpuOrigin;
		expect(g).not.toBe(0);
		const after = scale.tween!.targetParams;
		expect(after.domainMin).toBeCloseTo(9 * YEAR - g, 3);
		expect(after.domainMax).toBeCloseTo(9 * YEAR + 3600 - g, 3);
	});

	it('changes no tick, label or date', () => {
		const scale = tenYears();
		const from = 7 * YEAR + 1800;
		show(scale, from, 3600);
		const ticks = scale.getTicks(8);
		const labels = ticks.map(scale.tickFormat());
		const date = scale.offsetToDate(from)!.toISOString();
		const version = scale.gpuOriginVersion;

		scale.setGpuOrigin(scale.gpuOriginWanted());
		expect(scale.gpuOriginVersion).toBe(version + 1);
		expect(scale.getTicks(8)).toEqual(ticks);
		expect(scale.getTicks(8).map(scale.tickFormat())).toEqual(labels);
		expect(scale.offsetToDate(from)!.toISOString()).toBe(date);
		expect(Array.from(scale.domain.current)).toEqual([from, from + 3600]);
		expect(scale.t0!.getTime()).toBe(T0);
	});

	it('is from t0 again when t0 moves', () => {
		const scale = tenYears();
		show(scale, 9 * YEAR, 3600);
		scale.setGpuOrigin(scale.gpuOriginWanted());
		const version = scale.gpuOriginVersion;
		// An earlier row, of a mark that is derived too: a new t0.
		scale.setDerived('n', undefined, true);
		scale.addDatetimeExtent([new Date(T0 - YEAR * 1000), new Date(T0)], 'n', { instant: true });
		expect(scale.gpuOrigin).toBe(0);
		expect(scale.gpuOriginVersion).toBe(version + 1);
	});

	it('gives the GPU params from t0 again when t0 moves under a held view', () => {
		const scale = tenYears();
		const from = 9 * YEAR;
		show(scale, from, 3600);
		// A view held from outside (a selection's consumer): a new extent does
		// not reset the zoom, so nothing else rewrites the params.
		scale.setExternalDomain(from, from + 3600);
		scale.setGpuOrigin(scale.gpuOriginWanted());
		expect(scale.gpuOrigin).not.toBe(0);
		expect(scale.gpuState.domainMin).not.toBe(from);

		scale.setDerived('n', undefined, true);
		scale.addDatetimeExtent([new Date(T0 - YEAR * 1000), new Date(T0)], 'n', { instant: true });
		expect(scale.gpuOrigin).toBe(0);
		expect(Array.from(scale.domain.current)).toEqual([from, from + 3600]);
		expect(scale.gpuState.domainMin).toBe(from);
		expect(scale.gpuState.domainMax).toBe(from + 3600);
	});

	it('moves only while every mark on the scale draws a derived column', () => {
		const scale = tenYears();
		show(scale, 10 * YEAR - 60, 60);
		expect(scale.allDerived).toBe(true);
		expect(scale.gpuOriginDue()).toBe('hard');

		// A mark on offsets from t0 joins: nothing is due, and none is wanted.
		scale.addDatetimeExtent([new Date(T0), new Date(T0 + YEAR * 1000)], 'line', {
			instant: true,
			axis: 'x'
		});
		expect(scale.allDerived).toBe(false);
		expect(scale.gpuOriginDue()).toBe('no');
		expect(scale.gpuOriginWanted()).toBe(0);

		// Derived on another axis is not derived on this one.
		scale.setDerived('line', 'y', true);
		expect(scale.gpuOriginDue()).toBe('no');
		scale.setDerived('line', 'x', true);
		expect(scale.gpuOriginDue()).toBe('hard');

		// It goes: the marks left are all derived.
		scale.setDerived('line', 'x', false);
		expect(scale.gpuOriginDue()).toBe('no');
		scale.removeDatetimeExtent('line');
		expect(scale.gpuOriginDue()).toBe('hard');
	});

	it('is put back to 0 when a mark that is not derived joins, or one stops being', () => {
		const scale = tenYears();
		const from = 10 * YEAR - 60;
		show(scale, from, 60);
		scale.setGpuOrigin(scale.gpuOriginWanted());
		expect(scale.gpuOrigin).not.toBe(0);
		let version = scale.gpuOriginVersion;

		scale.addDatetimeExtent([new Date(T0), new Date(T0 + YEAR * 1000)], 'line', {
			instant: true,
			axis: 'x'
		});
		expect(scale.gpuOrigin).toBe(0);
		expect(scale.gpuOriginNow).toBe(0);
		expect(scale.gpuOriginVersion).toBe(version + 1);
		// The params are offsets from t0 again: what the new mark's are.
		expect(scale.gpuState.domainMin).toBe(from);

		scale.setDerived('line', 'x', true);
		scale.setGpuOrigin(scale.gpuOriginWanted());
		expect(scale.gpuOrigin).not.toBe(0);
		version = scale.gpuOriginVersion;
		scale.setDerived('m', undefined, false);
		expect(scale.gpuOrigin).toBe(0);
		expect(scale.gpuOriginVersion).toBe(version + 1);
	});

	it('stays where it is when a mark that claimed to be derived joins', () => {
		const scale = tenYears();
		show(scale, 10 * YEAR - 60, 60);
		scale.setGpuOrigin(scale.gpuOriginWanted());
		const g = scale.gpuOrigin;
		expect(g).not.toBe(0);

		// Mounting, nothing drawn: its extent does not put the origin back.
		scale.claimDerived('dots', 'x');
		scale.addDatetimeExtent([new Date(T0), new Date(T0 + YEAR * 1000)], 'dots', {
			instant: true,
			axis: 'x'
		});
		expect(scale.gpuOrigin).toBe(g);
		expect(scale.allDerived).toBe(true);

		// Its result has no exact values after all: said before it is drawn.
		scale.setDerived('dots', 'x', false);
		expect(scale.gpuOrigin).toBe(0);

		// A claim by a mark that already has an extent changes nothing.
		scale.claimDerived('dots', 'x');
		expect(scale.allDerived).toBe(false);
	});

	it('wants exact values only once its view has gone deep, and from then on', () => {
		const scale = tenYears();
		show(scale, 0, 10 * YEAR);
		expect(scale.exactWanted).toBe(false);
		// A month, three years in: 36 widths from t0.
		show(scale, 3 * YEAR, 30 * 86400);
		expect(scale.exactWanted).toBe(false);
		// A week there: 156 widths.
		show(scale, 3 * YEAR, 7 * 86400);
		expect(scale.exactWanted).toBe(true);
		// Back out: it stays.
		show(scale, 0, 10 * YEAR);
		expect(scale.exactWanted).toBe(true);
	});

	it('does not want them near t0 however deep', () => {
		const scale = tenYears();
		show(scale, 0, 60);
		expect(scale.exactWanted).toBe(false);
		show(scale, 3600, 60);
		expect(scale.exactWanted).toBe(false);
		show(scale, 2 * 3600, 60);
		expect(scale.exactWanted).toBe(true);
	});

	it('has nothing due with no mark at all', () => {
		const scale = new TimeScaleState('t', [0, 1], 'time', [1, 1e12], {}, null);
		expect(scale.allDerived).toBe(false);
		expect(scale.gpuOriginDue()).toBe('no');
	});
});

describe('a time scale’s query origin', () => {
	it('is 0 while the view is within 64 widths of t0', () => {
		const scale = tenYears();
		show(scale, 0, 10 * YEAR);
		expect(scale.queryOrigin).toBe(0);
		// Two months in, a day wide: 60 widths out.
		show(scale, 60 * 86400, 86400);
		expect(scale.queryOrigin).toBe(0);
	});

	it('moves near the view once it is further, to a whole second within a view of its middle', () => {
		const scale = tenYears();
		show(scale, 3 * YEAR, 3600);
		const origin = scale.queryOrigin;
		expect(origin).not.toBe(0);
		expect(Number.isInteger(origin)).toBe(true);
		expect(Math.abs(origin - (3 * YEAR + 1800))).toBeLessThanOrEqual(3600);
	});

	it('stays while the view is within 64 widths of it: a pan of a few screens queries nothing', () => {
		const scale = tenYears();
		show(scale, 3 * YEAR, 3600);
		const origin = scale.queryOrigin;
		show(scale, 3 * YEAR + 20 * 3600, 3600);
		expect(scale.queryOrigin).toBe(origin);
		// 100 screens on, it moves.
		show(scale, 3 * YEAR + 100 * 3600, 3600);
		expect(scale.queryOrigin).not.toBe(origin);
	});

	it('goes back to 0 when the view does not need it, once it has moved away from it', () => {
		const scale = tenYears();
		show(scale, 3 * YEAR, 60);
		expect(scale.queryOrigin).not.toBe(0);
		// Zoomed out to the whole: within 64 widths of the origin and of t0; kept.
		show(scale, 0, 10 * YEAR);
		expect(scale.queryOrigin).not.toBe(0);
		// A view near t0, far from it in its own widths: back to t0.
		show(scale, 86400, 3600);
		expect(scale.queryOrigin).toBe(0);
	});
});
