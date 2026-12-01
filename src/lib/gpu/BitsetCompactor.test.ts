import { describe, it, expect, beforeAll } from 'vitest';
import { BitsetCompactor } from './BitsetCompactor';

/**
 * The compactor's bookkeeping, against a recording device: what it makes,
 * what it shares, what each use dispatches. Its shader is run on a GPU by
 * /test/mask-count, which compacts each mask and compares the kept rows with
 * the bits they came from.
 */

beforeAll(() => {
	(globalThis as Record<string, unknown>).GPUBufferUsage ??= {
		COPY_SRC: 4,
		COPY_DST: 8,
		INDIRECT: 256,
		UNIFORM: 64,
		STORAGE: 128
	};
});

interface FakeBuffer {
	label: string;
	size: number;
	usage: number;
}

function setup() {
	const made: FakeBuffer[] = [];
	const retired: FakeBuffer[] = [];
	const groups: { label: string; buffers: string[] }[] = [];
	const writes: { label: string; data: number[] }[] = [];
	let pipelines = 0;
	const device = {
		createBuffer(d: FakeBuffer) {
			const buffer = { ...d };
			made.push(buffer);
			return buffer;
		},
		createShaderModule: () => ({}),
		createComputePipeline: (d: { label: string }) => {
			pipelines++;
			return { label: d.label, getBindGroupLayout: () => ({}) };
		},
		createBindGroup(d: { label: string; entries: { resource: { buffer: FakeBuffer } }[] }) {
			const group = { label: d.label, buffers: d.entries.map((e) => e.resource.buffer.label) };
			groups.push(group);
			return group;
		},
		queue: {
			writeBuffer(buffer: FakeBuffer, _offset: number, data: Uint32Array) {
				writes.push({ label: buffer.label, data: Array.from(data) });
			}
		}
	};
	const compactor = new BitsetCompactor({
		get device() {
			return device as never;
		},
		retire: (b) => retired.push(b as never)
	});
	/** One use: the dispatches it encodes, as [pipeline, bind group, workgroups]. */
	const encode = (target: ReturnType<typeof compactor.target>, source?: FakeBuffer) => {
		const dispatches: [string, string, number][] = [];
		let pipeline = '';
		let group = '';
		compactor.encode(
			{
				setPipeline: (p: { label: string }) => (pipeline = p.label),
				setBindGroup: (_i: number, g: { label: string }) => (group = g.label),
				dispatchWorkgroups: (n: number) => dispatches.push([pipeline, group, n])
			} as never,
			target,
			(source ?? null) as never
		);
		return dispatches;
	};
	return {
		compactor,
		made,
		retired,
		groups,
		writes,
		encode,
		pipelines: () => pipelines
	};
}

describe('a target', () => {
	it('is its kept rows, its draw arguments and its parameters', () => {
		const { compactor, made, writes } = setup();
		const target = compactor.target(1000, 600);
		expect(made.map((b) => [b.label, b.size, b.usage])).toEqual([
			['compact kept rows', 600 * 4, 128 | 4],
			['compact draw args', 16, 128 | 256 | 4],
			['compact params', 16, 64 | 8]
		]);
		// rows, capacity, vertices an instance, and the scratch's bits cleared as read.
		expect(writes).toEqual([{ label: 'compact params', data: [1000, 600, 6, 1] }]);
		expect(target.capacity).toBe(600);
	});

	it('keeps at most its rows, and every row unless told less', () => {
		const { compactor } = setup();
		expect(compactor.target(100, 500).capacity).toBe(100);
		expect(compactor.target(100).capacity).toBe(100);
	});

	it('of no rows still has buffers: a binding needs one', () => {
		const { compactor, made } = setup();
		compactor.target(0);
		expect(made[0].size).toBe(4);
	});

	it('gives up its buffers, retired, when released', () => {
		const { compactor, retired } = setup();
		const target = compactor.target(100);
		compactor.release(target);
		expect(retired.map((b) => b.label)).toEqual([
			'compact kept rows',
			'compact draw args',
			'compact params'
		]);
		expect(target.kept).toBeNull();
	});
});

describe('a use', () => {
	it('counts, scans in one workgroup, and writes: 256 words a workgroup', () => {
		const { compactor, encode } = setup();
		// 1 000 003 rows: 31 251 words, 123 workgroups of 256.
		const target = compactor.target(1_000_003);
		expect(encode(target)).toEqual([
			['compact countWords', 'compact count', 123],
			['compact scanBlocks', 'compact scan', 1],
			['compact writeRows', 'compact write', 123]
		]);
	});

	it('binds the shared scratch and the target, each dispatch what it reads', () => {
		const { compactor, encode, groups } = setup();
		encode(compactor.target(100));
		expect(groups).toEqual([
			{ label: 'compact count', buffers: ['compact params', 'compact bits', 'compact block sums'] },
			{
				label: 'compact scan',
				buffers: ['compact params', 'compact block sums', 'compact draw args']
			},
			{
				label: 'compact write',
				buffers: ['compact params', 'compact bits', 'compact block sums', 'compact kept rows']
			}
		]);
	});

	it('makes its bind groups once, and its pipelines once for every target', () => {
		const { compactor, encode, groups, pipelines } = setup();
		const a = compactor.target(100);
		const b = compactor.target(100);
		encode(a);
		encode(a);
		encode(b);
		expect(groups).toHaveLength(6);
		expect(pipelines()).toBe(3);
	});

	it('of a target released encodes nothing', () => {
		const { compactor, encode } = setup();
		const target = compactor.target(100);
		compactor.release(target);
		expect(encode(target)).toEqual([]);
	});
});

describe('a use of a source', () => {
	const mask = { label: 'mask', size: 16, usage: 128 } as FakeBuffer;

	it('reads the source in place of the scratch bits, and leaves it', () => {
		const { compactor, encode, groups, made, writes } = setup();
		const target = compactor.target(100);
		encode(target, mask);
		expect(groups.map((g) => g.buffers[1])).toEqual(['mask', 'compact block sums', 'mask']);
		// No scratch bits made for it; the block sums are still shared.
		expect(made.some((b) => b.label === 'compact bits')).toBe(false);
		expect(made.some((b) => b.label === 'compact block sums')).toBe(true);
		// Its parameters say not to clear: rows, capacity, vertices, clear.
		expect(writes.at(-1)).toEqual({ label: 'compact params', data: [100, 100, 6, 0] });
	});

	it('rewrites the parameters and bind groups only when the bits read change', () => {
		const { compactor, encode, groups, writes } = setup();
		const target = compactor.target(100);
		encode(target, mask);
		encode(target, mask);
		expect(groups).toHaveLength(3);
		expect(writes).toHaveLength(2);
		encode(target);
		expect(groups).toHaveLength(6);
		expect(writes.at(-1)!.data[3]).toBe(1);
	});
});

describe('the shared scratch', () => {
	it('is one set, for the largest table asked for', () => {
		const { compactor, encode, made } = setup();
		encode(compactor.target(1000));
		encode(compactor.target(500));
		const bits = made.filter((b) => b.label === 'compact bits');
		expect(bits.map((b) => b.size)).toEqual([Math.ceil(1000 / 32) * 4]);
		expect(bits[0].usage).toBe(128 | 8 | 4);
	});

	it('grows for a larger table: the old set retired, every target bound again', () => {
		const { compactor, encode, made, retired, groups } = setup();
		const small = compactor.target(1000);
		encode(small);
		encode(compactor.target(100_000));
		expect(made.filter((b) => b.label === 'compact bits').map((b) => b.size)).toEqual([
			Math.ceil(1000 / 32) * 4,
			Math.ceil(100_000 / 32) * 4
		]);
		expect(retired.map((b) => b.label).sort()).toEqual(['compact bits', 'compact block sums']);
		const before = groups.length;
		encode(small);
		expect(groups.length).toBe(before + 3);
	});

	it('is what a front end writes into, at least the rows it asks for', () => {
		const { compactor } = setup();
		const bits = compactor.bits(64) as unknown as FakeBuffer;
		expect(bits.size).toBe(8);
		// The same set for fewer rows; a larger one for more.
		expect(compactor.bits(10)).toBe(bits);
		expect((compactor.bits(65) as unknown as FakeBuffer).size).toBe(12);
	});

	it('is given up with the compactor', () => {
		const { compactor, encode, retired } = setup();
		encode(compactor.target(100));
		compactor.destroy();
		expect(retired.map((b) => b.label)).toEqual(['compact bits', 'compact block sums']);
		expect(compactor.scratchBytes).toBe(0);
	});
});
