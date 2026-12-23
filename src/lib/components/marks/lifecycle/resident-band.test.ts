import { describe, expect, it } from 'vitest';
import { GPUCoordinator } from '$lib/gpu/GPUCoordinator.svelte';
import { positionChannel, residentSpecs } from './resident-channels';
import { ResidentColumns, type ResidentColumnsHost } from './resident-columns.svelte';

/**
 * A raw scatter on a band axis (`x="species"`) draws its table's rows: a brush
 * then changes which are drawn and renumbers none, which is what keeps a
 * jittered dot in its place, and enough of them are culled.
 */
const ROWS = 200_000;
const limits = { maxBufferSize: 2 ** 28, maxStorageBufferBindingSize: 2 ** 27 };

function scatter(shape = { aggregated: false, grouped: false, windowed: false }) {
	const specs = residentSpecs(
		[
			positionChannel('x', { scaleType: 'band', field: 'block', selected: '__block_id' }),
			positionChannel('y', { scaleType: 'linear', field: 'delay', selected: 'delay' })
		],
		new Map([
			['block', { jsType: 'string' }],
			['delay', { jsType: 'number' }]
		]),
		(key) => (key === 'block' ? { keySql: '"block"', dim: 'dim_block' } : null)
	);
	return new ResidentColumns({
		markId: 'dot',
		table: 'flights',
		specs: () => specs,
		tableRows: () => ({ ok: true, rows: ROWS }),
		queryShape: () => shape,
		queryFacts: () => ({ sqlTransforms: false, jsTransforms: false, limited: false }),
		queryEngine: {} as never,
		gpu: () => ({ device: { limits } }) as never
	} as ResidentColumnsHost);
}

describe('a raw scatter on a band axis', () => {
	it('draws its table’s rows, enough of them to be culled', () => {
		const { path, key } = scatter();
		expect(path).toEqual({ ok: true, rows: ROWS });
		expect(key).toContain('dim_block');
		expect(ROWS).toBeGreaterThanOrEqual(new GPUCoordinator().cullFrom);
	});

	it('carries a grouping field of its own as its category’s id, one more column', () => {
		const specs = residentSpecs(
			[{ channel: 'group', kind: 'id', source: 'sex' }],
			new Map([['sex', { jsType: 'string' }]]),
			(key) => (key === 'sex' ? { keySql: '"sex"', dim: 'dim_sex' } : null)
		);
		expect(specs).toMatchObject({ group: { encoding: 'id', dim: 'dim_sex' } });
	});

	it('does not where its rows are aggregated, one a category: those travel between results', () => {
		expect(scatter({ aggregated: true, grouped: true, windowed: false }).path?.ok).toBe(false);
	});
});
