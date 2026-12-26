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
import type { BaseGPURenderer } from './BaseGPURenderer.svelte';
import type { PickSearch } from '$lib/gpu/Picks';
import { pickSearchWgsl } from '$lib/gpu/pick-kernel';
import { KernelPick, pickKernel } from './kernel-pick';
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

/** The search, for `InitConfig.kernels`: with the slot table, 7 storage buffers. */
export const DOTS_PICK_KERNEL = pickKernel({
	code: pickSearchWgsl({ group: 1, params: B.PARAMS, found: B.FOUND }, CANDIDATE_WGSL),
	storage: [B.X, B.Y, B.RADIUS, B.MASK, B.GROUP],
	uniform: [B.CONSTANTS],
	params: B.PARAMS,
	found: B.FOUND
});

/** One dots mark's search. */
export class DotsPick {
	/** The mask the dots are drawn under, or null: every row is. */
	mask: { readonly buffer: GPUBuffer | null } | null = null;
	readonly search: PickSearch;

	constructor(device: () => GPUDevice | null, renderer: () => BaseGPURenderer | null) {
		this.search = new KernelPick({
			kernel: DOTS_PICK_KERNEL,
			params: B.PARAMS,
			found: B.FOUND,
			device,
			renderer,
			buffer: (binding, r) => {
				// Not masked, or not grouped: x stands in, never read.
				if (binding === B.MASK) return this.mask ? this.mask.buffer : r.bufferFor(B.X);
				return r.bufferFor(binding) ?? (binding === B.GROUP ? r.bufferFor(B.X) : null);
			}
		}).search;
	}
}
