import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	imageRect,
	widenScales,
	reachMargins,
	dataBox,
	IMAGE_PAD_PX,
	isTranslation,
	imageMap,
	imageCovers,
	imageHolds,
	isCompatible,
	imageStretch,
	marginHalfUsed,
	renewalDue,
	imageParams,
	IMAGE_COMPOSITE_WGSL,
	IMAGE_MARGIN,
	type DataBox,
	type Margins
} from './pan-image';

/**
 * The pan image's arithmetic: its size, the widened scales it is drawn with,
 * the map from plot pixels to its texels a pan frame samples through, and
 * the tests the coordinator decides by. The composite's WGSL is the map
 * again, per fragment: validated by naga where it is installed.
 */

/** Immediates for a linear x over [x0, x1] and y over [y0, y1]: p1, p2, p3, p4 each. */
const scales = (x0: number, x1: number, y0: number, y1: number, p4 = 0) =>
	Float32Array.of(x0, x1, 1 / (x1 - x0), p4, y0, y1, 1 / (y1 - y0), p4, 1, 1, 1, 0, 0, 0, 0, 0);

/** Where the plot draws a value, device px: x from the left, y from the top (the scales' code). */
const plotX = (s: Float32Array, u: number, w: number) => (u - s[0]) * s[2] * w;
const plotY = (s: Float32Array, u: number, h: number) => h - (u - s[4]) * s[6] * h;

describe('an image', () => {
	it('is the plot and its margins, in whole pixels, the right and bottom taking the rounding', () => {
		const r = imageRect(1600.4, 1000, { left: 400, right: 400, top: 250, bottom: 0 });
		expect(r.texW).toBe(2401);
		expect(r.left).toBe(400);
		expect(r.right).toBeCloseTo(400.6, 9);
		expect(r.texH).toBe(1250);
		expect(r.bottom).toBe(0);
	});

	it('draws each value where the plot does, the margin beside it, with the widened scales', () => {
		const now = scales(10, 20, 35, 65);
		const rect = imageRect(1600, 1000, { left: 400, right: 300, top: 250, bottom: 100 });
		const image = widenScales(new Float32Array(16), now, rect);
		// The same pixels a unit.
		expect(image[2] * rect.texW).toBeCloseTo(now[2] * rect.w, 3);
		for (const [u, v] of [
			[10, 35],
			[12.5, 50],
			[20, 65],
			[8, 30] // in the margin
		]) {
			expect(plotX(image, u, rect.texW)).toBeCloseTo(rect.left + plotX(now, u, rect.w), 2);
			expect(plotY(image, v, rect.texH)).toBeCloseTo(rect.top + plotY(now, v, rect.h), 2);
		}
		// The entrance and rows carried over; a symlog constant kept.
		expect(image[8]).toBe(1);
		const sym = widenScales(new Float32Array(16), scales(0, 1, 0, 1, 3), rect);
		expect(sym[3]).toBe(3);
		expect(sym[7]).toBe(3);
	});
});

describe('what a drag can reach', () => {
	const m = (): Margins => ({ left: 0, right: 0, top: 0, bottom: 0 });
	const everywhere: DataBox = { x0: -1e9, x1: 1e9, y0: -1e9, y1: 1e9 };

	it('is what the pointer can still travel, the other way: dragging right shows the left', () => {
		const out = reachMargins(
			1600,
			1000,
			2,
			{ left: 100, right: 300, up: 50, down: 200 },
			everywhere,
			8192,
			m()
		);
		expect(out).toEqual({ left: 600, right: 200, top: 400, bottom: 100 });
	});

	it('goes only as far as there is data, and a dot more', () => {
		// The data within the plot but for 20 px to its left and 30 below.
		const data = { x0: -20, x1: 1600, y0: 0, y1: 1030 };
		const out = reachMargins(
			1600,
			1000,
			2,
			{ left: 500, right: 500, up: 500, down: 500 },
			data,
			8192,
			m()
		);
		const pad = IMAGE_PAD_PX * 2;
		expect(out).toEqual({ left: 20 + pad, right: pad, top: pad, bottom: 30 + pad });
	});

	it('is cut back to the texture limit, both sides alike', () => {
		const out = reachMargins(
			1600,
			1000,
			2,
			{ left: 2000, right: 2000, up: 0, down: 0 },
			everywhere,
			4096,
			m()
		);
		expect(1600 + out.left + out.right).toBeLessThanOrEqual(4095);
		expect(out.left).toBeCloseTo(out.right, 9);
	});

	it('is IMAGE_MARGIN of the plot each side with no pointer', () => {
		const out = reachMargins(1600, 1000, 2, null, everywhere, 8192, m());
		expect(out).toEqual({
			left: 1600 * IMAGE_MARGIN,
			right: 1600 * IMAGE_MARGIN,
			top: 1000 * IMAGE_MARGIN,
			bottom: 1000 * IMAGE_MARGIN
		});
	});

	it('finds the data in plot pixels, y from the top', () => {
		const now = scales(10, 20, 35, 65);
		const box = dataBox(now, Float64Array.of(5, 25), Float64Array.of(50, 80), 1600, 1000, {
			x0: 0,
			x1: 0,
			y0: 0,
			y1: 0
		});
		expect(box.x0).toBeCloseTo(-800, 2);
		expect(box.x1).toBeCloseTo(2400, 2);
		expect(box.y0).toBeCloseTo(-500, 2);
		expect(box.y1).toBeCloseTo(500, 2);
	});
});

describe('a pan frame', () => {
	const rect = imageRect(1600, 1000, { left: 400, right: 400, top: 250, bottom: 250 });
	const base = scales(10, 20, 35, 65);
	const image = widenScales(new Float32Array(16), base, rect);

	it('is a translation of the image: a pan, not a zoom or a new constant', () => {
		expect(isTranslation(base, scales(11, 21, 34, 64))).toBe(true);
		expect(isTranslation(base, scales(10, 20.5, 35, 65))).toBe(false);
		expect(isTranslation(base, scales(10, 20, 35, 65, 2))).toBe(false);
		expect(isTranslation(base, scales(NaN, 20, 35, 65))).toBe(false);
	});

	it('samples each plot pixel at the texel the image drew its value at', () => {
		const now = scales(11.25, 21.25, 36, 66);
		const map = imageMap(image, now, rect);
		expect(map.ax).toBeCloseTo(1, 5);
		expect(map.ay).toBeCloseTo(1, 5);
		for (const [u, v] of [
			[11.25, 36],
			[15, 50],
			[19, 60]
		]) {
			const px = plotX(now, u, rect.w);
			const py = plotY(now, v, rect.h);
			expect(map.ax * px + map.bx).toBeCloseTo(plotX(image, u, rect.texW), 1);
			expect(map.ay * py + map.by).toBeCloseTo(plotY(image, v, rect.texH), 1);
		}
	});

	it('is the image as drawn when nothing moved: the plot at the margin', () => {
		const map = imageMap(image, base, rect);
		expect(map.bx).toBeCloseTo(rect.left, 2);
		expect(map.by).toBeCloseTo(rect.top, 2);
		expect(imageCovers(map, rect)).toBe(true);
	});

	it('is covered within the margin, and not past it', () => {
		// A quarter of the plot each way is the margin: 2.5 units of x, 7.5 of y.
		expect(imageCovers(imageMap(image, scales(12.4, 22.4, 35, 65), rect), rect)).toBe(true);
		expect(imageCovers(imageMap(image, scales(12.6, 22.6, 35, 65), rect), rect)).toBe(false);
		expect(imageCovers(imageMap(image, scales(10, 20, 27.6, 57.6), rect), rect)).toBe(true);
		expect(imageCovers(imageMap(image, scales(10, 20, 27.4, 57.4), rect), rect)).toBe(false);
	});

	it('starts a renewal once half the margin is used on a side, not before', () => {
		// The margin is 2.5 units of x and 7.5 of y: half is 1.25 and 3.75.
		expect(marginHalfUsed(imageMap(image, scales(11.2, 21.2, 35, 65), rect), rect)).toBe(false);
		expect(marginHalfUsed(imageMap(image, scales(11.3, 21.3, 35, 65), rect), rect)).toBe(true);
		expect(marginHalfUsed(imageMap(image, scales(8.7, 18.7, 35, 65), rect), rect)).toBe(true);
		expect(marginHalfUsed(imageMap(image, scales(10, 20, 38.7, 68.7), rect), rect)).toBe(false);
		expect(marginHalfUsed(imageMap(image, scales(10, 20, 38.8, 68.8), rect), rect)).toBe(true);
	});

	it('starts a renewal early for a fast pan, by the margin left in its direction', () => {
		// 0.5 units in (160 px a unit): 320 texels of x margin left on the right, 480 on the left.
		const map = imageMap(image, scales(10.5, 20.5, 35, 65), rect);
		expect(marginHalfUsed(map, rect)).toBe(false);
		// Still, or slow (20 a frame: 210 in 7 frames, and half again): not yet.
		expect(renewalDue(map, rect, 0, 0, 7)).toBe(false);
		expect(renewalDue(map, rect, 20, 0, 7)).toBe(false);
		// 40 texels a frame to the right: 420 > 320: now.
		expect(renewalDue(map, rect, 40, 0, 7)).toBe(true);
		// The same speed to the left, where 480 are left: not yet.
		expect(renewalDue(map, rect, -40, 0, 7)).toBe(false);
	});

	it('is covered where there is no data to show, past the image', () => {
		// Past the margin on the right, but the data ends inside the plot there.
		const map = imageMap(image, scales(12.6, 22.6, 35, 65), rect);
		expect(imageCovers(map, rect)).toBe(false);
		expect(imageCovers(map, rect, { x0: 0, x1: 900, y0: 0, y1: 1000 })).toBe(true);
	});

	it('holds what a drag can still reach, past the plot, or not', () => {
		const map = imageMap(image, base, rect);
		// 400 px either side of the plot is in the image; 450 is not.
		expect(imageHolds(map, rect, { x0: -400, x1: 2000, y0: 0, y1: 1000 })).toBe(true);
		expect(imageHolds(map, rect, { x0: -450, x1: 2000, y0: 0, y1: 1000 })).toBe(false);
	});

	it('can be shown stretched through a zoom, not through a flip or a new constant', () => {
		expect(isCompatible(base, scales(10, 30, 35, 65))).toBe(true);
		expect(isCompatible(base, scales(20, 10, 35, 65))).toBe(false);
		expect(isCompatible(base, scales(10, 20, 35, 65, 2))).toBe(false);
		expect(isCompatible(base, scales(NaN, 20, 35, 65))).toBe(false);
	});

	it('is stretched by the larger of each axis scale and its inverse', () => {
		expect(imageStretch(imageMap(image, base, rect))).toBeCloseTo(1, 5);
		// Zoomed in 2x on x: the image's texels twice as far apart a pixel.
		expect(imageStretch(imageMap(image, scales(12.5, 17.5, 35, 65), rect))).toBeCloseTo(2, 5);
		// Zoomed out 1.25x on y.
		expect(imageStretch(imageMap(image, scales(10, 20, 31.25, 68.75), rect))).toBeCloseTo(1.25, 5);
	});

	it('writes the composite its image scales, the plot and the texture', () => {
		const p = imageParams(new Float32Array(12), image, rect, 60, 20);
		expect([p[0], p[1], p[2], p[3]]).toEqual([image[0], image[2], image[4], image[6]]);
		expect([p[4], p[5], p[6], p[7], p[8], p[9], p[10], p[11]]).toEqual([
			60, 20, 1600, 1000, 2400, 1500, 2400, 1500
		]);
		// A texture kept larger than the image: its size, and the image's.
		const q = imageParams(new Float32Array(12), image, rect, 60, 20, 4096, 2048);
		expect([p[8], p[9]]).toEqual([2400, 1500]);
		expect([q[8], q[9], q[10], q[11]]).toEqual([4096, 2048, 2400, 1500]);
	});
});

const naga = spawnSync('naga', ['--version']).status === 0;

describe.skipIf(!naga)('the composite’s WGSL (naga)', () => {
	it('validates, the immediates declared as a uniform for naga', () => {
		const dir = mkdtempSync(join(tmpdir(), 'fjader-pan-image-'));
		const file = join(dir, 'composite.wgsl');
		writeFileSync(
			file,
			IMAGE_COMPOSITE_WGSL.replace(/^requires immediate_address_space;/m, '').replace(
				'var<immediate> chartScales: ChartScales;',
				'@group(3) @binding(0) var<uniform> chartScales: ChartScales;'
			)
		);
		const run = spawnSync('naga', [file], { encoding: 'utf8' });
		expect(run.status, run.stderr).toBe(0);
	});
});
