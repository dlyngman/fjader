import { describe, expect, it } from 'vitest';
import { layerImmediates } from './layer-origins';

/** Ten years in seconds: an f32 there steps by 32 s. */
const TEN_YEARS = 315_360_000;

/** A time scale's params as the GPU reads them, counted from `origin`, over [lo, hi] seconds. */
function scale(lo: number, hi: number, origin = 0) {
	return { gpuState: { domainMin: lo - origin, domainMax: hi - origin }, gpuOriginNow: origin };
}

function chartImmediates(x: ReturnType<typeof scale>, y: ReturnType<typeof scale>) {
	const view = new Float32Array(16);
	view[0] = x.gpuState.domainMin;
	view[1] = x.gpuState.domainMax;
	view[4] = y.gpuState.domainMin;
	view[5] = y.gpuState.domainMax;
	view[8] = 0.5; // the entrance: not a scale's, kept as it is
	return view;
}

describe('layerImmediates', () => {
	const y = scale(0, 1);

	it('gives a layer that said no origins (a guide) its chart’s immediates', () => {
		const x = scale(TEN_YEARS, TEN_YEARS + 60);
		const given = chartImmediates(x, y);
		const out = new Float32Array(16);
		expect(
			layerImmediates(given, out, { originsSaid: false, originX: 5, originY: 0 }, x, y, true)
		).toBe(given);
		expect(layerImmediates(given, out, null, x, y, true)).toBe(given);
	});

	it('gives a layer at its scales’ origins the chart’s immediates', () => {
		const x = scale(TEN_YEARS, TEN_YEARS + 60, TEN_YEARS);
		const given = chartImmediates(x, y);
		const layer = { originsSaid: true, originX: TEN_YEARS, originY: 0 };
		expect(layerImmediates(given, new Float32Array(16), layer, x, y, true)).toBe(given);
	});

	it('counts the domain from the layer’s origin, exactly, though the scale’s is far', () => {
		// The last minute of ten years, the scale counted from 0: its f32 domain
		// is 32 s coarse. The layer's positions are counted from 10 s before it.
		const x = scale(TEN_YEARS + 15.25, TEN_YEARS + 75.25);
		const given = chartImmediates(x, y);
		const out = new Float32Array(16);
		const layer = { originsSaid: true, originX: TEN_YEARS - 10, originY: 0 };
		const got = layerImmediates(given, out, layer, x, y, true);
		expect(got).toBe(out);
		expect(got[0]).toBe(25.25);
		expect(got[1]).toBe(85.25);
		// The rest as given: y's params, the entrance.
		expect(got[4]).toBe(0);
		expect(got[5]).toBe(1);
		expect(got[8]).toBe(0.5);
		// From the f32 instead (an image's widened scales), the coarse start shows.
		const shifted = layerImmediates(given, new Float32Array(16), layer, x, y, false);
		expect(Math.abs(shifted[0] - 25.25)).toBeGreaterThan(1);
	});

	it('shifts each axis by its own origin', () => {
		const x = scale(100, 200, 50);
		const y2 = scale(1000, 2000, 900);
		const given = chartImmediates(x, y2);
		const layer = { originsSaid: true, originX: 60, originY: 1000 };
		const got = layerImmediates(given, new Float32Array(16), layer, x, y2, true);
		expect([got[0], got[1], got[4], got[5]]).toEqual([40, 140, 0, 1000]);
	});
});
