import { describe, it, expect, beforeAll } from 'vitest';
import {
	extractLayoutEntries,
	mergeLayoutEntries,
	packLayoutEntries,
	packExtractParams,
	packMergeParams,
	packPackParams
} from './PathTransitionPipelines';
import {
	EXTRACT_PARAMS_BYTES,
	MERGE_PARAMS_BYTES,
	PACK_PARAMS_BYTES,
	extractShader,
	mergeShader,
	packShader,
	type ExtractVariant
} from './PathTransitionShader';
import { CURVE_CONFIGS } from './CurveShaderLib';
import type { CurveType } from '$lib/types';

/**
 * The transition kernels' bind group layouts are written out, not `auto`, and
 * their params are packed by hand: both must say what the WGSL says.
 */

beforeAll(() => {
	(globalThis as Record<string, unknown>).GPUShaderStage ??= { COMPUTE: 4 };
});

/** The bindings a shader declares: number and how each is bound. */
function declared(wgsl: string): { binding: number; type: string }[] {
	const out: { binding: number; type: string }[] = [];
	const re = /@binding\((\d+)\)\s+var<([^>]+)>/g;
	for (let m = re.exec(wgsl); m; m = re.exec(wgsl)) {
		const how = m[2].replace(/\s/g, '');
		out.push({
			binding: Number(m[1]),
			type:
				how === 'uniform'
					? 'uniform'
					: how === 'storage,read_write'
						? 'storage'
						: 'read-only-storage'
		});
	}
	return out.sort((a, b) => a.binding - b.binding);
}

const laidOut = (entries: GPUBindGroupLayoutEntry[]) =>
	entries
		.map((e) => ({ binding: e.binding, type: e.buffer!.type as string }))
		.sort((a, b) => a.binding - b.binding);

describe('the kernels’ bind group layouts', () => {
	it('are extract’s bindings, for every variant', () => {
		for (const curve of Object.keys(CURVE_CONFIGS) as CurveType[]) {
			for (const layout of ['runs', 'grid'] as const) {
				for (const area of [false, true]) {
					for (const colour of [false, true]) {
						for (const faceted of [false, true]) {
							const v: ExtractVariant = {
								curve,
								swap: false,
								dimKind: 'linear',
								valueKind: 'linear',
								layout,
								area,
								colour,
								faceted
							};
							expect(laidOut(extractLayoutEntries(v)), JSON.stringify(v)).toEqual(
								declared(extractShader(v))
							);
						}
					}
				}
			}
		}
	});

	it('are merge’s bindings, for a line and an area, in each of its two dispatches', () => {
		for (const area of [false, true]) {
			for (const part of ['dims', 'values'] as const) {
				const v = { dimKind: 'linear' as const, valueKind: 'log' as const, area };
				expect(laidOut(mergeLayoutEntries(v, part)), `${area} ${part}`).toEqual(
					declared(mergeShader(v, part))
				);
			}
		}
	});
});

describe('pack’s layout and params', () => {
	it('are its bindings, for a line and an area', () => {
		for (const area of [false, true]) {
			const v = { dimKind: 'log' as const, valueKind: 'symlog' as const, area };
			expect(laidOut(packLayoutEntries(v))).toEqual(declared(packShader(v)));
		}
	});

	it('are its struct', () => {
		const bytes = packPackParams({ slots: 3, inStride: 64, outStride: 40, dimC: 1.5, valueC: 2.5 });
		expect(bytes.byteLength).toBe(PACK_PARAMS_BYTES);
		expect(Array.from(new Uint32Array(bytes, 0, 4))).toEqual([3, 64, 40, 0]);
		expect(Array.from(new Float32Array(bytes, 16, 4))).toEqual([1.5, 2.5, 0, 0]);
	});
});

describe('the kernels’ params', () => {
	it('extract’s are packed as its struct lays them out', () => {
		const bytes = packExtractParams({
			pointCount: 11,
			seriesSlots: 3,
			facets: 2,
			stride: 64,
			layout: { kind: 'grid', bins: 7, series: 5 },
			segCap: 9,
			dimScale: { kind: 'linear', p: [1, 2, 3, 4], px0: 40, pxLen: 600 },
			valueScale: { kind: 'log', p: [5, 6, 7, 8], px0: 380, pxLen: -340 }
		});
		expect(bytes.byteLength).toBe(EXTRACT_PARAMS_BYTES);
		expect(Array.from(new Uint32Array(bytes, 0, 8))).toEqual([11, 3, 2, 64, 7, 5, 9, 0]);
		expect(Array.from(new Float32Array(bytes, 32, 12))).toEqual([
			1, 2, 3, 4, 5, 6, 7, 8, 40, 600, 380, -340
		]);
	});

	it('extract’s say runs with no bins', () => {
		const bytes = packExtractParams({
			pointCount: 4,
			seriesSlots: 1,
			facets: 1,
			stride: 8,
			layout: { kind: 'runs' },
			segCap: 1,
			dimScale: { kind: 'linear', p: [0, 1, 1, 0], px0: 0, pxLen: 1 },
			valueScale: { kind: 'linear', p: [0, 1, 1, 0], px0: 0, pxLen: 1 }
		});
		expect(Array.from(new Uint32Array(bytes, 16, 2))).toEqual([0, 0]);
	});

	it('merge’s are its struct', () => {
		const bytes = packMergeParams({
			slots: 6,
			stride: 128,
			dimC: 0,
			valueC: 2.5,
			oldValue: [1, 0.5],
			newValue: [3, 0.25]
		});
		expect(bytes.byteLength).toBe(MERGE_PARAMS_BYTES);
		expect(Array.from(new Uint32Array(bytes, 0, 2))).toEqual([6, 128]);
		expect(Array.from(new Float32Array(bytes, 8, 6))).toEqual([0, 2.5, 1, 0.5, 3, 0.25]);
	});

	it('merge’s say one domain when it is given none: zero lengths', () => {
		const bytes = packMergeParams({ slots: 1, stride: 8, dimC: 0, valueC: 0 });
		expect(Array.from(new Float32Array(bytes, 16, 4))).toEqual([0, 0, 0, 0]);
	});
});
