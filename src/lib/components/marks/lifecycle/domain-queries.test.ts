/**
 * A series' categories (the ordinal scale a line or area groups its rows by)
 * come from the field's dim, unless the series scale is the colour scale,
 * which the colour branch gives its domain. A numeric stroke is a continuous
 * colour scale and a series scale of its own: that one needs the categories
 * too, or the mark waits for them and never draws.
 */
import { describe, it, expect } from 'vitest';
import { setupExtentChannels, fetchCategoricalDomains } from './domain-queries';
import type { QueryEngine } from '$lib/query-engine/QueryEngine';
import type { ColorScaleState } from '$lib/scales/ColorScaleState.svelte';

/** A stand-in engine: the field `sensor` has the categories 0 and 1, and an extent [0, 1]. */
function engine() {
	const dims: string[] = [];
	const coordinator = {
		ensureDims: async (_table: string, spec: { categorical: { key: string }[] }) => {
			for (const f of spec.categorical) dims.push(f.key);
		},
		categoryValues: () => [0, 1],
		query: async () => [{ min_color: 0, max_color: 1 }]
	} as unknown as QueryEngine;
	return { coordinator, dims };
}

function scale(isOrdinal: boolean) {
	const s = {
		isOrdinal,
		domain: null as unknown[] | null,
		setDomain(d: unknown[]) {
			s.domain = d;
		}
	};
	return s;
}

function run(
	coordinator: QueryEngine,
	color: ReturnType<typeof scale> | null,
	series: ReturnType<typeof scale> | null
) {
	return fetchCategoricalDomains(
		coordinator,
		'dt_dense',
		{ x: 'ts', y: 'y', stroke: 'sensor' },
		'time',
		'linear',
		null,
		null,
		null,
		null,
		'stroke',
		color as unknown as ColorScaleState,
		'r',
		null,
		series as unknown as ColorScaleState,
		'stroke',
		false,
		'line-rolling',
		() => true
	);
}

describe('a series domain', () => {
	it('is fetched for a numeric stroke: a continuous colour, an ordinal series of its own', async () => {
		const { coordinator } = engine();
		const color = scale(false);
		const series = scale(true);
		await run(coordinator, color, series);
		expect(color.domain).toEqual([0, 1]);
		expect(series.domain).toEqual([0, 1]);
	});

	it('is the colour branch’s when the series scale is the colour scale (an ordinal stroke)', async () => {
		const { coordinator, dims } = engine();
		const shared = scale(true);
		await run(coordinator, shared, shared);
		expect(shared.domain).toEqual([0, 1]);
		// One dim request for the field: the colour branch's, not again for the series.
		expect(dims.length).toBe(1);
	});
});

describe('the setup extent query', () => {
	const channels = new Set(['y']);

	it('is asked where a selection filters the mark at setup: its first result is filtered', () => {
		expect(setupExtentChannels(channels, true)).toBe(channels);
	});

	it('is not asked otherwise: the first result is the whole extent', () => {
		expect(setupExtentChannels(channels, false).size).toBe(0);
	});
});
