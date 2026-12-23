import { beforeAll, describe, expect, it } from 'vitest';
import { FieldIdentity } from '$lib/query-engine/categorical-identity';
import {
	COLOR_CONFIG_BYTES,
	COLOR_CONFIG_GROUP_SLOT_BASE_OFFSET,
	NO_SLOT_TABLE
} from '$lib/gpu/ColorScaleShaderLib';
import { IDENTITY_SLOT_HEADER } from '$lib/gpu/identity-slot-packing';
import { ScaleResources } from '$lib/gpu/scale-resources';
import { ColorScaleState } from './ColorScaleState.svelte';
import type { ScaleRegistry } from './ScaleRegistry.svelte';

/**
 * The sub-band slots a colour scale packs while marks are grouped by its
 * field, read back the way `groupedBand` (gpu/sub-band.ts) reads them: from the
 * bytes ScaleResources writes, by the base in the scale's own colour config.
 */

beforeAll(() => {
	const g = globalThis as Record<string, unknown>;
	g.GPUBufferUsage ??= { COPY_DST: 8, UNIFORM: 64, STORAGE: 128 };
	g.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
});

interface FakeBuffer {
	label: string;
	bytes: Uint8Array;
}

function page() {
	const buffers = new Map<string, FakeBuffer>();
	const writes: string[] = [];
	const device = {
		createBuffer: ({ label, size }: { label: string; size: number }) => {
			const buffer = { label, bytes: new Uint8Array(size) };
			buffers.set(label, buffer);
			return buffer;
		},
		createBindGroupLayout: () => ({}),
		createBindGroup: () => ({}),
		createPipelineLayout: () => ({}),
		createShaderModule: () => ({}),
		createComputePipeline: () => ({ getBindGroupLayout: () => ({}) }),
		queue: {
			writeBuffer: (
				to: FakeBuffer,
				at: number,
				data: ArrayBufferLike | ArrayBufferView,
				from = 0,
				size?: number
			) => {
				writes.push(to.label);
				// From a typed array, `from` and `size` count its elements.
				const view = ArrayBuffer.isView(data)
					? (data as Float32Array).subarray(from, size === undefined ? undefined : from + size)
					: new Uint8Array(data);
				to.bytes.set(new Uint8Array(view.buffer, view.byteOffset, view.byteLength), at);
			}
		}
	};
	const resources = new ScaleResources(() => {});
	resources.init(device as never);
	let nextSlot = 0;
	const registry = {
		allocateColorSlot: () => nextSlot++,
		allocatePaletteSlot: () => 0,
		allocateRampSlot: () => 0,
		invalidateChartsUsingScale: () => {}
	} as unknown as ScaleRegistry;
	const scales: ColorScaleState[] = [];
	const scale = (domain: (string | number | null)[], options = {}) => {
		const made = new ColorScaleState(
			{ field: 'f', type: 'ordinal', scheme: 'tableau10', domain: domain as string[], ...options },
			registry,
			resources as never
		);
		scales.push(made);
		return made;
	};
	const frame = () => resources.updateIdentitySlots(scales, null);
	const f32 = (label: string) => new Float32Array(buffers.get(label)!.bytes.buffer);
	const baseOf = (s: ColorScaleState) =>
		new Uint32Array(buffers.get('ColorConfig uniform')!.bytes.buffer)[
			(s.gpuIndex * COLOR_CONFIG_BYTES + COLOR_CONFIG_GROUP_SLOT_BASE_OFFSET) / 4
		];
	/** The slot `groupedBand` finds for an id; null where it draws nowhere. */
	const slotOf = (s: ColorScaleState, id: number): number | null => {
		const base = baseOf(s);
		if (base === NO_SLOT_TABLE || !(id >= 0)) return null;
		const table = f32('identity-slot-table-to');
		if (id >= table[base]) return null;
		const slot = table[base + IDENTITY_SLOT_HEADER + id];
		return slot < 0 ? null : slot;
	};
	/** Every id's slot is its place in the scale's own order, and no other id has one. */
	const agrees = (s: ColorScaleState) => {
		const ids = s.categoryIds!;
		for (let id = 0; id < s.identity!.values.length + 2; id++) {
			const place = ids.indexOf(id);
			expect(slotOf(s, id), `id ${id}`).toBe(place < 0 ? null : place);
		}
	};
	return { scale, scales, frame, baseOf, slotOf, agrees, writes };
}

describe('a colour scale’s sub-band slots', () => {
	it('are its categories’ places in legend order, whatever their ids', () => {
		const { scale, frame, slotOf, agrees } = page();
		const s = scale(['c', 'a', 'b']);
		s.setIdentity(new FieldIdentity(['a', 'b', 'c'], 'f'));
		s.holdGroupSlots();
		frame();
		expect([0, 1, 2].map((id) => slotOf(s, id))).toEqual([1, 2, 0]);
		agrees(s);
	});

	it('draw a row of no known category nowhere: padded, NULL as NaN, past the end', () => {
		const { scale, frame, slotOf } = page();
		const s = scale(['a']);
		// b is in the field's identity by another table, not in this domain.
		s.setIdentity(new FieldIdentity(['a', 'b'], 'f'));
		s.holdGroupSlots();
		frame();
		for (const id of [-1, NaN, 1, 2, 5000]) expect(slotOf(s, id)).toBeNull();
	});

	it('give NULL a place, which its palette rank does not', () => {
		const { scale, frame, slotOf, agrees } = page();
		const s = scale(['female', 'male', null]);
		const identity = new FieldIdentity(['female', 'male', null], 'f');
		s.setIdentity(identity);
		s.holdGroupSlots();
		frame();
		expect(slotOf(s, identity.nullId!)).toBe(2);
		expect(s.slots.to[identity.nullId!]).toBeLessThan(0);
		agrees(s);
	});

	it('put a pinned domain first, then the categories it leaves out', () => {
		const { scale, frame, slotOf, agrees } = page();
		const s = scale(['a', 'b', 'c', 'd'], { pinnedDomain: ['d', 'b'], range: ['red', 'blue'] });
		s.setIdentity(new FieldIdentity(['a', 'b', 'c', 'd'], 'f'));
		s.holdGroupSlots();
		frame();
		// a and c share one rank, the Other colour's; each has a sub-band of its own.
		expect(s.slots.to[0]).toBe(s.slots.to[2]);
		expect([0, 1, 2, 3].map((id) => slotOf(s, id))).toEqual([2, 1, 3, 0]);
		s.setRange(['red'], ['c']);
		frame();
		expect(slotOf(s, 2)).toBe(0);
		agrees(s);
	});

	it('count an Other bucket as the scale’s order does', () => {
		const { scale, frame, slotOf, agrees } = page();
		const s = scale(['a', 'b']);
		const identity = new FieldIdentity([], 'f');
		identity.reset(['a', 'b', 'Other'], [2]);
		s.setIdentity(identity);
		s.holdGroupSlots();
		frame();
		expect(slotOf(s, 2)).toBeNull();
		s.setDomain(['a', 'b', 'Other']);
		frame();
		expect(slotOf(s, 2)).toBe(2);
		agrees(s);
	});

	it('start at 0 where the field’s colours start further into a shared palette', () => {
		const { scale, frame, slotOf } = page();
		const s = scale(['a', 'b']);
		s.setIdentity(new FieldIdentity(['a', 'b'], 'f'));
		s.holdGroupSlots();
		s.setRankBase(4);
		frame();
		expect([...s.slots.to]).toEqual([4, 5]);
		expect([slotOf(s, 0), slotOf(s, 1)]).toEqual([0, 1]);
	});

	it('are followed when a neighbour before them grows', () => {
		const { scale, frame, baseOf, agrees } = page();
		const before = scale(['x']);
		before.setIdentity(new FieldIdentity(['x'], 'g'));
		const s = scale(['b', 'a']);
		s.setIdentity(new FieldIdentity(['a', 'b'], 'f'));
		s.holdGroupSlots();
		frame();
		const [base, version] = [baseOf(s), s.groupVersion];
		agrees(s);
		before.setIdentity(new FieldIdentity(['x', 'y', 'z'], 'g'));
		frame();
		expect(baseOf(s)).toBe(base + 2);
		// What keeps rows it placed (DotsCull) places them again.
		expect(s.groupVersion).toBeGreaterThan(version);
		agrees(s);
	});

	it('are kept by a config uploaded whole after them, and by a still frame', () => {
		const { scale, frame, baseOf, writes } = page();
		const s = scale(['a', 'b']);
		s.setIdentity(new FieldIdentity(['a', 'b'], 'f'));
		s.holdGroupSlots();
		frame();
		const base = baseOf(s);
		s.setScheme('category10');
		expect(baseOf(s)).toBe(base);
		frame();
		writes.length = 0;
		frame();
		expect(writes).toEqual([]);
	});

	it('take no space while no mark groups by the field, and give it back', () => {
		const { scale, frame, baseOf } = page();
		const s = scale(['a', 'b']);
		s.setIdentity(new FieldIdentity(['a', 'b'], 'f'));
		expect(s.groupBlock).toBeNull();
		frame();
		expect(baseOf(s)).toBe(NO_SLOT_TABLE);
		const [first, second] = [s.holdGroupSlots(), s.holdGroupSlots()];
		frame();
		expect(baseOf(s)).not.toBe(NO_SLOT_TABLE);
		first();
		first();
		expect(s.groupBlock).not.toBeNull();
		second();
		expect(s.groupBlock).toBeNull();
		expect(baseOf(s)).toBe(NO_SLOT_TABLE);
	});

	it('land with the identity where a mark held them before it', () => {
		const { scale, frame, slotOf, agrees } = page();
		const s = scale(['a', 'b']);
		s.holdGroupSlots();
		frame();
		expect(slotOf(s, 0)).toBeNull();
		s.setIdentity(new FieldIdentity(['a', 'b'], 'f'));
		frame();
		agrees(s);
	});
});
