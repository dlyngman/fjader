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
	return scale;
}

function show(scale: TimeScaleState, from: number, span: number): void {
	scale.domain.set([from, from + span], { instant: true });
}

/** How far the f32 the GPU gets for the domain's start is from the start, in px of 3408. */
function startError(scale: TimeScaleState, from: number, span: number): number {
	const exact = from - scale.gpuOriginNow;
	return (Math.abs(Math.fround(scale.gpuState.domainMin) - exact) / span) * 3408;
}

describe('a time scale’s GPU origin', () => {
	it('is 0 until moved: the GPU sees offsets from t0, as before', () => {
		const scale = tenYears();
		show(scale, 3 * YEAR, 3600);
		expect(scale.gpuOriginNow).toBe(0);
		expect(scale.gpuState.domainMin).toBe(3 * YEAR);
		expect(scale.gpuState.domainMax).toBe(3 * YEAR + 3600);
		expect(scale.gpuState.domainScale).toBeCloseTo(1 / 3600, 12);
	});

	it('taken from the query origin far from t0, puts the params near zero', () => {
		const scale = tenYears();
		const from = 10 * YEAR - 60.123;
		show(scale, from, 60);
		// One f32 from t0: the view's own start is seconds off.
		expect(startError(scale, from, 60)).toBeGreaterThan(100);

		const g = scale.queryOriginNow;
		expect(scale.setGpuOrigin(g)).toBe(true);
		expect(scale.setGpuOrigin(g)).toBe(false);
		expect(Number.isInteger(g)).toBe(true);
		expect(scale.gpuState.domainMin).toBeCloseTo(from - g, 6);
		expect(scale.gpuState.domainMax - scale.gpuState.domainMin).toBeCloseTo(60, 6);
		expect(scale.gpuState.domainScale).toBeCloseTo(1 / 60, 12);
		expect(startError(scale, from, 60)).toBeLessThan(0.01);
	});

	it('moves the target and the extent the GPU is told with it', () => {
		const scale = tenYears();
		show(scale, 9 * YEAR, 3600);
		scale.setGpuOrigin(scale.queryOriginNow);
		const g = scale.gpuOriginNow;
		const out = new Float64Array(3);
		scale.gpuTargetInto(out, 0);
		expect(out[0]).toBeCloseTo(9 * YEAR - g, 6);
		expect(out[1]).toBeCloseTo(9 * YEAR + 3600 - g, 6);
		const extent = scale.gpuExtentInto(new Float64Array(2));
		expect(extent[1] - extent[0]).toBeGreaterThanOrEqual(10 * YEAR);
		expect(extent[0]).toBeLessThanOrEqual(-g);
	});

	it('moves a running tween’s target with it: marks riding it mix toward the new params', () => {
		const scale = tenYears();
		show(scale, 9 * YEAR, 7200);
		scale.discrete(() => scale.domain.set([9 * YEAR, 9 * YEAR + 3600], { instant: true }));
		const before = scale.tween!.targetParams;
		expect(before.domainMin).toBeCloseTo(9 * YEAR, 3);

		scale.setGpuOrigin(scale.queryOriginNow);
		const g = scale.gpuOriginNow;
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

		expect(scale.setGpuOrigin(scale.queryOriginNow)).toBe(true);
		expect(scale.getTicks(8)).toEqual(ticks);
		expect(scale.getTicks(8).map(scale.tickFormat())).toEqual(labels);
		expect(scale.offsetToDate(from)!.toISOString()).toBe(date);
		expect(Array.from(scale.domain.current)).toEqual([from, from + 3600]);
		expect(scale.t0!.getTime()).toBe(T0);
	});

	it('is from t0 again when t0 moves', () => {
		const scale = tenYears();
		show(scale, 9 * YEAR, 3600);
		scale.setGpuOrigin(scale.queryOriginNow);
		expect(scale.gpuOriginNow).not.toBe(0);
		// An earlier row: a new t0. Both origins count from t0 again.
		scale.addDatetimeExtent([new Date(T0 - YEAR * 1000), new Date(T0)], 'n', { instant: true });
		expect(scale.gpuOriginNow).toBe(0);
	});

	it('keeps a held view on its instants when t0 moves, the GPU params from t0 again', () => {
		const scale = tenYears();
		const from = 9 * YEAR;
		show(scale, from, 3600);
		// A view held from outside (a selection's consumer): a new extent does
		// not reset the zoom, so nothing else rewrites the params.
		scale.setExternalDomain(from, from + 3600);
		scale.setGpuOrigin(scale.queryOriginNow);
		expect(scale.gpuOriginNow).not.toBe(0);
		const instant = scale.offsetToDate(from)!.getTime();

		// t0 a year earlier: the same instants are a year more of offsets.
		scale.addDatetimeExtent([new Date(T0 - YEAR * 1000), new Date(T0)], 'n', { instant: true });
		expect(scale.gpuOriginNow).toBe(0);
		expect(Array.from(scale.domain.current)).toEqual([from + YEAR, from + YEAR + 3600]);
		expect(Array.from(scale.domain.target)).toEqual([from + YEAR, from + YEAR + 3600]);
		expect(scale.offsetToDate(scale.domain.current[0])!.getTime()).toBe(instant);
		expect(scale.gpuState.domainMin).toBe(from + YEAR);
		expect(scale.gpuState.domainMax).toBe(from + YEAR + 3600);
		// The query origin picked afresh near the view, in the new offsets.
		expect(Math.abs(scale.queryOrigin - (from + YEAR + 1800))).toBeLessThanOrEqual(3600);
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
