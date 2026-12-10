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
	scale.updateRenderState(0);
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
		// An earlier row: a new t0.
		scale.addDatetimeExtent([new Date(T0 - YEAR * 1000), new Date(T0)], 'n', { instant: true });
		expect(scale.gpuOrigin).toBe(0);
		expect(scale.gpuOriginVersion).toBe(version + 1);
	});
});
