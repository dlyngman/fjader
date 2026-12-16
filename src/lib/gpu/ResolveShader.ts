import { isNanExpr } from './NanShaderLib';
import {
	invertExpr,
	invertReference,
	normalizeExpr,
	normalizeReference,
	type FoldScaleKind
} from './ScaleNormalize';
/**
 * The resolve kernel: `resolved[j] = mix(from[j], to[j], t)` over one range.
 *
 * Every animated thing on the GPU goes through this: a mark's morphing channels
 * and every band, point and ordinal colour scale's slot table. `from` and `to`
 * are bound to the compute pipeline; the render stages bind `resolved` alone.
 * So an animated channel REPLACES a vertex binding rather than adding one, and
 * animating any number of channels leaves that stage's budget where it was —
 * which is what makes this affordable on a mark that already uses 7 of the
 * default 8 storage buffers (Rects).
 *
 * ONE KERNEL FOR BOTH, because the two differ only in where a range starts. A
 * value channel is one mark's rows in buffers of their own, so it starts at 0.
 * The slot tables share one buffer, a block per scale, so each scale's
 * dispatch starts at its block's base. Each dispatch carries its own `t` as an
 * immediate, which is what lets several scales at different points in their
 * transitions resolve in one pass with no lookup of which block a thread is in.
 *
 * NaN, AND WHY IT SNAPS.
 *
 * The pipeline encodes SQL NULL as NaN — that is what `coalesce(expr::REAL,
 * 'NaN'::REAL)` is for, and it is why Arrow columns reach the GPU with no
 * validity bitmap. So a NaN can be on either side of a transition, and
 * `mix(NaN, x, t)` is NaN for every t: a row that is null in `from` and valid in
 * `to` would never appear, for the whole transition and after it. Silently, and
 * permanently.
 *
 * The choice here is that a NaN on EITHER side takes `to` immediately, with no
 * interpolation. Rationale, since the alternative is tempting:
 *
 * - **Interpolating from 0 instead would be wrong for half the channels.** For a
 *   bar's extent, growing from 0 is exactly right. For a scatter point's x
 *   position, 0 is a meaningless place to travel from — the point would fly in
 *   from the origin. The kernel does not know which kind of channel it holds, so
 *   it cannot pick.
 * - **The database is the right place to decide what absent means**, and it
 *   already does: the dense topN join coalesces an excluded category's measure
 *   to 0, so a departing bar shrinks 50 -> 0 through this kernel with no NaN
 *   involved at all. Enter and leave animate because SQL said 0, not because the
 *   shader guessed.
 * - So NaN here means "genuinely no value", and snapping is the honest answer:
 *   the row appears or disappears rather than animating through a number that
 *   was never in the data.
 *
 * A slot table never holds NaN, so for it the select does the other job below.
 *
 * EQUAL ENDS ARE RETURNED EXACTLY.
 *
 * WGSL defines `mix(a, b, t)` as `a * (1 - t) + b * t`, which in f32 need not
 * give back `a` when `b == a`: `mix(3, 3, 0.007)` is 2.9999998. A slot block's
 * count header is the same in both halves and the render stages read it with
 * `u32()`, which truncates — so an inexact mix drops the last id for that frame.
 * Metal happens to lower `mix` to `a + (b - a) * t`, exact here; Vulkan's FMix
 * is free not to. So equal ends take `b` explicitly: the count header, a hidden
 * id's -1, and every slot not moving in a reorder all come out exactly as
 * packed, whatever the driver. `mix` itself stays for the rest, because it is
 * exact at both t = 0 and t = 1, where `a + (b - a) * t` is not at t = 1.
 */

/** Threads per workgroup. 64 is the usual floor for good occupancy. */
export const RESOLVE_WORKGROUP = 64;

/** WebGPU's default limit on workgroups a dimension. */
const MAX_WORKGROUPS = 65535;

/**
 * Workgroups for a kernel over `count` elements: as many as they take, up to
 * what one dispatch may have. Past it (4,194,240 elements) a thread takes more
 * than one, a dispatch's threads apart: such a kernel loops by
 * `stridedLoop`. A dispatch over the limit is an error that loses the whole
 * frame, every chart's.
 */
export function workgroupsFor(count: number): number {
	return Math.min(MAX_WORKGROUPS, Math.ceil(count / RESOLVE_WORKGROUP));
}

/** The builtins a strided kernel's entry point takes. */
export const STRIDED_INPUTS = `@builtin(global_invocation_id) gid: vec3<u32>,
  @builtin(num_workgroups) groups: vec3<u32>`;

/** A strided kernel's loop: each of `count` elements, `name`, by one thread. */
export function stridedLoop(name: string, count: string): string {
	return `for (var ${name} = gid.x; ${name} < ${count}; ${name} += groups.x * ${RESOLVE_WORKGROUP}u)`;
}

/** Bytes of immediate data the kernel reads: `count`, `t`, `offset`. */
export const RESOLVE_IMMEDIATE_SIZE = 12;

/**
 * `count`, `t` and `offset` arrive as IMMEDIATES — set on the pass right before
 * each dispatch — rather than in a uniform buffer.
 *
 * A uniform would need one buffer per dispatch: queue writes all land before
 * any command in the submit, so one buffer rewritten between dispatches would
 * hand every dispatch the last one's values. Immediates are pass state, set in
 * command order, so each dispatch reads its own.
 */
export const RESOLVE_SHADER = /* wgsl */ `
requires immediate_address_space;

struct Params {
  // Elements in this range. The rest of the buffer is left alone.
  count: u32,
  // 0 -> from, 1 -> to. Shared by every element of the range.
  t: f32,
  // Where the range starts, in all three buffers alike.
  offset: u32,
};

@group(0) @binding(0) var<storage, read>       valueFrom: array<f32>;
@group(0) @binding(1) var<storage, read>       valueTo:   array<f32>;
@group(0) @binding(2) var<storage, read_write> resolved:  array<f32>;
var<immediate> params: Params;

@compute @workgroup_size(${RESOLVE_WORKGROUP})
fn main(
  ${STRIDED_INPUTS}
) {
  ${stridedLoop('i', 'params.count')} {
    let j = params.offset + i;
    let a = valueFrom[j];
    let b = valueTo[j];
    // A NaN on either side means one end of this transition is not a number, so
    // there is nothing to interpolate along. Take the destination and be done.
    // Note the test has to be explicit, and on the bits: mix() would silently
    // propagate a NaN, and a compiler may fold a float test like a != a to false.
    // Equal ends take b too, so they come out exact on any driver — see above.
    let takeTo = a == b || ${isNanExpr('a')} || ${isNanExpr('b')};
    resolved[j] = select(mix(a, b, params.t), b, takeTo);
  }
}
`;

/**
 * The same expression in JS, and the reason it exists.
 *
 * Logic that lives only in WGSL is reachable only through a device, so the
 * formula is written here too and the shader is asserted against it. If this
 * changes, the WGSL changes in the same commit and the comparison test fails if
 * it does not.
 */
export function resolveReference(
	valueFrom: Float32Array,
	valueTo: Float32Array,
	t: number,
	count: number,
	out: Float32Array,
	offset: number = 0
): Float32Array {
	for (let j = offset; j < offset + count; j++) {
		const a = valueFrom[j];
		const b = valueTo[j];
		out[j] = a === b || Number.isNaN(a) || Number.isNaN(b) ? b : a + (b - a) * t;
	}
	return out;
}

export interface ResolvePipeline {
	pipeline: GPUComputePipeline;
	layout: GPUBindGroupLayout;
}

const PIPELINES = new WeakMap<GPUDevice, ResolvePipeline>();

/**
 * One resolve pipeline per device, shared by every caller: the kernel does not
 * know what it is resolving.
 *
 * An explicit layout rather than 'auto', so the immediate range is stated here
 * and not left to how a default layout infers it.
 */
export function resolvePipelineFor(device: GPUDevice): ResolvePipeline {
	let entry = PIPELINES.get(device);
	if (!entry) {
		const stage = GPUShaderStage.COMPUTE;
		const layout = device.createBindGroupLayout({
			label: 'resolve',
			entries: [
				{ binding: 0, visibility: stage, buffer: { type: 'read-only-storage' } },
				{ binding: 1, visibility: stage, buffer: { type: 'read-only-storage' } },
				{ binding: 2, visibility: stage, buffer: { type: 'storage' } }
			]
		});
		const pipeline = device.createComputePipeline({
			label: 'resolve',
			layout: device.createPipelineLayout({
				label: 'resolve',
				bindGroupLayouts: [layout],
				immediateSize: RESOLVE_IMMEDIATE_SIZE
			}),
			compute: {
				module: device.createShaderModule({ label: 'resolve', code: RESOLVE_SHADER }),
				entryPoint: 'main'
			}
		});
		entry = { pipeline, layout };
		PIPELINES.set(device, entry);
	}
	return entry;
}

/**
 * THE PIXEL-SPACE RESOLVE, for a channel measured on a continuous scale.
 *
 *   resolved = invert(now, mix(normalize(fromP, from), normalize(toP, to), t))
 *
 * `from` was drawn under the scale's params `fromP` (captured when `from` was
 * set: a snap, a fold, a remap). `to` is placed under `toP`: the TARGET domain
 * while the scale runs a unit-change tween (`LinearScaleState.tween`), this
 * frame's otherwise. The mix is drawn under this frame's params, `now`.
 *
 * Mixing POSITIONS, not values, keeps the morph linear in pixels while the
 * scale moves; placing `to` under the target, not under `now`, keeps it from
 * chasing a moving end point. On a tween every value on the scale, static or
 * morphing, then travels from where it was drawn to where the target puts it
 * on the scale's own progress (`t` = the channel's share of it, `g`), so a
 * pure change of unit holds a bar's height exactly. Against `now` instead,
 * bars dipped to 79% mid-way on a 7 d → 1 d rebin.
 *
 * `t` is NOT clamped: a tween's progress can overshoot 1 (or dip below 0)
 * and the axis extrapolates with it, so the bar does too. The caller says
 * when a value has landed (`land`): it then takes `to` itself, not through
 * the round trip, so a finished value carries no f32 rounding whatever the
 * domain does afterwards. A NaN on either side takes `to` as in the plain
 * resolve, and so does a degenerate current domain (no width to place a
 * value in).
 *
 * TWO KINDS OF SCALE. `from` may have been drawn under another kind of scale
 * than the one the channel is measured on now (a scatter's x switched from a
 * linear column to a log one, or its axis from linear to log): `fromKind`
 * places `from`, `toKind` places `to` and inverts the mix, under `now`. The
 * position stays linear in pixels across the change. Where the two differ, a
 * value at or below 0 on a log side has no place on it (the draw puts it far
 * off the plot): it takes `to` at once, so it appears where it lands, or
 * leaves the plot, rather than streaking in from or out to that far edge. A
 * single kind compiles to the same shader as before.
 *
 * Immediates: `count`, `t`, `offset`, `land`, then `fromP`, `toP` and `now`
 * as the draw passes pack a scale (64 B). The kinds are compiled in: one
 * pipeline per pair (scaledResolvePipelineFor).
 */
export const SCALED_RESOLVE_IMMEDIATE_SIZE = 64;

/** The mixed-kind sides with no place on their log scale: `a` or `b` at or below 0. */
function offLogExpr(fromKind: FoldScaleKind, toKind: FoldScaleKind): string {
	if (fromKind === toKind) return '';
	return (fromKind === 'log' ? ' || a <= 0.0' : '') + (toKind === 'log' ? ' || b <= 0.0' : '');
}

export function scaledResolveShader(
	fromKind: FoldScaleKind,
	toKind: FoldScaleKind = fromKind
): string {
	return /* wgsl */ `
requires immediate_address_space;

struct ScaleParam {
  p1: f32,
  p2: f32,
  p3: f32,
  p4: f32,
};

struct Params {
  count: u32,
  t: f32,
  offset: u32,
  land: u32,
  fromP: ScaleParam,
  toP: ScaleParam,
  now: ScaleParam,
};

@group(0) @binding(0) var<storage, read>       valueFrom: array<f32>;
@group(0) @binding(1) var<storage, read>       valueTo:   array<f32>;
@group(0) @binding(2) var<storage, read_write> resolved:  array<f32>;
var<immediate> params: Params;

@compute @workgroup_size(${RESOLVE_WORKGROUP})
fn main(
  ${STRIDED_INPUTS}
) {
  let fromP = params.fromP;
  let toP = params.toP;
  let now = params.now;
  ${stridedLoop('i', 'params.count')} {
    let j = params.offset + i;
    let a = valueFrom[j];
    let b = valueTo[j];
    let position = mix(${normalizeExpr(fromKind, 'a', 'fromP')}, ${normalizeExpr(toKind, 'b', 'toP')}, params.t);
    let takeTo = params.land != 0u || ${isNanExpr('a')} || ${isNanExpr('b')} || now.p3 == 0.0${offLogExpr(fromKind, toKind)};
    resolved[j] = select(${invertExpr(toKind, 'position', 'now')}, b, takeTo);
  }
}
`;
}

/**
 * The pixel-space resolve in JS, asserted against the kernel's intent. Params
 * as `[p1, p2, p3, p4]`. `kind`: one kind, or `[fromKind, toKind]`.
 */
export function scaledResolveReference(
	kind: FoldScaleKind | readonly [FoldScaleKind, FoldScaleKind],
	valueFrom: ArrayLike<number>,
	valueTo: ArrayLike<number>,
	t: number,
	fromP: ArrayLike<number>,
	toP: ArrayLike<number>,
	now: ArrayLike<number>,
	out: Float32Array,
	land = false
): Float32Array {
	const fromKind = typeof kind === 'string' ? kind : kind[0];
	const toKind = typeof kind === 'string' ? kind : kind[1];
	const mixed = fromKind !== toKind;
	for (let j = 0; j < valueTo.length; j++) {
		const a = valueFrom[j];
		const b = valueTo[j];
		const offLog = mixed && ((fromKind === 'log' && a <= 0) || (toKind === 'log' && b <= 0));
		if (land || Number.isNaN(a) || Number.isNaN(b) || now[2] === 0 || offLog) {
			out[j] = b;
			continue;
		}
		const position =
			(1 - t) * normalizeReference(fromKind, a, fromP) + t * normalizeReference(toKind, b, toP);
		out[j] = invertReference(toKind, position, now);
	}
	return out;
}

const SCALED_PIPELINES = new WeakMap<
	GPUDevice,
	{ layout: GPUBindGroupLayout; byKinds: Map<string, ResolvePipeline> }
>();

/**
 * One pixel-space resolve pipeline per device and pair of kinds (`from`'s,
 * then the channel's; one kind: both), shared by every mark and built on
 * first use: at most nine. They share one bind group layout, so a channel's
 * bind group outlives a change of kinds.
 */
export function scaledResolvePipelineFor(
	device: GPUDevice,
	fromKind: FoldScaleKind,
	toKind: FoldScaleKind = fromKind
): ResolvePipeline {
	let perDevice = SCALED_PIPELINES.get(device);
	if (!perDevice) {
		const stage = GPUShaderStage.COMPUTE;
		const layout = device.createBindGroupLayout({
			label: 'resolve-scaled',
			entries: [
				{ binding: 0, visibility: stage, buffer: { type: 'read-only-storage' } },
				{ binding: 1, visibility: stage, buffer: { type: 'read-only-storage' } },
				{ binding: 2, visibility: stage, buffer: { type: 'storage' } }
			]
		});
		perDevice = { layout, byKinds: new Map() };
		SCALED_PIPELINES.set(device, perDevice);
	}
	const key = fromKind === toKind ? fromKind : `${fromKind}-${toKind}`;
	let entry = perDevice.byKinds.get(key);
	if (!entry) {
		const label = `resolve-${key}`;
		const layout = perDevice.layout;
		const pipeline = device.createComputePipeline({
			label,
			layout: device.createPipelineLayout({
				label,
				bindGroupLayouts: [layout],
				immediateSize: SCALED_RESOLVE_IMMEDIATE_SIZE
			}),
			compute: {
				module: device.createShaderModule({ label, code: scaledResolveShader(fromKind, toKind) }),
				entryPoint: 'main'
			}
		});
		entry = { pipeline, layout };
		perDevice.byKinds.set(key, entry);
	}
	return entry;
}
