import { describe, expect, it } from 'vitest';
import {
	dispatchLines,
	grownBytes,
	MAX_WORKGROUPS,
	maxPlacedRows,
	maxStorageBytes,
	maxStorageRows
} from './device-limits';
import { transitionBudget } from './PathTransitionShader';

const MiB = 1024 * 1024;
const device = { limits: { maxBufferSize: 256 * MiB, maxStorageBufferBindingSize: 128 * MiB } };

describe('what a buffer may hold', () => {
	it('is the smaller of the two limits; WebGPU’s defaults where a device says none', () => {
		expect(maxStorageBytes(device)).toBe(128 * MiB);
		expect(maxStorageBytes({})).toBe(128 * MiB);
		const small = { limits: { maxBufferSize: 64 * MiB, maxStorageBufferBindingSize: 128 * MiB } };
		expect(maxStorageBytes(small)).toBe(64 * MiB);
		expect(maxStorageRows(device)).toBe(33_554_432);
	});

	it('grows by half, in blocks, and never past what may be bound', () => {
		expect(grownBytes(1000, device)).toBe(1536);
		// 2.9M records of 32 bytes: half as much again would be 133 MiB.
		expect(grownBytes(2_900_000 * 32, device)).toBe(128 * MiB);
		expect(grownBytes(128 * MiB, device)).toBe(128 * MiB);
		for (const rows of [1, 63, 64, 65, 21, 3333]) {
			const size = grownBytes(rows * 4, device);
			expect(size % 4).toBe(0);
			expect(size).toBeGreaterThanOrEqual(rows * 4);
		}
	});

	it('places no more boxes than one dispatch reaches, 64 fewer than the record holds', () => {
		expect(maxStorageRows(device, 32)).toBe(4_194_304);
		expect(maxPlacedRows(device, 32, 64)).toBe(4_194_240);
		expect(Math.ceil(maxPlacedRows(device, 32, 64) / 64)).toBe(MAX_WORKGROUPS);
	});
});

describe('what a dispatch may have', () => {
	const dispatched = (groups: number) => {
		const calls: number[][] = [];
		dispatchLines({ dispatchWorkgroups: (...n: number[]) => calls.push(n) } as never, groups);
		return calls;
	};

	it('is one line up to the limit, and as many as it takes past it', () => {
		expect(dispatched(MAX_WORKGROUPS)).toEqual([[MAX_WORKGROUPS]]);
		expect(dispatched(MAX_WORKGROUPS + 1)).toEqual([[MAX_WORKGROUPS, 2]]);
		// A full column of rows, 256 a workgroup.
		expect(dispatched(33_554_432 / 256)).toEqual([[MAX_WORKGROUPS, 3]]);
	});

	it('is a workgroup a path’s slot: more slots snap', () => {
		expect(transitionBudget(1, MAX_WORKGROUPS, 'linear')).not.toBeNull();
		expect(transitionBudget(1, MAX_WORKGROUPS + 1, 'linear')).toBeNull();
	});
});
