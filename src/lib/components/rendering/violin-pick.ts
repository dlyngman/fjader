/**
 * A violin's search for a pick (gpu/Picks). A curve has no shape a row, so each
 * bin is given its own stretch of it, from halfway to the bin before to halfway
 * to the one after: the row found is the curve's under the pointer and its
 * nearest bin at once. The edges are placed by the draw's own `spreadPx`, and
 * run straight between bins, where the draw may curve them by a pixel or so.
 *
 * Its rows are searched, not a transition's samples: while a curve travels, a
 * click finds the shape it is on its way to.
 *
 * Left out: a stretch too thin to see at its bin (a kde()'s tail goes on long
 * after its value could be told from 0), and a gap.
 */
import { NAN_WGSL } from '$lib/gpu/NanShaderLib';
import { PATH_WGSL } from '$lib/gpu/PathShaderLib';
import { pickSearchWgsl } from '$lib/gpu/pick-kernel';
import { bandSpreadWGSL, SPREAD_SIDE } from '$lib/gpu/sub-band';
import type { ComputeKernelConfig } from './BaseGPURenderer.svelte';
import { pickKernel } from './kernel-pick';

/** Device px: a curve thinner than this at a bin shows nothing to point at. */
const SEEN = 0.5;

/** Group 1: the fill's own bindings (AREA_BINDINGS), then the pick's. */
export interface ViolinBindings {
	dim: number;
	top: number;
	series: number;
	constants: number;
	spread: number;
}
export const VIOLIN_PICK = { PARAMS: 8, FOUND: 9 };

/** `band`: the axis whose bands the curves stand across. With the slot table, 5 storage buffers. */
export function violinPickKernel(
	band: 'x' | 'y',
	b: ViolinBindings,
	markConstants: string
): ComputeKernelConfig {
	const along = band === 'x' ? 'y' : 'x';
	const point = band === 'x' ? 'vec2f(across, along)' : 'vec2f(along, across)';
	const candidate = /* wgsl */ `
    ${markConstants}
    @group(1) @binding(${b.dim}) var<storage, read> dimValues: array<f32>;
    @group(1) @binding(${b.top}) var<storage, read> topValues: array<f32>;
    @group(1) @binding(${b.series}) var<storage, read> seriesValues: array<f32>;
    @group(1) @binding(${b.constants}) var<uniform> markConstants: MarkConstants;
    ${NAN_WGSL}
    ${PATH_WGSL}
    ${bandSpreadWGSL(band, b.spread)}

    // Row r's neighbour along its curve, or r itself at the curve's end.
    fn rowBeside(r: u32, ahead: bool) -> u32 {
      if (pathIsGrid()) {
        let step = markConstants.gridSeries;
        let bin = (r / step) % markConstants.gridBins;
        if (ahead) { return select(r, r + step, bin + 1u < markConstants.gridBins); }
        return select(r, r - step, bin > 0u);
      }
      if ((ahead && r + 1u >= pick.rows) || (!ahead && r == 0u)) { return r; }
      let n = select(r - 1u, r + 1u, ahead);
      return select(r, n, seriesValues[n] == seriesValues[r]);
    }

    fn hasRow(r: u32) -> bool {
      return !isNaN(dimValues[r]) && !isNaN(topValues[r]);
    }

    // Where a row's edges are: along the curve, then its top and its bottom across the band.
    fn edgesOf(r: u32) -> vec3f {
      let top = spreadPx(dimValues[r], topValues[r], seriesValues[r], true);
      let bottom = spreadPx(dimValues[r], topValues[r], seriesValues[r], false);
      return vec3f(top.${along}, top.${band}, bottom.${band});
    }

    // The square of the distance from the pointer to the curve between two such
    // places, straight edges: along it first, then across. 0 inside.
    fn stretch2(a: vec3f, b: vec3f) -> f32 {
      let p = vec2f(pick.pointer.${along}, pick.pointer.${band});
      let at = clamp(p.x, min(a.x, b.x), max(a.x, b.x));
      let t = select(0.0, (at - a.x) / (b.x - a.x), a.x != b.x);
      let here = mix(a.yz, b.yz, t);
      let across = max(max(min(here.x, here.y) - p.y, p.y - max(here.x, here.y)), 0.0);
      let along = p.x - at;
      return along * along + across * across;
    }

    fn candidate(r: u32) -> vec3f {
      if (!hasRow(r) || topValues[r] <= 0.0) { return vec3f(-1.0); }
      let own = edgesOf(r);
      if (!(abs(own.y - own.z) >= ${SEEN})) { return vec3f(-1.0); }
      var d2 = -1.0;
      for (var side = 0u; side < 2u; side++) {
        let n = rowBeside(r, side == 1u);
        if (n == r || !hasRow(n)) { continue; }
        let part = stretch2(own, 0.5 * (own + edgesOf(n)));
        d2 = select(min(d2, part), part, d2 < 0.0);
      }
      // The outer edge at this bin; of two, the one nearer the pointer.
      let mirrored = bandSpread.side == ${SPREAD_SIDE.mirror}u;
      let p = pick.pointer.${band};
      let across = select(own.y, own.z, mirrored && abs(p - own.z) < abs(p - own.y));
      let along = own.x;
      return vec3f(d2, ${point});
    }`;
	return pickKernel({
		code: pickSearchWgsl(
			{ group: 1, params: VIOLIN_PICK.PARAMS, found: VIOLIN_PICK.FOUND },
			candidate
		),
		storage: [b.dim, b.top, b.series],
		uniform: [b.constants, b.spread],
		params: VIOLIN_PICK.PARAMS,
		found: VIOLIN_PICK.FOUND
	});
}
