import { beforeAll, describe, expect, it } from 'vitest';
import {
	EntityColumns,
	type EntityChange,
	type EntitySet,
	type RowBits,
	type RowTest
} from './EntityColumns';
import {
	EMPTY_VALUE,
	ENTITY_WGSL,
	gatherEntitiesReference,
	gatherPresentReference,
	presenceReference,
	scatterReference,
	scatterShader,
	sweepReference
} from './EntityShader';
import { resolveReference } from './ResolveShader';
import type { GpuColumn } from './gpu-column';

/**
 * The entity step, on a device that runs the kernels' JS twins as they are
 * dispatched: what is asserted is what the buffers hold, frame by frame. That
 * the twins are what the shaders compute is /test/entity-step's to show.
 */

beforeAll(() => {
	(globalThis as Record<string, unknown>).GPUBufferUsage ??= {
		COPY_SRC: 4,
		COPY_DST: 8,
		UNIFORM: 64,
		STORAGE: 128
	};
});

interface Fake {
	label: string;
	data: Uint32Array;
}
const fake = (b: GPUBuffer | null) => b as unknown as Fake;
const floats = (b: GPUBuffer | null) => Array.from(new Float32Array(fake(b).data.buffer));
const buffer = (data: ArrayLike<number>, f32 = true): GPUBuffer => {
	const words = f32 ? new Uint32Array(Float32Array.from(data).buffer) : Uint32Array.from(data);
	return { label: 'source', data: words } as unknown as GPUBuffer;
};

/** Three entities over three periods: x = 10 * period + entity. Entity 2 is missing from the second. */
const ROWS = [
	{ slot: 0, period: 1, x: 10 },
	{ slot: 1, period: 1, x: 11 },
	{ slot: 2, period: 1, x: 12 },
	{ slot: 0, period: 2, x: 20 },
	{ slot: 1, period: 2, x: 21 },
	{ slot: 0, period: 3, x: 30 },
	{ slot: 1, period: 3, x: 31 },
	{ slot: 2, period: 3, x: 32 }
];

function setup(rows = ROWS, entities = 3) {
	const log: string[] = [];
	const retired: string[] = [];
	const device = {
		createBuffer: (d: { label: string; size: number }) => ({
			label: d.label,
			size: d.size,
			data: new Uint32Array(Math.ceil(d.size / 4))
		}),
		createShaderModule: () => ({}),
		createComputePipeline: (d: { label: string }) => ({
			label: d.label,
			getBindGroupLayout: () => ({})
		}),
		createBindGroup: (d: {
			entries: { binding: number; resource: { buffer: Fake } }[];
		}): Record<number, Uint32Array> => {
			log.push('group');
			return Object.fromEntries(d.entries.map((e) => [e.binding, e.resource.buffer.data]));
		},
		queue: {
			writeBuffer: (b: Fake, _at: number, data: Uint32Array) => b.data.set(data)
		}
	};
	const pass = () => {
		let label = '';
		let at: Record<number, Uint32Array> = {};
		return {
			setPipeline: (p: { label: string }) => (label = p.label),
			setBindGroup: (_: number, g: Record<number, Uint32Array>) => (at = g),
			dispatchWorkgroups() {
				log.push(label);
				const [n, k] = at[0];
				if (label.startsWith('entity scatter')) {
					const slots = new Float32Array(at[1].buffer);
					scatterReference(slots, at[2] ?? null, n, k, at[3], at[4]);
				} else if (label === 'entity gather') gatherEntitiesReference(at[1], at[2], k, at[4]);
				else if (label === 'entity gather present') gatherPresentReference(at[1], at[2], k, at[4]);
				else if (label === 'entity presence') presenceReference(at[3], k, at[4]);
				else if (label === 'entity sweep values') sweepReference(at[3], k, EMPTY_VALUE, at[4]);
				else if (label === 'entity sweep rows') sweepReference(at[3], k, 0, at[4]);
				else throw new Error(label);
			}
		};
	};
	const encoder = {
		clearBuffer: (b: Fake) => b.data.fill(0),
		copyBufferToBuffer: (from: Fake, _: number, to: Fake) => to.data.set(from.data)
	} as unknown as GPUCommandEncoder;
	let registered = 0;
	const deferred: (() => void)[] = [];
	const gathered: { to: EntitySet; from: EntitySet | null; change: EntityChange }[] = [];
	const entityColumns = new EntityColumns({
		host: {
			device: device as unknown as GPUDevice,
			registerEntityWork: () => registered++,
			removeEntityWork: () => registered--,
			retire: (b) => retired.push(fake(b).label)
		},
		label: 'm',
		charts: () => [],
		key: { table: 't', tableVersion: 1, order: 'by:e' },
		entities,
		channels: ['x'],
		onGathered: (to, from, change) => gathered.push({ to, from, change }),
		defer: (fn) => deferred.push(fn)
	});
	const column = (values: number[]): GpuColumn => ({
		buffer: buffer(values),
		length: values.length,
		version: 1,
		resident: true,
		hold: () => true,
		release() {}
	});
	const slots = column(rows.map((r) => r.slot));
	const x = column(rows.map((r) => r.x));
	const bits = { buffer: buffer([0], false), version: 0 };
	const test: RowTest = { kind: 'bits', bits };
	entityColumns.setSources({ rows: rows.length, slots, columns: { x }, test });
	/** A period selected: the mask's bits computed again, in place. */
	const select = (period: number) => {
		let word = 0;
		rows.forEach((r, i) => (word |= r.period === period ? 1 << i : 0));
		fake(bits.buffer).data[0] = word;
		bits.version++;
	};
	/** A frame, then what it deferred. Returns what it dispatched. */
	const frame = () => {
		log.length = 0;
		if (entityColumns.prepare(encoder)) {
			entityColumns.dispatch(pass() as unknown as GPUComputePassEncoder);
		}
		const issued = log.filter((l) => l !== 'group');
		for (const fn of deferred.splice(0)) fn();
		return issued;
	};
	const last = () => gathered[gathered.length - 1];
	return {
		entityColumns,
		select,
		frame,
		gathered,
		last,
		slots,
		x,
		bits,
		retired,
		log,
		registered: () => registered
	};
}

const xOf = (set: EntitySet) => floats(set.columns.x.buffer);
const alphaOf = (set: EntitySet) => floats(set.alpha.buffer);

describe('EntityColumns', () => {
	it('gathers one value an entity, by slot, and nothing more at rest', () => {
		const t = setup();
		t.select(1);
		expect(t.frame()).toEqual(['entity scatter bits', 'entity gather', 'entity presence']);
		expect(t.last().from).toBeNull();
		expect(xOf(t.last().to)).toEqual([10, 11, 12]);
		expect(alphaOf(t.last().to)).toEqual([1, 1, 1]);
		expect(t.frame()).toEqual([]);
		t.entityColumns.landed(t.last().to);
		expect(t.entityColumns.front).toBe(t.last().to);
		// The sweep, once.
		expect(t.frame()).toEqual(['entity sweep values', 'entity sweep rows']);
		expect(t.frame()).toEqual([]);
		expect(t.gathered).toHaveLength(1);
	});

	it('goes back to an earlier period: its rows come before the ones it had', () => {
		const t = setup();
		for (const [period, x] of [
			[3, [30, 31, 32]],
			[1, [10, 11, 12]]
		] as const) {
			t.select(period);
			t.frame();
			expect(xOf(t.last().to)).toEqual(x);
			t.entityColumns.landed(t.last().to);
		}
	});

	it('leaves the set drawn as it was in the frame that gathers the next', () => {
		const t = setup();
		t.select(1);
		t.frame();
		t.entityColumns.landed(t.last().to);
		t.frame();
		const front = t.entityColumns.front!;
		t.select(2);
		t.frame();
		expect(t.last().from).toBe(front);
		expect(t.last().to).not.toBe(front);
		expect(xOf(front)).toEqual([10, 11, 12]);
		expect(fake(front.present.buffer).data[0]).toBe(0b111);
	});

	it('an entity that leaves holds its last value under an alpha of 0', () => {
		const t = setup();
		t.select(1);
		t.frame();
		t.entityColumns.landed(t.last().to);
		t.select(2);
		t.frame();
		expect(xOf(t.last().to)).toEqual([20, 21, 12]);
		expect(alphaOf(t.last().to)).toEqual([1, 1, 0]);
		expect(fake(t.last().to.present.buffer).data[0]).toBe(0b011);
	});

	describe('one that leaves, and is back after a rest', () => {
		/** Periods 1, 2 and 3, each landed; `frames` drawn at rest between. */
		function comeBack(frames: number) {
			const t = setup();
			for (const period of [1, 2]) {
				t.select(period);
				t.frame();
				t.entityColumns.landed(t.last().to);
				for (let i = 0; i < frames; i++) t.frame();
			}
			t.select(3);
			const issued = t.frame();
			return { ...t, issued, from: t.last().from!, to: t.last().to };
		}

		it.each([1, 0])('enters where it lands, %i frames between', (frames) => {
			const { from, to, issued } = comeBack(frames);
			// With no frame between, the sweep is due in the one that gathers: ahead of it.
			expect(issued.slice(0, 2)).toEqual(
				frames
					? ['entity scatter bits', 'entity gather']
					: ['entity sweep values', 'entity sweep rows']
			);
			expect(xOf(from)).toEqual([20, 21, NaN]);
			expect(alphaOf(from)).toEqual([1, 1, 0]);
			expect(xOf(to)).toEqual([30, 31, 32]);
			// A tenth of the way: the others on theirs, it at its end, faint.
			const at = (a: number[], b: number[]) =>
				Array.from(
					resolveReference(Float32Array.from(a), Float32Array.from(b), 0.1, 3, new Float32Array(3))
				);
			const x = at(xOf(from), xOf(to));
			expect(x[0]).toBeCloseTo(21);
			expect(x[2]).toBe(32);
			const alpha = at(alphaOf(from), alphaOf(to));
			expect(alpha[0]).toBe(1);
			expect(alpha[2]).toBeCloseTo(0.1);
		});

		it('is empty in between: NaN, an alpha of 0, and no row', () => {
			const t = setup();
			for (const period of [1, 2]) {
				t.select(period);
				t.frame();
				t.entityColumns.landed(t.last().to);
				t.frame();
			}
			const front = t.entityColumns.front!;
			expect(xOf(front)).toEqual([20, 21, NaN]);
			expect(alphaOf(front)).toEqual([1, 1, 0]);
			// No row: gathered again from another column, it has no value there either.
			t.entityColumns.setSources({
				rows: ROWS.length,
				slots: t.slots,
				columns: { x: { ...t.x, buffer: buffer(ROWS.map((r) => r.x * 2)) } },
				test: { kind: 'bits', bits: t.bits }
			});
			t.frame();
			expect(xOf(t.last().to)).toEqual([40, 42, NaN]);
		});
	});

	it('a change before the last one landed keeps where one still fading was', () => {
		const t = setup();
		t.select(1);
		t.frame();
		t.entityColumns.landed(t.last().to);
		t.frame();
		t.select(2);
		t.frame();
		const moving = t.last().to;
		// Not landed: no entity is swept, and the same set is gathered into.
		t.select(9);
		t.frame();
		expect(t.last().to).toBe(moving);
		expect(xOf(moving)).toEqual([20, 21, 12]);
		expect(alphaOf(moving)).toEqual([0, 0, 0]);
	});

	it('an alpha is 0 or 1, never NaN, whatever was there', () => {
		const t = setup();
		for (const period of [1, 2, 9, 3]) {
			t.select(period);
			t.frame();
			expect(alphaOf(t.last().to).every((a) => a === 0 || a === 1)).toBe(true);
			t.entityColumns.landed(t.last().to);
		}
	});

	it('waits for what is not on the GPU: the bits computed, every column there', () => {
		const t = setup();
		expect(t.frame()).toEqual([]);
		t.select(1);
		t.entityColumns.setSources({
			rows: ROWS.length,
			slots: t.slots,
			columns: { x: { ...t.x, buffer: null } },
			test: { kind: 'bits', bits: t.bits }
		});
		expect(t.frame()).toEqual([]);
		t.entityColumns.setSources({
			rows: ROWS.length,
			slots: t.slots,
			columns: { x: t.x },
			test: { kind: 'bits', bits: t.bits }
		});
		expect(t.frame()).toHaveLength(3);
	});

	it('takes every row where no test is asked', () => {
		const t = setup(ROWS.slice(0, 3));
		t.entityColumns.setSources({
			rows: 3,
			slots: t.slots,
			columns: { x: t.x },
			test: { kind: 'all' }
		});
		expect(t.frame()[0]).toBe('entity scatter all');
		expect(xOf(t.last().to)).toEqual([10, 11, 12]);
	});

	it('makes its bind groups once a set: a change of bits makes none', () => {
		const t = setup();
		for (const period of [1, 2, 3, 2]) {
			t.select(period);
			t.frame();
			t.entityColumns.landed(t.last().to);
			t.frame();
		}
		t.select(1);
		t.frame();
		expect(t.log).toContain('entity gather');
		expect(t.log).not.toContain('group');
	});

	it("waits while the bits are an earlier filter's, others on their way", () => {
		const t = setup();
		const bits: RowBits & { pending: boolean } = Object.assign(t.bits, { pending: true });
		t.select(1);
		expect(t.entityColumns.current).toBe(false);
		expect(t.frame()).toEqual([]);
		bits.pending = false;
		expect(t.frame()).toHaveLength(3);
		expect(t.entityColumns.current).toBe(true);
	});

	it('says what changed: the rows that are in, or a column and the one before it', () => {
		const t = setup();
		t.select(1);
		t.frame();
		t.entityColumns.landed(t.last().to);
		t.select(2);
		t.frame();
		expect(t.last().change).toEqual({ rows: true, columns: [] });
		t.entityColumns.landed(t.last().to);
		const other = { ...t.x, buffer: buffer(ROWS.map((r) => -r.x)) };
		t.entityColumns.setSources({
			rows: ROWS.length,
			slots: t.slots,
			columns: { x: other },
			test: { kind: 'bits', bits: t.bits },
			origins: { x: 7, y: 0 }
		});
		t.frame();
		expect(t.last().change.rows).toBe(false);
		expect(t.last().change.columns).toEqual([{ channel: 'x', before: t.x, after: other }]);
		// What its values count from goes with the set, the one before keeping its own.
		expect(t.last().to.origins.x).toBe(7);
		expect(t.last().from!.origins.x).toBe(0);
	});

	it('ignores a landing that is not of the set last gathered', () => {
		const t = setup();
		t.select(1);
		t.frame();
		const first = t.last().to;
		t.entityColumns.landed(first);
		t.entityColumns.landed(first);
		expect(t.entityColumns.front).toBe(first);
	});

	it('gives up every buffer, and says nothing more', () => {
		const t = setup();
		t.select(1);
		t.entityColumns.prepare({ clearBuffer() {} } as unknown as GPUCommandEncoder);
		t.entityColumns.destroy();
		t.entityColumns.destroy();
		// The params, the rows, and two sets of x, alpha and the bits.
		expect(t.retired).toHaveLength(8);
		expect(t.registered()).toBe(0);
		expect(t.frame()).toEqual([]);
		expect(t.gathered).toHaveLength(0);
	});
});

describe("a query's result, gathered again and again", () => {
	/** A result's columns on `t`, and `give`, which uploads the next over them. */
	function results(t: ReturnType<typeof setup>) {
		const slots = { ...t.slots, buffer: buffer([9, 9, 9, 9]), contentVersion: 0 };
		const x = { ...t.x, buffer: buffer([99, 99, 99, 99]), contentVersion: 0 };
		return (rows: [slot: number, x: number][]) => {
			const upload = (column: typeof slots, values: number[]) => {
				fake(column.buffer).data.set(new Uint32Array(Float32Array.from(values).buffer));
				column.contentVersion++;
			};
			upload(
				slots,
				rows.map((r) => r[0])
			);
			upload(
				x,
				rows.map((r) => r[1])
			);
			t.entityColumns.setSources({
				rows: rows.length,
				slots,
				columns: { x },
				test: { kind: 'all' },
				rewritten: true
			});
			t.frame();
			return t.last().to;
		};
	}

	it('an entity that leaves stays where it was, its old row being another one now', () => {
		const t = setup();
		const give = results(t);
		const first = give([
			[2, 32],
			[0, 30],
			[1, 31]
		]);
		expect(xOf(first)).toEqual([30, 31, 32]);
		t.entityColumns.landed(first);
		t.frame();
		// Entity 2 leaves. It was in the first row, which is entity 1's now.
		const second = give([
			[1, 41],
			[0, 40]
		]);
		expect(t.last().change.rows).toBe(true);
		expect(xOf(second)).toEqual([40, 41, 32]);
		expect(alphaOf(second)).toEqual([1, 1, 0]);
		// Before it lands, entity 0 leaves too: where it was going.
		const third = give([[1, 51]]);
		expect(third).toBe(second);
		expect(xOf(third)).toEqual([40, 51, 32]);
		expect(alphaOf(third)).toEqual([0, 1, 0]);
		// Landed, they are swept; back, they enter.
		t.entityColumns.landed(third);
		t.frame();
		give([
			[2, 62],
			[1, 61]
		]);
		expect(xOf(t.last().from!)).toEqual([NaN, 51, NaN]);
		expect(xOf(t.last().to)[2]).toBe(62);
	});

	it.each([1, 0])('one that left is nowhere in the result after, %i frames between', (frames) => {
		const t = setup();
		const give = results(t);
		const rest = () => {
			t.entityColumns.landed(t.last().to);
			for (let i = 0; i < frames; i++) t.frame();
		};
		give([
			[0, 30],
			[2, 32]
		]);
		rest();
		// Entity 2 leaves, and has left when the next result comes without it.
		expect(xOf(give([[0, 40]]))).toEqual([40, NaN, 32]);
		rest();
		const third = give([[0, 50]]);
		// Not at 32: back in mid-flight, it would fly from there.
		expect(xOf(third)).toEqual([50, NaN, NaN]);
		expect(xOf(t.last().from!)).toEqual([40, NaN, NaN]);
		// And back, it enters where it lands.
		expect(
			xOf(
				give([
					[0, 60],
					[2, 62]
				])
			)
		).toEqual([60, NaN, 62]);
	});

	it('an entity not in the first result is nowhere', () => {
		const t = setup();
		expect(xOf(results(t)([[1, 31]]))).toEqual([NaN, 31, NaN]);
	});

	it('a result with no rows: every entity leaves from where it was', () => {
		const t = setup();
		const give = results(t);
		t.entityColumns.landed(
			give([
				[0, 30],
				[2, 32]
			])
		);
		t.frame();
		const none = give([]);
		expect(xOf(none)).toEqual([30, NaN, 32]);
		expect(alphaOf(none)).toEqual([0, 0, 0]);
	});

	it('a first result with no rows: nobody is anywhere, and the next come in', () => {
		const t = setup();
		const give = results(t);
		const none = give([]);
		expect(xOf(none)).toEqual([NaN, NaN, NaN]);
		t.entityColumns.landed(none);
		t.frame();
		give([[1, 31]]);
		expect(xOf(t.last().from!)).toEqual([NaN, NaN, NaN]);
		expect(xOf(t.last().to)).toEqual([NaN, 31, NaN]);
	});

	it('leaves out a row of no entity: -1, or NaN', () => {
		const t = setup();
		t.entityColumns.setSources({
			rows: 3,
			slots: { ...t.slots, buffer: buffer([-1, 1, NaN]) },
			columns: { x: t.x },
			test: { kind: 'all' }
		});
		t.frame();
		expect(alphaOf(t.last().to)).toEqual([0, 1, 0]);
	});
});

describe("the entity step's kernels", () => {
	it('loop in strides, and bind at most 4 storage buffers', () => {
		for (const shader of [scatterShader('all'), scatterShader('bits')]) {
			expect(shader).toContain('row += groups.x * 64u');
			expect(shader.match(/var<storage/g)!.length).toBeLessThanOrEqual(4);
			// Not a maximum: an earlier period's rows come first.
			expect(shader).toContain('atomicStore(&rowOf[slot], row + 1u)');
		}
		expect(ENTITY_WGSL.match(/slot \+= groups\.x \* 64u/g)).toHaveLength(4);
		expect(ENTITY_WGSL.match(/var<storage/g)).toHaveLength(4);
	});

	it('read a mask past its first word', () => {
		const rows = 70;
		const slots = Float32Array.from({ length: rows }, (_, i) => i);
		const bits = new Uint32Array([0, 1 << 31, 1 << 5]);
		const rowOf = new Uint32Array(rows);
		const present = new Uint32Array(3);
		scatterReference(slots, bits, rows, rows, rowOf, present);
		expect([...rowOf].flatMap((r, i) => (r ? [[i, r]] : []))).toEqual([
			[63, 64],
			[69, 70]
		]);
		expect([...present]).toEqual([...bits]);
	});
});
