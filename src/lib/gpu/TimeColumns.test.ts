import { describe, it, expect, beforeAll } from 'vitest';
import { TimeColumns, type TimeOriginScale } from './TimeColumns.svelte';
import type { TimeMicrosBatches } from '$lib/data/DataAccessor';
import { TIME_DERIVE_WORKGROUP } from './time-derive';

/**
 * Time columns on the GPU: a result's exact microseconds (an i64 a row) as a source, and an
 * f32 a row derived from it for each scale. Derived again exactly when the
 * scale's GPU origin moves; nothing is left behind
 * when a result is replaced or a mark goes.
 */

beforeAll(() => {
	(globalThis as Record<string, unknown>).GPUBufferUsage ??= {
		COPY_SRC: 4,
		COPY_DST: 8,
		VERTEX: 32,
		UNIFORM: 64,
		STORAGE: 128
	};
});

interface FakeBuffer {
	label: string;
	size: number;
}

function setup(withDevice = true) {
	const writes: { buffer: FakeBuffer; offset: number; data: number[] }[] = [];
	const made: FakeBuffer[] = [];
	const retired: FakeBuffer[] = [];
	const groups: { entries: { binding: number; resource: { buffer: FakeBuffer } }[] }[] = [];
	const dispatches: { group: unknown; workgroups: number }[] = [];
	let passes = 0;
	let pipelines = 0;
	const gpu = {
		limits: {
			maxBufferSize: 268_435_456,
			maxStorageBufferBindingSize: 134_217_728,
			maxComputeWorkgroupsPerDimension: 65_535
		},
		createBuffer(d: { label: string; size: number }) {
			const buffer = { ...d };
			made.push(buffer);
			return buffer;
		},
		createShaderModule: () => ({}),
		createComputePipeline() {
			pipelines++;
			return { getBindGroupLayout: () => ({}) };
		},
		createBindGroup(d: (typeof groups)[number]) {
			groups.push(d);
			return d;
		},
		queue: {
			writeBuffer(buffer: FakeBuffer, offset: number, data: BigInt64Array | Uint32Array) {
				writes.push({ buffer, offset, data: Array.from(data, Number) });
			}
		}
	};
	const host = { has: withDevice };
	const store = new TimeColumns({
		get device() {
			return (host.has ? gpu : null) as never;
		},
		retire: (b) => retired.push(b as never)
	});
	const encoder = {
		beginComputePass() {
			passes++;
			let group: unknown = null;
			return {
				setPipeline() {},
				setBindGroup(_: number, g: unknown) {
					group = g;
				},
				dispatchWorkgroups(workgroups: number) {
					dispatches.push({ group, workgroups });
				},
				end() {}
			};
		}
	};
	const encode = () => {
		const before = dispatches.length;
		store.encode(encoder as never);
		return dispatches.length - before;
	};
	return {
		store,
		host,
		gpu,
		writes,
		made,
		retired,
		groups,
		dispatches,
		encode,
		passes: () => passes,
		pipelines: () => pipelines
	};
}

function scaleAt(g = 0) {
	const scale = {
		gpuOriginVersion: 0,
		gpuOriginNow: g,
		originSeconds: 0 as number | null,
		gpuOriginDue: () => 'no' as const,
		gpuOriginWanted: () => 0,
		queryOriginNow: 0,
		setGpuOrigin(seconds: number) {
			scale.gpuOriginNow = seconds;
			scale.gpuOriginVersion++;
			return true;
		},
		isAtRest: () => true
	};
	return scale satisfies TimeOriginScale;
}

/** Exact values in batches: each batch a list of [seconds, microseconds past them]. */
function values(...batches: [number, number][][]): TimeMicrosBatches {
	return {
		micros: batches.map((b) =>
			BigInt64Array.from(b, (r) => BigInt(r[0]) * 1_000_000n + BigInt(r[1]))
		),
		rows: batches.reduce((n, b) => n + b.length, 0)
	};
}

describe('a time source', () => {
	it('is eight bytes a row as the result holds them, a batch at its row offset', () => {
		const { store, made, writes } = setup();
		const source = store.source(
			values(
				[
					[10, 1],
					[11, 2]
				],
				[[12, 3]]
			)
		);
		expect(source.rows).toBe(3);
		expect(made.map((b) => b.size)).toEqual([24]);
		expect(writes.map((w) => [w.offset, w.data])).toEqual([
			[0, [10_000_001, 11_000_002]],
			[16, [12_000_003]]
		]);
		// The result's memory is not kept once it is on the GPU.
		expect(source.pending).toBe(null);
	});
});

describe('a derived time column', () => {
	it('is one a source and scale, and is derived before its first frame', () => {
		const { store, encode, groups, dispatches, writes } = setup();
		const source = store.source(values([[100, 5]]));
		const a = scaleAt(64);
		const b = scaleAt(0);
		const column = store.derived(source, a);
		expect(store.derived(source, a)).toBe(column);
		const other = store.derived(source, b);
		expect(other).not.toBe(column);
		expect(column.version).toBe(1);
		expect(column.length).toBe(1);
		expect(store.scales).toEqual([a, b]);

		expect(encode()).toBe(2);
		expect(groups[0].entries.map((e) => e.resource.buffer)).toEqual([
			source.buffer,
			column.buffer,
			column.params
		]);
		expect(dispatches[0].workgroups).toBe(1);
		// The params: the scale's GPU origin as its instant in microseconds
		// since the epoch, low word then high, and the rows.
		const params = writes.filter((w) => w.buffer === (column.params as never));
		expect(params.map((w) => w.data)).toEqual([[64_000_000, 0, 1, 0]]);
	});

	it('is given its origin as t0 and the GPU origin together, in two words, before the epoch too', () => {
		const { store, encode, writes } = setup();
		const paramsOf = (t0: number, g: number) => {
			const scale = scaleAt(g);
			scale.originSeconds = t0;
			const column = store.derived(store.source(values([[1, 0]])), scale);
			encode();
			return writes.filter((w) => w.buffer === (column.params as never)).at(-1)!.data;
		};
		const wordsOf = (seconds: number) => {
			const micros = BigInt.asUintN(64, BigInt(seconds) * 1_000_000n);
			return [Number(micros & 0xffffffffn), Number(micros >> 32n)];
		};
		// 2015 and ten years on: past 32 bits of microseconds.
		expect(paramsOf(1_420_070_400, 315_359_872).slice(0, 2)).toEqual(
			wordsOf(1_420_070_400 + 315_359_872)
		);
		// 1900: two's complement.
		expect(paramsOf(-2_208_988_800, 3600).slice(0, 2)).toEqual(wordsOf(-2_208_988_800 + 3600));
	});

	it('is derived again when its scale’s origin moves, and not otherwise', () => {
		const { store, encode, passes, pipelines } = setup();
		const rows: [number, number][] = Array.from({ length: TIME_DERIVE_WORKGROUP + 1 }, (_, i) => [
			i,
			0
		]);
		const source = store.source(values(rows));
		const stepped = scaleAt();
		const still = scaleAt();
		store.derived(source, stepped);
		store.derived(source, still);
		expect(encode()).toBe(2);
		const writes = store.writes;

		// At rest: no pass, nothing counted.
		const before = passes();
		expect(encode()).toBe(0);
		expect(passes()).toBe(before);
		expect(store.writes).toBe(writes);

		// A step: that scale's column only, in one pass.
		stepped.setGpuOrigin(4096);
		expect(encode()).toBe(1);
		expect(passes()).toBe(before + 1);
		expect(store.writes).toBe(writes + 1);
		expect(encode()).toBe(0);
		expect(pipelines()).toBe(1);
	});

	it('dispatches a workgroup a 256 rows, and none for no rows', () => {
		const { store, encode, dispatches } = setup();
		const rows: [number, number][] = Array.from({ length: 513 }, (_, i) => [i, 0]);
		store.derived(store.source(values(rows)), scaleAt());
		expect(encode()).toBe(1);
		expect(dispatches[0].workgroups).toBe(3);

		const empty = store.derived(store.source(values()), scaleAt());
		expect(encode()).toBe(0);
		expect(empty.buffer).not.toBe(null);
	});

	it('takes at most the rows one binding and one dispatch hold, and the default limits without a device', () => {
		const { store, host, gpu } = setup();
		// The default limits: 128 MiB a binding at eight bytes a row, and
		// 65 535 workgroups of 256 rows.
		expect(store.maxRows).toBe(16_776_960);
		gpu.limits.maxComputeWorkgroupsPerDimension = 1 << 20;
		expect(store.maxRows).toBe(16_777_216);
		host.has = false;
		expect(store.maxRows).toBe(16_776_960);
	});

	it('waits for a device, and is on the GPU by the first frame with one', () => {
		const { store, host, encode, made } = setup(false);
		const source = store.source(values([[1, 2]]));
		const column = store.derived(source, scaleAt());
		expect(column.version).toBe(0);
		expect(column.buffer).toBe(null);
		expect(encode()).toBe(0);
		expect(made.length).toBe(0);

		host.has = true;
		expect(encode()).toBe(1);
		expect(source.buffer).not.toBe(null);
		expect(source.pending).toBe(null);
		expect(column.version).toBe(1);
	});
});

describe('what the store holds', () => {
	it('is nothing once a mark has let go: every buffer made is retired', () => {
		const { store, encode, made, retired } = setup();
		const scale = scaleAt();
		const source = store.source(values([[1, 0]]));
		const column = store.derived(source, scale);
		encode();
		expect(store.stats()).toEqual({ sources: 1, derived: 1, bytes: 8 + 4 + 16 });

		// The mark lets go of its source first: the column still holds it.
		store.releaseSource(source);
		expect(source.buffer).not.toBe(null);
		expect(store.stats().sources).toBe(1);
		store.release(column);
		expect(store.stats()).toEqual({ sources: 0, derived: 0, bytes: 0 });
		expect(store.scales).toEqual([]);
		expect(retired.length).toBe(made.length);
		expect(new Set(retired)).toEqual(new Set(made));
		expect(encode()).toBe(0);
	});

	it('steps a scale a mark follows without a derived column, until the last lets go', () => {
		const { store } = setup();
		const scale = scaleAt();
		// A histogram: its edges follow the origin, it derives no column.
		store.followScale(scale);
		store.followScale(scale);
		expect(store.scales).toEqual([scale]);
		store.unfollowScale(scale);
		expect(store.scales).toEqual([scale]);
		store.unfollowScale(scale);
		expect(store.scales).toEqual([]);
		// Letting go of what was never followed changes nothing.
		store.unfollowScale(scale);
		expect(store.scales).toEqual([]);
	});

	it('keeps a scale while either a derived column or a follower is on it', () => {
		const { store } = setup();
		const scale = scaleAt();
		const source = store.source(values([[1, 0]]));
		const column = store.derived(source, scale);
		store.followScale(scale);
		expect(store.scales).toEqual([scale]);
		store.release(column);
		expect(store.scales).toEqual([scale]);
		const again = store.derived(source, scale);
		store.unfollowScale(scale);
		expect(store.scales).toEqual([scale]);
		store.release(again);
		store.releaseSource(source);
		expect(store.scales).toEqual([]);
	});

	it('does not grow as results replace one another', () => {
		const { store, encode, made, retired } = setup();
		const scale = scaleAt();
		let source = store.source(values([[0, 0]]));
		let column = store.derived(source, scale);
		encode();
		for (let i = 1; i <= 20; i++) {
			// A brush: a result of another size each time.
			const rows: [number, number][] = Array.from({ length: (i % 3) + 2 }, () => [i, 0]);
			const next = store.source(values(rows));
			const derived = store.derived(next, scale);
			store.release(column);
			store.releaseSource(source);
			source = next;
			column = derived;
			encode();
			expect(store.stats().sources).toBe(1);
			expect(store.stats().derived).toBe(1);
			expect(store.stats().bytes).toBe(rows.length * 12 + 16);
			expect(store.scales).toEqual([scale]);
		}
		// Three buffers a result (source, derived, params); all but the last's retired.
		expect(made.length).toBe(21 * 3);
		expect(retired.length).toBe(20 * 3);
	});

	it('keeps a column a driver retained past its mark, and cannot bring one back', () => {
		const { store, retired } = setup();
		const source = store.source(values([[1, 0]]));
		const column = store.derived(source, scaleAt());
		expect(store.retain(column)).toBe(true);
		store.release(column);
		store.releaseSource(source);
		expect(column.buffer).not.toBe(null);
		expect(retired.length).toBe(0);

		store.release(column);
		expect(column.buffer).toBe(null);
		expect(retired.length).toBe(3);
		expect(store.retain(column)).toBe(false);
		// Released once too often: nothing more goes.
		store.release(column);
		store.releaseSource(source);
		expect(retired.length).toBe(3);
	});

	it('gives everything up with the coordinator', () => {
		const { store, made, retired } = setup();
		const source = store.source(values([[1, 0]]));
		store.derived(source, scaleAt());
		store.source(values([[2, 0]]));
		store.destroy();
		expect(store.stats()).toEqual({ sources: 0, derived: 0, bytes: 0 });
		expect(retired.length).toBe(made.length);
	});
});
