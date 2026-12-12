import { describe, it, expect, beforeAll } from 'vitest';
import { BaseGPURenderer, type RendererCommit } from './BaseGPURenderer.svelte';
import type { GpuColumn } from '$lib/gpu/gpu-column';

/**
 * A commit may give a channel as a column already on the GPU: the renderer
 * binds it where it is, holds it while it is bound, lets go when the channel
 * becomes something else or the renderer goes, and its buffer lookup (what a
 * decimator or a transition reads the channel through) returns it.
 */

function parts(p: Partial<RendererCommit>): RendererCommit {
	return { binding: null, binning: null, morphed: null, columns: [], uniforms: [], ...p } as never;
}

beforeAll(() => {
	(globalThis as Record<string, unknown>).GPUBufferUsage ??= {
		COPY_SRC: 4,
		COPY_DST: 8,
		UNIFORM: 64,
		VERTEX: 32,
		STORAGE: 128
	};
	(globalThis as Record<string, unknown>).GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2 };
});

async function setup() {
	let boundTo: Record<number, { label: string }> = {};
	let groups = 0;
	let writes = 0;
	const device = {
		createBuffer: ({ label }: { label: string }) => ({ label, size: 1 << 16, destroy() {} }),
		createBindGroup: (d: {
			entries: { binding: number; resource: { buffer: { label: string } } }[];
		}) => {
			groups++;
			boundTo = Object.fromEntries(d.entries.map((e) => [e.binding, e.resource.buffer]));
			return {};
		},
		queue: { writeBuffer: () => writes++ }
	};
	let staged: { flush(): void } | null = null;
	const coordinator = {
		acquirePipeline: async () => ({ pipeline: {}, dataLayout: {} }),
		releaseRenderer: () => {},
		rebuildRenderPlan: () => {},
		registerLayer: () => ({ remove: () => {} }),
		invalidateChart: () => {},
		retire: () => {},
		stageWrites: (r: typeof staged) => (staged = r),
		unstageWrites: () => (staged = null)
	};
	const renderer = new BaseGPURenderer(
		'dots',
		{ getDevice: () => device } as never,
		coordinator as never,
		{ chartId: 'chart-1', scaleTypes: {} } as never
	);
	await renderer.initialize({
		dataBindingConfig: [
			{ binding: 0, type: 'read-only-storage', visibility: 1 },
			{ binding: 1, type: 'read-only-storage', visibility: 1 }
		],
		markShaderCode: '',
		vertexBufferLayout: [],
		rendererDefinition: {}
	} as never);
	const frame = () => {
		const r = staged;
		staged = null;
		r?.flush();
	};
	return { renderer, frame, bound: () => boundTo, groups: () => groups, writes: () => writes };
}

/** A column in a store of its own: counts its holders, and can be let go of by its store. */
function column(label: string) {
	const c = {
		buffer: { label } as unknown as GPUBuffer | null,
		length: 4,
		version: 1,
		contentVersion: 0,
		resident: false,
		holders: 0,
		gone: false,
		hold() {
			if (c.gone) return false;
			c.holders++;
			return true;
		},
		release() {
			c.holders--;
		}
	};
	return c satisfies GpuColumn;
}

describe('a channel committed as a column on the GPU', () => {
	it('is bound where it is, held, and nothing is uploaded for it', async () => {
		const { renderer, frame, bound, writes } = await setup();
		const x = column('x');
		const y = new Float32Array(4);
		renderer.commit(
			parts({
				columns: [
					[0, x],
					[1, y]
				],
				count: 4
			})
		);
		frame();
		expect(bound()[0]).toBe(x.buffer);
		expect(x.holders).toBe(1);
		expect(writes()).toBe(1);
		expect(renderer.gpuColumn(0)).toBe(x);
		expect(renderer.gpuColumn(1)).toBe(null);
		expect(renderer.bindsElsewhere).toBe(true);

		// The same column again: held once, nothing rebuilt.
		const version = renderer.attributeVersion;
		renderer.commit(
			parts({
				columns: [
					[0, x],
					[1, y]
				],
				count: 4
			})
		);
		frame();
		expect(x.holders).toBe(1);
		expect(renderer.attributeVersion).toBe(version);
	});

	it('is what the buffer lookup returns: what a decimator or a transition reads', async () => {
		const { renderer, frame } = await setup();
		renderer.commit(parts({ columns: [[0, new Float32Array(4)]] }));
		frame();
		const own = renderer.getBuffer(0);
		const version = renderer.attributeVersion;

		const x = column('x');
		renderer.commit(parts({ columns: [[0, x]] }));
		frame();
		expect(renderer.getBuffer(0)).toBe(x.buffer);
		expect(renderer.bufferFor(0)).toBe(x.buffer);
		// Its reader reads other rows now.
		expect(renderer.attributeVersion).toBeGreaterThan(version);

		renderer.commit(parts({ columns: [[0, null]] }));
		frame();
		expect(renderer.getBuffer(0)).toBe(own);
	});

	it('is let go of when the channel is another column, an array, or nothing', async () => {
		const { renderer, frame, bound } = await setup();
		const a = column('a');
		const b = column('b');
		renderer.commit(parts({ columns: [[0, a]] }));
		frame();
		renderer.commit(parts({ columns: [[0, b]] }));
		frame();
		expect([a.holders, b.holders]).toEqual([0, 1]);
		expect(bound()[0]).toBe(b.buffer);

		const rows = new Float32Array(4);
		renderer.commit(parts({ columns: [[0, rows]] }));
		frame();
		expect(b.holders).toBe(0);
		expect(bound()[0]).not.toBe(b.buffer);
		expect(renderer.bindsElsewhere).toBe(false);

		renderer.commit(parts({ columns: [[0, a]] }));
		frame();
		expect(a.holders).toBe(1);
		renderer.commit(parts({ columns: [[0, null]] }));
		frame();
		expect(a.holders).toBe(0);
		// The renderer's own buffer again, holding the rows last written to it.
		expect(bound()[0]).not.toBe(a.buffer);
	});

	it('that a commit leaves out stays bound and held', async () => {
		const { renderer, frame, bound } = await setup();
		const a = column('a');
		renderer.commit(parts({ columns: [[0, a]] }));
		frame();
		renderer.commit(parts({ columns: [[1, new Float32Array(4)]] }));
		frame();
		expect(a.holders).toBe(1);
		expect(bound()[0]).toBe(a.buffer);
	});

	it('is let go of with the renderer', async () => {
		const { renderer, frame } = await setup();
		const a = column('a');
		const b = column('b');
		renderer.commit(
			parts({
				columns: [
					[0, a],
					[1, b]
				]
			})
		);
		frame();
		renderer.destroy();
		expect([a.holders, b.holders]).toEqual([0, 0]);
	});

	it('that its store has let go of is not bound: what was bound stays', async () => {
		const { renderer, frame, bound } = await setup();
		const a = column('a');
		renderer.commit(parts({ columns: [[0, a]] }));
		frame();
		const late = column('late');
		late.gone = true;
		renderer.commit(parts({ columns: [[0, late]] }));
		frame();
		expect(late.holders).toBe(0);
		expect(a.holders).toBe(1);
		expect(bound()[0]).toBe(a.buffer);
	});

	it('is bound again when its buffer is another, and draws nothing while it has none', async () => {
		const { renderer, frame, bound, groups } = await setup();
		const a = column('a');
		renderer.commit(parts({ columns: [[0, a]] }));
		frame();
		expect(renderer.syncExternal()).toBe(true);
		const before = groups();
		expect(renderer.syncExternal()).toBe(true);
		expect(groups()).toBe(before);

		a.buffer = { label: 'a2' } as unknown as GPUBuffer;
		expect(renderer.syncExternal()).toBe(true);
		expect(groups()).toBe(before + 1);
		expect(bound()[0]).toBe(a.buffer);

		a.buffer = null;
		expect(renderer.syncExternal()).toBe(false);
	});

	it('lies under a buffer bound over it from elsewhere (a transition’s samples)', async () => {
		const { renderer, frame, bound } = await setup();
		const a = column('a');
		renderer.commit(parts({ columns: [[0, a]] }));
		frame();
		const samples = { label: 'samples' } as unknown as GPUBuffer;
		renderer.setExternalBinding(0, () => samples);
		frame();
		expect(bound()[0]).toBe(samples);
		// The channel itself is still the column: what the samples are made from.
		expect(renderer.getBuffer(0)).toBe(a.buffer);
		renderer.clearExternalBinding(0);
		frame();
		expect(bound()[0]).toBe(a.buffer);
	});

	it('says when its rows change under its buffer', async () => {
		const { renderer, frame } = await setup();
		const a = column('a');
		renderer.commit(parts({ columns: [[0, a]] }));
		frame();
		const before = renderer.columnContentVersion;
		a.contentVersion++;
		expect(renderer.columnContentVersion).toBe(before + 1);
	});
});
