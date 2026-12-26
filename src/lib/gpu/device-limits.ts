/**
 * What a buffer and a dispatch may hold. Every chart's work goes in one submit
 * a frame, and one bind group or dispatch over a limit rejects it: every chart
 * stops drawing. So sizes are held to the limits before anything is encoded.
 *
 * No higher limits are asked for (GPUCoordinator), so these are WebGPU's
 * defaults on every device: 128 MiB a storage binding, 256 MiB a buffer.
 */

/** The limits a buffer's size is held to: of a GPUDevice's. */
export interface BufferLimits {
	readonly maxBufferSize: number;
	readonly maxStorageBufferBindingSize: number;
}

const DEFAULTS: BufferLimits = {
	maxBufferSize: 256 * 1024 * 1024,
	maxStorageBufferBindingSize: 128 * 1024 * 1024
};

/** The most workgroups a dispatch may have on an axis. The least any device has: a shader may hold it. */
export const MAX_WORKGROUPS = 65535;

/** The most bytes a storage buffer bound whole may have. */
export function maxStorageBytes(device: { readonly limits?: BufferLimits }): number {
	const { maxBufferSize, maxStorageBufferBindingSize } = device.limits ?? DEFAULTS;
	return Math.min(maxBufferSize, maxStorageBufferBindingSize);
}

/** The most rows of `rowBytes` each that such a buffer holds. */
export function maxStorageRows(device: { readonly limits?: BufferLimits }, rowBytes = 4): number {
	return Math.floor(maxStorageBytes(device) / rowBytes);
}

/**
 * The most rows a kernel places, a workgroup of `workgroup` rows each, into
 * records of `recordBytes`. At 32 bytes and 64 rows a buffer holds 64 more than
 * one dispatch reaches.
 */
export function maxPlacedRows(
	device: { readonly limits?: BufferLimits },
	recordBytes: number,
	workgroup: number
): number {
	return Math.min(maxStorageRows(device, recordBytes), MAX_WORKGROUPS * workgroup);
}

const BLOCK = 256;

/**
 * The size for a buffer that needs `needed` bytes now: half as much again, so
 * that it is not made again for a few rows more, but never past what may be
 * bound. A caller asks for no more than that itself (maxStorageBytes).
 */
export function grownBytes(needed: number, device: { readonly limits?: BufferLimits }): number {
	const grown = Math.ceil((needed * 1.5) / BLOCK) * BLOCK;
	const most = Math.floor(maxStorageBytes(device) / BLOCK) * BLOCK;
	return Math.max(Math.ceil(needed / 4) * 4, Math.min(grown, most));
}

/**
 * Dispatch `groups` workgroups of a kernel over rows, in lines of
 * MAX_WORKGROUPS: a row is `rowOfWGSL`'s, and the threads past the last row do
 * nothing, as those of a last workgroup do.
 */
export function dispatchLines(pass: GPUComputePassEncoder, groups: number): void {
	if (groups <= MAX_WORKGROUPS) pass.dispatchWorkgroups(groups);
	else pass.dispatchWorkgroups(MAX_WORKGROUPS, Math.ceil(groups / MAX_WORKGROUPS));
}

/** WGSL: `rowOf(gid)`, the row of a thread in a dispatch of `dispatchLines`, by `global_invocation_id`. */
export function rowOfWGSL(workgroupSize: number): string {
	return `fn rowOf(gid: vec3<u32>) -> u32 { return gid.y * ${MAX_WORKGROUPS * workgroupSize}u + gid.x; }`;
}
