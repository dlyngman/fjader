import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { f32ForGpu, f32Refusals, resetF32Refusals } from './f32-fallback';

describe('f32ForGpu', () => {
	let error: ReturnType<typeof vi.spyOn>;
	beforeEach(() => {
		resetF32Refusals();
		error = vi.spyOn(console, 'error').mockImplementation(() => {});
	});
	afterEach(() => error.mockRestore());

	it('hands a Float32Array on as it is, and says nothing', () => {
		const column = Float32Array.of(1, 2);
		expect(f32ForGpu(column, 'm:x')).toBe(column);
		expect(f32Refusals()).toEqual([]);
		expect(error).not.toHaveBeenCalled();
	});

	it('refuses anything else: nothing to draw, and where and what said once', () => {
		expect(f32ForGpu(Float64Array.of(1.5, 2.5), 'm:y0')).toBeNull();
		expect(f32ForGpu(Float64Array.of(3), 'm:y0')).toBeNull();
		expect(f32Refusals()).toEqual([
			{ where: 'm:y0', arrived: 'Float64Array', nulls: false, count: 2 }
		]);
		expect(error).toHaveBeenCalledTimes(1);
		expect(String(error.mock.calls[0][0])).toContain(
			'm:y0 draws nothing: it reached the GPU as Float64Array'
		);
	});

	it('says another place, and another kind at the same place, apart', () => {
		f32ForGpu(Float64Array.of(1), 'm:x');
		f32ForGpu(Int32Array.of(1), 'm:x');
		f32ForGpu(Float64Array.of(1), 'n:x');
		expect(f32Refusals().map((f) => `${f.where} ${f.arrived}`)).toEqual([
			'm:x Float64Array',
			'm:x Int32Array',
			'n:x Float64Array'
		]);
	});

	it('flags a plain array holding NULLs', () => {
		expect(f32ForGpu([1.5, null, 3.5], 'm:r')).toBeNull();
		expect(f32Refusals()[0]).toMatchObject({ arrived: 'Array', nulls: true });
		expect(String(error.mock.calls[0][0])).toContain('holding NULLs');
	});
});
