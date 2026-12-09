import { describe, it, expect } from 'vitest';
import { bindLayerData } from './GPUCoordinator.svelte';

/**
 * A layer's data bind group is set in the run's pass only once its external
 * buffers are synced: a group set in a pass is used by the submit whether or
 * not anything draws with it, so one still holding a destroyed buffer (a
 * column dropped as a mark's lifecycle is replaced) is never set.
 */

function pass() {
	const set: unknown[] = [];
	return {
		set,
		setBindGroup: (index: number, group: unknown) => set.push([index, group])
	} as unknown as { set: unknown[] } & Pick<GPURenderPassEncoder, 'setBindGroup'>;
}

const group = (label: string) => ({ label }) as unknown as GPUBindGroup;

describe('bindLayerData', () => {
	it('sets nothing for a layer whose external buffers are not all there', () => {
		const p = pass();
		const stale = group('holds a dropped column');
		const renderer = { perDataBindGroup: stale, syncExternal: () => false };
		expect(bindLayerData(p, renderer, null)).toBeNull();
		expect(p.set).toEqual([]);
	});

	it('sets the group the sync rebuilt, not the one it had before', () => {
		const p = pass();
		const renderer = {
			perDataBindGroup: group('old'),
			syncExternal() {
				this.perDataBindGroup = group('rebuilt');
				return true;
			}
		};
		const bound = bindLayerData(p, renderer, null);
		expect(bound).toBe(renderer.perDataBindGroup);
		expect(p.set).toEqual([[1, renderer.perDataBindGroup]]);
	});

	it('does not set the group set already, and a layer with nothing external binds as before', () => {
		const p = pass();
		const g = group('g');
		expect(bindLayerData(p, { perDataBindGroup: g }, g)).toBe(g);
		expect(p.set).toEqual([]);
		expect(bindLayerData(p, { perDataBindGroup: g }, null)).toBe(g);
		expect(p.set).toEqual([[1, g]]);
	});

	it('sets nothing without a group', () => {
		const p = pass();
		expect(bindLayerData(p, { perDataBindGroup: null, syncExternal: () => true }, null)).toBeNull();
		expect(p.set).toEqual([]);
	});
});
