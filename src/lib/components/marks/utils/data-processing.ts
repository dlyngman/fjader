import { isColorConstant } from '$lib/scales/color-utils';

export type SourceType = 'constant' | 'constant-color' | 'array' | 'float32array' | 'sql';

export function getSourceType(value: unknown): SourceType {
	if (typeof value === 'number') return 'constant';
	if (typeof value === 'string' && isColorConstant(value)) return 'constant-color';
	if (Array.isArray(value)) return 'array';
	if (value instanceof Float32Array) return 'float32array';
	return 'sql';
}

export function buildSelectFromChannels(
	channels: Record<string, unknown>
): Record<string, unknown> {
	const select: Record<string, unknown> = {};

	for (const [key, value] of Object.entries(channels)) {
		if (value !== undefined && getSourceType(value) === 'sql') {
			select[key] = value;
		}
	}

	return select;
}

export function buildConstantsFromChannels(
	channels: Record<string, unknown>
): Record<string, number> | null {
	let constants: Record<string, number> | null = null;
	for (const [key, value] of Object.entries(channels)) {
		if (typeof value === 'number') {
			if (!constants) constants = {};
			constants[key] = value;
		}
	}
	return constants;
}
