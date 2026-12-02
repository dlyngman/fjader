import { describe, it, expect, beforeAll } from 'vitest';
import { BaseGPURenderer, type RendererCommit } from './BaseGPURenderer.svelte';

/**
 * A binding can be another owner's buffer (a table's resident column) and
 * later this renderer's own again (a query result's rows): the bind group
 * follows, and letting go of what was never bound does nothing.
 */

/** A commit of just these parts. */
function parts(p: Partial<RendererCommit>): RendererCommit {
	return { binning: null, morphed: null, columns: [], uniforms: [], ...p };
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
	/** The buffer each binding had in the bind group last built. */
	let boundTo: Record<number, { label: string }> = {};
	let groups = 0;
	const device = {
		createBuffer: ({ label }: { label: string }) => ({ label, size: 1 << 16, destroy() {} }),
		createBindGroup: (d: {
			entries: { binding: number; resource: { buffer: { label: string } } }[];
		}) => {
			groups++;
			boundTo = Object.fromEntries(d.entries.map((e) => [e.binding, e.resource.buffer]));
			return {};
		},
		queue: { writeBuffer: () => {} }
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
	return { renderer, frame, bound: () => boundTo, groups: () => groups };
}

describe('an external binding', () => {
	it("is bound in place of the renderer's own buffer, and let go of again", async () => {
		const { renderer, frame, bound } = await setup();
		renderer.commit(
			parts({
				columns: [
					[0, new Float32Array(4)],
					[1, new Float32Array(4)]
				]
			})
		);
		frame();
		const own = bound()[0];

		const column = { label: 'table-column' } as unknown as GPUBuffer;
		renderer.setExternalBinding(0, () => column);
		frame();
		expect(bound()[0]).toBe(column);
		expect(bound()[1]).not.toBe(column);

		renderer.clearExternalBinding(0);
		frame();
		expect(bound()[0]).toBe(own);
	});

	it('that was never set is not let go of: no bind group is rebuilt', async () => {
		const { renderer, frame, groups } = await setup();
		renderer.commit(parts({ columns: [[0, new Float32Array(4)]] }));
		frame();
		const before = groups();
		renderer.clearExternalBinding(0);
		renderer.clearExternalBinding(1);
		frame();
		expect(groups()).toBe(before);
	});

	it('with no buffer yet draws nothing: syncExternal says so', async () => {
		const { renderer, frame } = await setup();
		const column: { buffer?: GPUBuffer } = {};
		renderer.setExternalBinding(0, () => column.buffer);
		frame();
		expect(renderer.syncExternal()).toBe(false);
		column.buffer = { label: 'table-column' } as unknown as GPUBuffer;
		expect(renderer.syncExternal()).toBe(true);
	});
});
