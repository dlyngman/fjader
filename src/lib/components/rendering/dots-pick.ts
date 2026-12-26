/**
 * The dots' own search for a pick (gpu/Picks): a dot has no placement record,
 * so each row is placed here as the draw places it, by the same scale code and
 * `dotPlace` (its sub-band, its jitter), and measured to its edge: 0 inside a
 * dot, where the highest row, drawn on top, wins.
 *
 * Every row is searched, not a culled scatter's kept list: that list is of the
 * last area drawn, a pan image's as often as the plot's, and is no quicker.
 * Left out: a row the mask leaves out, one with no position or no radius, and a
 * dot wholly outside the plot, which clips it.
 */
import type { BaseGPURenderer, ComputeKernelConfig } from './BaseGPURenderer.svelte';
import type { PickFrame } from '$lib/gpu/Picks';
import { PICK_PARAMS_BYTES, pickSearchWgsl } from '$lib/gpu/pick-kernel';
import { isNanExpr } from '$lib/gpu/NanShaderLib';
import { DOTS_MARK_CONSTANTS_WGSL, DOT_PLACE_WGSL, noDotExpr } from './dots-cull';

/** Group 1's bindings: the draw's own numbers for what it shares with it, then the pick's. */
const B = { X: 0, Y: 1, RADIUS: 2, CONSTANTS: 5, MASK: 6, GROUP: 7, PARAMS: 8, FOUND: 9 };

/** PickParams.flags: rows whose bit in the mask is clear are not drawn. */
export const PICK_MASKED = 1;

const CANDIDATE_WGSL = /* wgsl */ `
    ${DOTS_MARK_CONSTANTS_WGSL}
    @group(1) @binding(${B.X}) var<storage, read> xValues: array<f32>;
    @group(1) @binding(${B.Y}) var<storage, read> yValues: array<f32>;
    @group(1) @binding(${B.RADIUS}) var<storage, read> radiusValues: array<f32>;
    @group(1) @binding(${B.CONSTANTS}) var<uniform> markConstants: MarkConstants;
    @group(1) @binding(${B.MASK}) var<storage, read> maskBits: array<u32>;
    @group(1) @binding(${B.GROUP}) var<storage, read> groupValues: array<f32>;
    ${DOT_PLACE_WGSL}

    fn candidate(row: u32) -> vec3f {
      if ((pick.flags & ${PICK_MASKED}u) != 0u && ((maskBits[row >> 5u] >> (row & 31u)) & 1u) == 0u) {
        return vec3f(-1.0);
      }
      let x = xValues[row];
      let y = yValues[row];
      let rawRadius = radiusValues[row * markConstants.radiusStride];
      var radius: f32;
      if (markConstants.sizeMode == 1u) {
        radius = getSizeFromScale(markConstants.sizeScaleIndex, rawRadius);
      } else {
        radius = rawRadius;
      }

      {{X_AXIS_LOGIC}}
      {{Y_AXIS_LOGIC}}
      let place = dotPlace(vec2<f32>(scaledX, scaledY), row);
      let displayRadius = radius * frameUniforms.devicePixelRatio;
      if (${isNanExpr('place.x')} || ${isNanExpr('place.y')} || ${noDotExpr('displayRadius')}) {
        return vec3f(-1.0);
      }
      let size = frameUniforms.resolution;
      if (any(place < vec2f(-displayRadius)) || any(place > size + displayRadius)) {
        return vec3f(-1.0);
      }
      let d = max(distance(place, pick.pointer) - displayRadius, 0.0);
      return vec3f(d * d, place);
    }`;

const COMPUTE = 4; // GPUShaderStage.COMPUTE, without the global (absent in Node).
const entry = (binding: number, type: string) => ({ binding, type, visibility: COMPUTE });

/** The search, for `InitConfig.kernels`: with the slot table, 7 storage buffers. */
export const DOTS_PICK_KERNEL: ComputeKernelConfig = {
	name: 'pick',
	entryPoint: 'search',
	// No dot waits for it to be drawn: a hover does.
	later: true,
	code: pickSearchWgsl({ group: 1, params: B.PARAMS, found: B.FOUND }, CANDIDATE_WGSL),
	bindings: [
		entry(B.X, 'read-only-storage'),
		entry(B.Y, 'read-only-storage'),
		entry(B.RADIUS, 'read-only-storage'),
		entry(B.CONSTANTS, 'uniform'),
		entry(B.MASK, 'read-only-storage'),
		entry(B.GROUP, 'read-only-storage'),
		entry(B.PARAMS, 'uniform'),
		entry(B.FOUND, 'storage')
	]
};

/** One dots mark's search: its bind group, kept while the buffers it reads are the same. */
export class DotsPick {
	/** The mask the dots are drawn under, or null: every row is. */
	mask: { readonly buffer: GPUBuffer | null } | null = null;
	readonly #device: () => GPUDevice | null;
	readonly #renderer: () => BaseGPURenderer | null;
	#group: GPUBindGroup | null = null;
	#layout: GPUBindGroupLayout | null = null;
	#bound: (GPUBuffer | null)[] = [];
	#offset = -1;

	constructor(device: () => GPUDevice | null, renderer: () => BaseGPURenderer | null) {
		this.#device = device;
		this.#renderer = renderer;
	}

	/** PickSource.search. */
	search = (frame: PickFrame): boolean => {
		const device = this.#device();
		const renderer = this.#renderer();
		const kernel = renderer?.kernel(DOTS_PICK_KERNEL.name);
		if (!device || !renderer || !kernel) return false;
		// The buffers the draw reads now: a morph's resolved ones while one runs.
		const x = renderer.bufferFor(B.X);
		const y = renderer.bufferFor(B.Y);
		const radius = renderer.bufferFor(B.RADIUS);
		const constants = renderer.bufferFor(B.CONSTANTS);
		// Not masked, or not grouped: x stands in, never read.
		const mask = this.mask ? this.mask.buffer : x;
		const group = renderer.bufferFor(B.GROUP) ?? x;
		if (!x || !y || !radius || !constants || !mask || !group) return false;
		const immediates = frame.chart(renderer);
		if (!immediates) return false;
		const next = [x, y, radius, constants, mask, group, frame.params, frame.found];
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
				label: 'dots pick',
				layout: kernel.layout,
				entries: DOTS_PICK_KERNEL.bindings.map(({ binding }, i) => ({
					binding,
					resource:
						binding === B.PARAMS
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
