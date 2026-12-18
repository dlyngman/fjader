import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { f32Fallbacks, f32ForGpu, resetF32Fallbacks } from './f32-fallback';

describe('f32ForGpu', () => {
	let debug: ReturnType<typeof vi.spyOn>;
	beforeEach(() => {
		resetF32Fallbacks();
		debug = vi.spyOn(console, 'debug').mockImplementation(() => {});
	});
	afterEach(() => debug.mockRestore());

	it('hands a Float32Array on as it is, and says nothing', () => {
		const column = Float32Array.of(1, 2);
		expect(f32ForGpu(column, 'm:x')).toBe(column);
		expect(f32Fallbacks()).toEqual([]);
		expect(debug).not.toHaveBeenCalled();
	});

	it('converts anything else, and says where and what, once', () => {
		const out = f32ForGpu(Float64Array.of(1.5, 2.5), 'm:y0');
		expect(out).toBeInstanceOf(Float32Array);
		expect(Array.from(out)).toEqual([1.5, 2.5]);
		f32ForGpu(Float64Array.of(3), 'm:y0');
		expect(f32Fallbacks()).toEqual([
			{ where: 'm:y0', arrived: 'Float64Array', nulls: false, count: 2 }
		]);
		expect(debug).toHaveBeenCalledTimes(1);
		expect(String(debug.mock.calls[0][0])).toContain('m:y0 reached the GPU as Float64Array');
	});

	it('says another place, and another kind at the same place, apart', () => {
		f32ForGpu(Float64Array.of(1), 'm:x');
		f32ForGpu(Int32Array.of(1), 'm:x');
		f32ForGpu(Float64Array.of(1), 'n:x');
		expect(f32Fallbacks().map((f) => `${f.where} ${f.arrived}`)).toEqual([
			'm:x Float64Array',
			'm:x Int32Array',
			'n:x Float64Array'
		]);
	});

	it('flags a plain array holding NULLs', () => {
		f32ForGpu([1.5, null, 3.5], 'm:r');
		expect(f32Fallbacks()[0]).toMatchObject({ arrived: 'Array', nulls: true });
		expect(String(debug.mock.calls[0][0])).toContain('holding NULLs');
	});
});
