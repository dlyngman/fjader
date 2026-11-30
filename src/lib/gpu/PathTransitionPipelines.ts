import {
	EXTRACT_BINDINGS,
	EXTRACT_PARAMS_BYTES,
	MERGE_BINDINGS,
	MERGE_PARAMS_BYTES,
	PACK_BINDINGS,
	PACK_PARAMS_BYTES,
	extractShader,
	mergeShader,
	packShader,
	type ExtractLayout,
	type ExtractVariant,
	type MergePart,
	type MergeVariant,
	type PackVariant,
	type PathScale
} from './PathTransitionShader';

/**
 * The transition kernels as pipelines: a bind group layout written out per
 * variant (never `auto`, which drops a binding the shader happens not to
 * read), the pipeline, and the params each dispatch reads, packed as the
 * WGSL structs lay them out.
 *
 * One dispatch a kernel: a workgroup per slot (`workgroup_size(1)`), since
 * each slot is one sequential walk.
 */

export interface KernelPipeline {
	pipeline: GPUComputePipeline;
	layout: GPUBindGroupLayout;
}

const uniform = (binding: number): GPUBindGroupLayoutEntry => ({
	binding,
	visibility: GPUShaderStage.COMPUTE,
	buffer: { type: 'uniform' }
});
const reads = (binding: number): GPUBindGroupLayoutEntry => ({
	binding,
	visibility: GPUShaderStage.COMPUTE,
	buffer: { type: 'read-only-storage' }
});
const writes = (binding: number): GPUBindGroupLayoutEntry => ({
	binding,
	visibility: GPUShaderStage.COMPUTE,
	buffer: { type: 'storage' }
});

/** The bindings extract's shader declares for `v`, in binding order. */
export function extractLayoutEntries(v: ExtractVariant): GPUBindGroupLayoutEntry[] {
	const B = EXTRACT_BINDINGS;
	const entries = [
		uniform(B.PARAMS),
		writes(B.OUT),
		reads(B.SLOT_SERIES),
		reads(B.DIM),
		reads(B.A),
		reads(B.SERIES)
	];
	if (v.area) entries.push(reads(B.B));
	if (v.colour) entries.push(reads(B.COLOUR));
	// A grid's facet is in its row arithmetic: only runs read the column.
	if (v.faceted && v.layout === 'runs') entries.push(reads(B.FACET));
	return entries;
}

/** The bindings merge's shader declares for `v` and `part`, in binding order. */
export function mergeLayoutEntries(v: MergeVariant, part: MergePart): GPUBindGroupLayoutEntry[] {
	const B = MERGE_BINDINGS;
	const entries = [uniform(B.PARAMS), reads(B.OLD), reads(B.NEW)];
	if (part === 'dims') {
		entries.push(writes(B.FROM_DIM), writes(B.COLOUR), writes(B.TO_DIM));
	} else {
		entries.push(writes(B.FROM_A), writes(B.TO_A));
		if (v.area) entries.push(writes(B.FROM_B), writes(B.TO_B));
	}
	return entries;
}

/** The bindings pack's shader declares for `v`, in binding order. */
export function packLayoutEntries(v: PackVariant): GPUBindGroupLayoutEntry[] {
	const B = PACK_BINDINGS;
	const entries = [
		uniform(B.PARAMS),
		writes(B.OUT),
		reads(B.SLOT_MAP),
		reads(B.DIM),
		reads(B.A),
		reads(B.COLOUR)
	];
	if (v.area) entries.push(reads(B.B));
	return entries;
}

const PACK = new WeakMap<GPUDevice, Map<string, KernelPipeline>>();
const EXTRACT = new WeakMap<GPUDevice, Map<string, KernelPipeline>>();
const MERGE = new WeakMap<GPUDevice, Map<string, KernelPipeline>>();

function build(
	device: GPUDevice,
	label: string,
	code: string,
	entries: GPUBindGroupLayoutEntry[]
): KernelPipeline {
	const layout = device.createBindGroupLayout({ label, entries });
	const pipeline = device.createComputePipeline({
		label,
		layout: device.createPipelineLayout({ label, bindGroupLayouts: [layout] }),
		compute: { module: device.createShaderModule({ label, code }), entryPoint: 'main' }
	});
	return { pipeline, layout };
}

function cached(
	cache: WeakMap<GPUDevice, Map<string, KernelPipeline>>,
	device: GPUDevice,
	key: string,
	make: () => KernelPipeline
): KernelPipeline {
	let perDevice = cache.get(device);
	if (!perDevice) cache.set(device, (perDevice = new Map()));
	let found = perDevice.get(key);
	if (!found) perDevice.set(key, (found = make()));
	return found;
}

export function extractPipelineFor(device: GPUDevice, v: ExtractVariant): KernelPipeline {
	const key = `${v.curve}|${v.swap}|${v.dimKind}|${v.valueKind}|${v.layout}|${v.area}|${v.colour}|${v.faceted}`;
	return cached(EXTRACT, device, key, () =>
		build(device, `path-extract-${key}`, extractShader(v), extractLayoutEntries(v))
	);
}

export function mergePipelineFor(
	device: GPUDevice,
	v: MergeVariant,
	part: MergePart
): KernelPipeline {
	const key = `${v.dimKind}|${v.valueKind}|${v.area}|${v.area && (v.seam ?? false)}|${part}`;
	return cached(MERGE, device, key, () =>
		build(device, `path-merge-${key}`, mergeShader(v, part), mergeLayoutEntries(v, part))
	);
}

export function packPipelineFor(device: GPUDevice, v: PackVariant): KernelPipeline {
	const key = `${v.dimKind}|${v.valueKind}|${v.area}`;
	return cached(PACK, device, key, () =>
		build(device, `path-pack-${key}`, packShader(v), packLayoutEntries(v))
	);
}

/**
 * Pack's uniform: 32 bytes. `slots` are the new transition's; `inStride` the
 * samples' per slot, `outStride` the vertices'.
 */
export function packPackParams(
	params: { slots: number; inStride: number; outStride: number; dimC: number; valueC: number },
	out: ArrayBuffer = new ArrayBuffer(PACK_PARAMS_BYTES)
): ArrayBuffer {
	const view = new DataView(out);
	view.setUint32(0, params.slots, true);
	view.setUint32(4, params.inStride, true);
	view.setUint32(8, params.outStride, true);
	view.setUint32(12, 0, true);
	view.setFloat32(16, params.dimC, true);
	view.setFloat32(20, params.valueC, true);
	view.setFloat32(24, 0, true);
	view.setFloat32(28, 0, true);
	return out;
}

/** What one extract dispatch reads, beside its buffers. */
export interface ExtractParams {
	pointCount: number;
	seriesSlots: number;
	facets: number;
	stride: number;
	layout: ExtractLayout;
	segCap: number;
	dimScale: PathScale;
	valueScale: PathScale;
}

/** `params` as extract's uniform: 80 bytes, into `out` (or a new buffer). */
export function packExtractParams(
	params: ExtractParams,
	out: ArrayBuffer = new ArrayBuffer(EXTRACT_PARAMS_BYTES)
): ArrayBuffer {
	const view = new DataView(out);
	const LE = true;
	const grid = params.layout.kind === 'grid' ? params.layout : null;
	view.setUint32(0, params.pointCount, LE);
	view.setUint32(4, params.seriesSlots, LE);
	view.setUint32(8, params.facets, LE);
	view.setUint32(12, params.stride, LE);
	view.setUint32(16, grid?.bins ?? 0, LE);
	view.setUint32(20, grid?.series ?? 0, LE);
	view.setUint32(24, params.segCap, LE);
	view.setUint32(28, 0, LE);
	const scale = (at: number, s: PathScale) => {
		for (let k = 0; k < 4; k++) view.setFloat32(at + k * 4, s.p[k], LE);
	};
	scale(32, params.dimScale);
	scale(48, params.valueScale);
	view.setFloat32(64, params.dimScale.px0, LE);
	view.setFloat32(68, params.dimScale.pxLen, LE);
	view.setFloat32(72, params.valueScale.px0, LE);
	view.setFloat32(76, params.valueScale.pxLen, LE);
	return out;
}

/**
 * Merge's uniform: 48 bytes. `dimC` and `valueC` are the symlog constants;
 * `oldValue` and `newValue` the value scale's `[p1, p3]` as each side is
 * drawn under it (left out: one domain for both).
 */
export function packMergeParams(
	params: {
		slots: number;
		stride: number;
		dimC: number;
		valueC: number;
		oldValue?: readonly [number, number];
		newValue?: readonly [number, number];
		/** The series slots of a facet, for a seam; left out, one facet. */
		seriesSlots?: number;
	},
	out: ArrayBuffer = new ArrayBuffer(MERGE_PARAMS_BYTES)
): ArrayBuffer {
	const view = new DataView(out);
	view.setUint32(0, params.slots, true);
	view.setUint32(4, params.stride, true);
	view.setFloat32(8, params.dimC, true);
	view.setFloat32(12, params.valueC, true);
	view.setFloat32(16, params.oldValue?.[0] ?? 0, true);
	view.setFloat32(20, params.oldValue?.[1] ?? 0, true);
	view.setFloat32(24, params.newValue?.[0] ?? 0, true);
	view.setFloat32(28, params.newValue?.[1] ?? 0, true);
	view.setUint32(32, params.seriesSlots ?? params.slots, true);
	view.setUint32(36, 0, true);
	view.setUint32(40, 0, true);
	view.setUint32(44, 0, true);
	return out;
}
