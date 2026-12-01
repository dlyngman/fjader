import { describe, it, expect } from 'vitest';
import { resolveChannel, resolveConstantChannel } from './channel-resolution';
import type { DataAccessor } from '$lib/data/DataAccessor';

/**
 * A channel that has one value for every row is handed to a renderer as that
 * value, not as an array a row. `resolveConstantChannel` says which channels
 * those are, by the same priority `resolveChannel` fills its array with.
 */

const accessor = (columns: Record<string, Float32Array>) =>
	({ getColumn: (name: string) => columns[name] ?? null }) as unknown as DataAccessor;

describe('resolveConstantChannel', () => {
	it('is the number, for a numeric prop', () => {
		expect(resolveConstantChannel({ value: 4, channel: 'r', fallback: 3 })).toBe(4);
	});

	it('is the fallback when the data has no column for the channel', () => {
		const data = accessor({ x: new Float32Array(2) });
		expect(
			resolveConstantChannel({ value: 'size', channel: 'r', dataAccessor: data, fallback: 3 })
		).toBe(3);
	});

	it('is null when the data has the channel as a column', () => {
		const data = accessor({ r: new Float32Array(2) });
		expect(
			resolveConstantChannel({ value: 'size', channel: 'r', dataAccessor: data, fallback: 3 })
		).toBeNull();
	});

	it('is null for an array prop, and for a transform override', () => {
		expect(resolveConstantChannel({ value: [1, 2], channel: 'r', fallback: 3 })).toBeNull();
		const data = accessor({ r0: new Float32Array(2) });
		expect(
			resolveConstantChannel({ value: 4, channel: 'r', dataAccessor: data, tryColumns: ['r0'] })
		).toBeNull();
	});

	it('is null with nothing to fall back on', () => {
		expect(resolveConstantChannel({ value: undefined, channel: 'r' })).toBeNull();
	});

	it('agrees with the array resolveChannel fills', () => {
		const cases = [
			{ value: 4, channel: 'r', fallback: 3 },
			{ value: 'size', channel: 'r', dataAccessor: accessor({}), fallback: 3 },
			{ value: 0, channel: 'opacity', fallback: 0.5 }
		];
		for (const c of cases) {
			const filled = resolveChannel({ ...c, instanceCount: 3 }) as Float32Array;
			expect(Array.from(filled)).toEqual(new Array(3).fill(resolveConstantChannel(c)));
		}
	});
});
