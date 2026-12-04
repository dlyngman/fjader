import { describe, it, expect } from 'vitest';
import { resolveMarkEntry, isColorFieldSpec } from './MarkRegistry';
import type { MarkSpec } from './types';

/**
 * A colour channel with explicit colours is not a FieldSpec: resolving it as
 * one fell through to String(spec), a column called "[object Object]".
 */
describe('colour channel with explicit colours in a spec', () => {
	const won = { field: 'won', domain: [0, 1], range: ['#d62728', '#2ca02c'] };

	it('reaches the mark as the colour prop object', () => {
		const spec = { mark: 'barY', table: 't', x: 'team', y: 'count()', fill: won } as MarkSpec;
		expect(resolveMarkEntry(spec).props.fill).toEqual(won);
	}, 30_000);

	it("passes a line's stroke through the same way", () => {
		const spec = { mark: 'line', table: 't', x: 'x', y: 'y', stroke: won } as MarkSpec;
		expect(resolveMarkEntry(spec).props.stroke).toEqual(won);
	});

	it('is told apart from the FieldSpec object forms', () => {
		expect(isColorFieldSpec(won)).toBe(true);
		expect(isColorFieldSpec({ field: 'won', range: ['red'] })).toBe(true);
		expect(isColorFieldSpec({ aggregate: 'sum', field: 'v' })).toBe(false);
		expect(isColorFieldSpec('won')).toBe(false);
	});

	it('is told apart from a window over a span of time, which has a field and a range', () => {
		const week = { window: 'sum', field: 'v', orderBy: 'day', range: ['-7 days', 0] };
		expect(isColorFieldSpec(week)).toBe(false);
		const spec = { mark: 'line', table: 't', x: 'day', y: week } as MarkSpec;
		expect(String(resolveMarkEntry(spec).props.y)).toBe(
			'sum("v") OVER (ORDER BY "day" RANGE BETWEEN INTERVAL 7 day PRECEDING AND CURRENT ROW)'
		);
	});
});
