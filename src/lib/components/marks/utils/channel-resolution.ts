import type { DataAccessor } from '$lib/data/DataAccessor';
import type { AnyScaleState } from '$lib/scales';
import type { BandScaleState } from '$lib/scales/BandScaleState.svelte';
import { isCategoricalScale } from '$lib/scales/scale-categories';
import { f32ForGpu } from '$lib/gpu/f32-fallback';

type ArrayLike = Float32Array | Int32Array | Uint32Array | number[] | string[];

interface ResolveChannelParams {
	value: unknown;
	channel?: string;
	dataAccessor?: DataAccessor;
	tryColumns?: string[];
	instanceCount: number;
	fallback?: number;
}

interface ResolveChannelDataParams extends ResolveChannelParams {
	scaleState?: AnyScaleState;
	scaleType?: string;
	markId?: string;
}

/**
 * Resolves a channel prop to raw data array.
 *
 * Resolution priority (CRITICAL - order matters!):
 * 1. Transform Overrides (tryColumns) - e.g., 'x0' from stack transform
 * 2. Direct Array/TypedArray Props - e.g., x={[1,2,3]} for No-DB mode
 * 3. Constant Numeric Props - e.g., x1={0} for baseline
 * 4. Default Data Column (channel) - e.g., 'x1' from SQL query
 * 5. Fallback Value - e.g., alpha defaults to 0.8
 */
export function resolveChannel({
	value,
	channel,
	dataAccessor,
	tryColumns,
	instanceCount,
	fallback
}: ResolveChannelParams): ArrayLike | null {
	if (!instanceCount) return null;

	// 1. Transform Overrides
	if (dataAccessor && tryColumns) {
		for (const col of tryColumns) {
			const data = dataAccessor.getColumn(col);
			if (data) {
				return data as ArrayLike;
			}
		}
	}

	// 2. Direct Array/TypedArray Prop
	if (Array.isArray(value) || ArrayBuffer.isView(value)) {
		if ((value as ArrayLike).length !== instanceCount) {
			throw new Error(
				`Channel array length mismatch: expected ${instanceCount} items, got ${(value as ArrayLike).length}. ` +
					`Each channel must have the same length as the instance count.`
			);
		}
		return value as ArrayLike;
	}

	// 3. Constant Numeric Prop
	if (typeof value === 'number') {
		const arr = new Float32Array(instanceCount);
		arr.fill(value);
		return arr;
	}

	// 4. Default Data Column
	if (dataAccessor && channel) {
		const data = dataAccessor.getColumn(channel);
		if (data) return data as ArrayLike;
	}

	// 5. Fallback
	if (fallback !== undefined) {
		const arr = new Float32Array(instanceCount);
		arr.fill(fallback);
		return arr;
	}

	return null;
}

/**
 * The one value a channel has for every row, or null when it has a value a
 * row: `resolveChannel`'s priority, without making the array. A renderer that
 * reads a channel by stride takes a constant as ONE element.
 */
export function resolveConstantChannel({
	value,
	channel,
	dataAccessor,
	tryColumns,
	fallback
}: Omit<ResolveChannelParams, 'instanceCount'>): number | null {
	if (dataAccessor && tryColumns) {
		for (const col of tryColumns) if (dataAccessor.hasColumn(col)) return null;
	}
	if (Array.isArray(value) || ArrayBuffer.isView(value)) return null;
	if (typeof value === 'number') return value;
	if (dataAccessor && channel && dataAccessor.hasColumn(channel)) return null;
	return fallback ?? null;
}

/**
 * A query column's rows for the GPU: the Float32Array a mark's read gives, as
 * it is. Anything else is refused and said (f32ForGpu), under `where`: null.
 */
export function toFloat32(
	data: globalThis.ArrayLike<unknown> | null,
	where = 'a channel'
): Float32Array | null {
	if (!data) return null;
	return f32ForGpu(data, where);
}

/**
 * Resolve channel data for GPU rendering in one call.
 * Combines resolveChannel() + optional band/point scale mapping + toFloat32().
 */
export function resolveChannelData({
	value,
	channel,
	dataAccessor,
	tryColumns,
	instanceCount,
	fallback,
	scaleState,
	scaleType,
	markId
}: ResolveChannelDataParams): Float32Array | null {
	if (!instanceCount) return null;
	const raw = resolveChannel({ value, channel, dataAccessor, tryColumns, instanceCount, fallback });
	if (!raw) return null;
	const where = `${markId ?? 'a mark'}:${channel ?? tryColumns?.join('|') ?? 'a channel'}`;
	// An array the caller gave as a prop (`x={[1, 2, 3]}`, with no table) is
	// its own data, made a Float32Array once. A query's column is not: it is
	// one already, or it is refused.
	const forGpu = (data: globalThis.ArrayLike<unknown>): Float32Array | null =>
		raw !== value
			? toFloat32(data, where)
			: data instanceof Float32Array
				? data
				: new Float32Array(data as number[]);

	if (isCategoricalScale(scaleType) && scaleState && 'processDataForGPU' in scaleState) {
		return forGpu(
			(scaleState as BandScaleState).processDataForGPU(raw as string[] | Float32Array, markId)
		);
	}

	return forGpu(raw);
}

export function computeInstanceCount(
	data: { length: number } | null,
	...fallbackArrays: unknown[]
): number {
	if (data?.length) return data.length;
	for (const arr of fallbackArrays) {
		if (Array.isArray(arr) || ArrayBuffer.isView(arr)) return (arr as ArrayLike).length;
	}
	return 0;
}
