import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Picks, type PickSource } from './Picks';

/**
 * What becomes of a pick, over a GPU that computes nothing: which are sent, and
 * which are answered with none. The searches themselves run on a GPU.
 */

beforeAll(() => {
	const g = globalThis as Record<string, unknown>;
	g.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
	g.GPUBufferUsage ??= {
		MAP_READ: 1,
		COPY_SRC: 4,
		COPY_DST: 8,
		UNIFORM: 64,
		VERTEX: 32,
		STORAGE: 128
	};
});

async function setup(compiles = true) {
	const device = {
		createBindGroupLayout: () => ({}),
		createPipelineLayout: () => ({}),
		createShaderModule: () => ({}),
		createBindGroup: () => ({}),
		createBuffer: () => ({ destroy() {} }),
		createComputePipelineAsync: () =>
			compiles ? Promise.resolve({}) : Promise.reject(new Error('no'))
	};
	const picks = new Picks({
		device: device as never,
		atRest: () => true,
		pixelRatio: () => 2,
		bindChart: () => null,
		retire() {},
		wake() {}
	});
	const pass = { end() {}, setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {} };
	const frame = () => picks.encode({ beginComputePass: () => pass } as never);
	picks.prepare();
	await new Promise((resolve) => setTimeout(resolve, 0));
	const source = (search: PickSource['search']): PickSource => ({
		search,
		flags: 0,
		count: 10,
		rows: 'R',
		version: 3,
		index: null,
		settled: true
	});
	const ask = (search: PickSource['search']) =>
		picks.request({
			chartId: 'c',
			source: () => source(search),
			x: 1,
			y: 2,
			reach: 4,
			waits: false
		});
	return { picks, frame, ask };
}

describe('a pick that cannot be searched', () => {
	it('stays while its kernel is compiling, and keeps the loop awake', async () => {
		const { picks, frame, ask } = await setup();
		const pick = ask(() => false);
		frame();
		expect([picks.waiting, pick.sent]).toEqual([true, false]);
	});

	it('finds nothing once its kernel has failed, and lets the loop rest', async () => {
		const { picks, frame, ask } = await setup();
		const pick = ask(() => 'failed');
		frame();
		expect(picks.waiting).toBe(false);
		expect(await pick.answer).toMatchObject({ row: null, rows: 'R', version: 3 });
	});

	it('finds nothing where picking itself did not compile', async () => {
		const said = vi.spyOn(console, 'error').mockImplementation(() => {});
		const { picks, frame, ask } = await setup(false);
		const pick = ask(() => true);
		frame();
		expect(picks.waiting).toBe(false);
		expect(await pick.answer).toMatchObject({ row: null });
		expect(said).toHaveBeenCalledOnce();
		said.mockRestore();
	});
});
