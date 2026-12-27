/**
 * A mark's own search for a pick (gpu/Picks), run: a kernel of its renderer's
 * (`InitConfig.kernels`, built on `pickSearchWgsl`), over the buffers its draw
 * reads now, through the chart's scales.
 */
import type { BaseGPURenderer, ComputeKernelConfig } from './BaseGPURenderer.svelte';
import type { PickSearch } from '$lib/gpu/Picks';
import { PICK_PARAMS_BYTES } from '$lib/gpu/pick-kernel';

const COMPUTE = 4; // GPUShaderStage.COMPUTE, without the global (absent in Node).

/** Device px: a line or a curve shorter than this shows nothing to point at. */
export const SEEN = 0.5;

/** A search kernel: its data's bindings in group 1 (`uniform`s named), and the pick's own two after them. */
export function pickKernel(o: {
	code: string;
	storage: readonly number[];
	uniform: readonly number[];
	params: number;
	found: number;
}): ComputeKernelConfig {
	const entry = (type: string) => (binding: number) => ({ binding, type, visibility: COMPUTE });
	return {
		name: 'pick',
		entryPoint: 'search',
		// The mark does not wait for it to be drawn: a hover does.
		later: true,
		code: o.code,
		bindings: [
			...o.storage.map(entry('read-only-storage')),
			...[...o.uniform, o.params].map(entry('uniform')),
			entry('storage')(o.found)
		]
	};
}

export interface KernelPickOptions {
	kernel: ComputeKernelConfig;
	/** The kernel's bindings of the pick's parameters and its candidates. */
	params: number;
	found: number;
	device: () => GPUDevice | null;
	renderer: () => BaseGPURenderer | null;
	/** What a binding of the mark's data reads now, where that is not the renderer's own of that number. */
	buffer?: (binding: number, renderer: BaseGPURenderer) => GPUBuffer | null | undefined;
}

/** One mark's search: its bind group, kept while the buffers it reads are the same. */
export class KernelPick {
	readonly #o: KernelPickOptions;
	readonly #bindings: readonly number[];
	#group: GPUBindGroup | null = null;
	#layout: GPUBindGroupLayout | null = null;
	#bound: GPUBuffer[] = [];
	#offset = -1;

	constructor(options: KernelPickOptions) {
		this.#o = options;
		this.#bindings = options.kernel.bindings.map((b) => b.binding);
	}

	/** PickSource.search. False: a buffer is not there, or the kernel is still compiling. */
	search: PickSearch = (frame) => {
		const { params, found } = this.#o;
		const device = this.#o.device();
		const renderer = this.#o.renderer();
		if (renderer?.kernelFailed(this.#o.kernel.name)) return 'failed';
		const kernel = renderer?.kernel(this.#o.kernel.name);
		if (!device || !renderer || !kernel) return false;
		const next: GPUBuffer[] = [];
		for (const binding of this.#bindings) {
			// The renderer's: a morph's resolved ones while one runs.
			const buffer =
				binding === params
					? frame.params
					: binding === found
						? frame.found
						: this.#o.buffer
							? this.#o.buffer(binding, renderer)
							: renderer.bufferFor(binding);
			if (!buffer) return false;
			next.push(buffer);
		}
		const immediates = frame.chart(renderer);
		if (!immediates) return false;
		if (
			!this.#group ||
			this.#layout !== kernel.layout ||
			this.#offset !== frame.offset ||
			next.some((buffer, i) => buffer !== this.#bound[i])
		) {
			this.#layout = kernel.layout;
			this.#offset = frame.offset;
			this.#bound = next;
			this.#group = device.createBindGroup({
				label: 'pick search',
				layout: kernel.layout,
				entries: this.#bindings.map((binding, i) => ({
					binding,
					resource:
						binding === params
							? { buffer: next[i], offset: frame.offset, size: PICK_PARAMS_BYTES }
							: { buffer: next[i] }
				}))
			});
		}
		const { pass } = frame;
		pass.setPipeline(kernel.pipeline);
		pass.setBindGroup(1, this.#group);
		pass.setImmediates(0, immediates);
		pass.dispatchWorkgroups(frame.groups);
		return true;
	};
}
