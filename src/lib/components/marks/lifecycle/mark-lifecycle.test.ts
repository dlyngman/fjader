import { describe, expect, it } from 'vitest';
import { avg } from '@uwdata/mosaic-sql';
import { MarkLifecycleV2 } from './MarkLifecycleV2.svelte';
import { FilterGroup } from '$lib/query-engine/FilterGroup.svelte';

/**
 * That a mark's lifecycle can be made at all: its constructor puts together a
 * dozen parts, each handed getters over the others, and one that reads a part
 * not made yet fails every mark on the page. Its effects do not run here
 * (they are a browser's), so this is the constructor and what is first read.
 */

/** Answers anything: a function that gives undefined, whatever is asked of it. */
const anything = (own: Record<string, unknown>) =>
	new Proxy(own, {
		get: (target, key) => (key in target ? target[key as string] : () => undefined)
	});

function make(config: Record<string, unknown>) {
	return new MarkLifecycleV2(
		{
			markType: 'dot',
			table: 't',
			transforms: [],
			scaleRequirements: {},
			inferredScaleColumns: {},
			supportedScaleTypes: { x: ['linear'], y: ['linear'] },
			...config
		} as never,
		{ tooltip: true, fitDomain: null } as never,
		anything({
			onIdentityReset: () => () => {},
			onSourceMade: () => () => {},
			tableVersion: () => 1
		}) as never,
		anything({
			chartId: 'chart-1',
			scaleTypes: {},
			config: null,
			gpuCoordinator: null,
			xScaleState: null,
			yScaleState: null,
			fx: null
		}) as never,
		'dot-1',
		new FilterGroup(0),
		{ residentRows: () => true }
	);
}

describe('MarkLifecycleV2', () => {
	it.each<[string, Record<string, unknown>]>([
		['raw rows', { select: { x: 'gdp', y: 'life' } }],
		['one dot an entity', { select: { x: 'gdp', y: 'life' }, by: 'country' }],
		['aggregates', { select: { x: avg('gdp'), y: avg('life') } }],
		['aggregates by an entity', { select: { x: avg('gdp'), y: avg('life') }, by: 'country' }]
	])('is made for %s', (_name, config) => {
		const lifecycle = make(config);
		expect(lifecycle.setupComplete).toBe(false);
		expect(lifecycle.resident).toBeNull();
		expect(lifecycle.entities).toBeNull();
		// Nothing is known before setup: what is drawn stays.
		expect(lifecycle.entitiesPending).toBe(true);
	});
});
