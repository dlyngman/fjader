/**
 * A grouped rule's or tick's search for a pick (gpu/Picks): each row's line in
 * its sub-band, placed by the draw's own code.
 *
 * A line is a pixel or two wide and often lies on a box (a median), which would
 * always be nearer: so within LINE_HIT of it is ON it, and it wins as what is
 * drawn on top does.
 */
import { isNanExpr } from '$lib/gpu/NanShaderLib';
import { pickSearchWgsl } from '$lib/gpu/pick-kernel';
import type { ComputeKernelConfig } from './BaseGPURenderer.svelte';
import { pickKernel, SEEN } from './kernel-pick';

/** CSS px either side of a line that count as on it. */
export const LINE_HIT = 4;

export const RULES_PICK = { GROUP: 7, PARAMS: 8, FOUND: 9 };

/** With the slot table, 6 storage buffers for a line with an extent. */
export function rulesPickKernel(o: {
	/** The line's own axis, and the one it runs along. */
	axis: 'x' | 'y';
	hasExtent: boolean;
	bindings: { position: number; extent0: number; extent1: number; constants: number };
	/** The mark's constants and the sub-band lookup. */
	shared: string;
	/** From `scaled…` and `groupId` to `at…`, `from…` and `to…`, as the draw has it. */
	place: string;
}): ComputeKernelConfig {
	const { axis: P, hasExtent, bindings: b } = o;
	const Q = P === 'x' ? 'y' : 'x';
	const [PU, QU] = [P.toUpperCase(), Q.toUpperCase()];
	const point = (own: string, along: string) =>
		P === 'x' ? `vec2f(${own}, ${along})` : `vec2f(${along}, ${own})`;
	const candidate = /* wgsl */ `
    ${o.shared}
    @group(1) @binding(${b.position}) var<storage, read> ${P}Values: array<f32>;
    ${hasExtent ? `@group(1) @binding(${b.extent0}) var<storage, read> ${Q}0Values: array<f32>;` : ''}
    ${hasExtent ? `@group(1) @binding(${b.extent1}) var<storage, read> ${Q}1Values: array<f32>;` : ''}
    @group(1) @binding(${b.constants}) var<uniform> markConstants: MarkConstants;
    @group(1) @binding(${RULES_PICK.GROUP}) var<storage, read> groupIds: array<f32>;

    fn candidate(row: u32) -> vec3f {
      let groupId = groupIds[row];
      let ${P} = ${P}Values[row];
      ${
				hasExtent
					? `let ${Q}0 = ${Q}0Values[row];
      let ${Q}1 = ${Q}1Values[row];`
					: ''
			}
      {{${PU}_AXIS_LOGIC}}
      ${hasExtent ? `{{${QU}_AXIS_LOGIC}}` : ''}
      ${o.place}
      ${
				hasExtent
					? `let middle = (from${QU} + to${QU}) * 0.5;
      let reach = abs(to${QU} - from${QU}) * 0.5 * markConstants.extentSpan;`
					: `let middle = frameUniforms.resolution.${Q} * 0.5;
      let reach = middle;`
			}
      // No value, or no length to see. Not a test for 0: two equal ends can come
      // out a rounding error apart.
      if (${isNanExpr(`at${PU}`)} || ${isNanExpr('reach')} || reach < ${SEEN / 2}) { return vec3f(-1.0); }
      let along = clamp(pick.pointer.${Q}, middle - reach, middle + reach);
      let place = ${point(`at${PU}`, 'along')};
      let hit = max(markConstants.strokeWidth * 0.5, ${LINE_HIT.toFixed(1)}) * frameUniforms.devicePixelRatio;
      let d = max(distance(place, pick.pointer) - hit, 0.0);
      return vec3f(d * d, place);
    }`;
	return pickKernel({
		code: pickSearchWgsl(
			{ group: 1, params: RULES_PICK.PARAMS, found: RULES_PICK.FOUND },
			candidate
		),
		storage: [b.position, ...(hasExtent ? [b.extent0, b.extent1] : []), RULES_PICK.GROUP],
		uniform: [b.constants],
		params: RULES_PICK.PARAMS,
		found: RULES_PICK.FOUND
	});
}
