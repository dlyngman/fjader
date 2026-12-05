import { describe, it, expect } from 'vitest';
import { resolveLegendSpec } from './legend-spec';
import type { MarkSpec } from './types';

const bar = (extra: Record<string, unknown>) =>
	({ mark: 'barY', table: 't', x: 'team', y: 'count()', ...extra }) as MarkSpec;

describe('the legend a plot spec asks for', () => {
	it('none, and one spelled out', () => {
		expect(resolveLegendSpec({ marks: [bar({ fill: 'team' })] })).toBeNull();
		expect(resolveLegendSpec({ legend: false, marks: [bar({ fill: 'team' })] })).toBeNull();
		const own = { color: 'team', title: 'Team' };
		expect(resolveLegendSpec({ legend: own, marks: [] })).toBe(own);
	}, 30_000);

	it('true: the first mark’s fill, else stroke, that names a field', () => {
		expect(resolveLegendSpec({ legend: true, marks: [bar({ fill: 'team' })] })).toEqual({
			color: 'team'
		});
		expect(
			resolveLegendSpec({ legend: true, marks: [bar({}), bar({ stroke: 'league' })] })
		).toEqual({ color: 'league' });
	});

	it('true: a colour with explicit colours is a field too', () => {
		const won = { field: 'won', domain: [0, 1], range: ['#d62728', '#2ca02c'] };
		expect(resolveLegendSpec({ legend: true, marks: [bar({ fill: won })] })).toEqual({
			color: 'won'
		});
	});

	it('true: a constant colour is no field, and the next mark is looked at', () => {
		expect(resolveLegendSpec({ legend: true, marks: [bar({ fill: '#e63946' })] })).toBeNull();
		expect(
			resolveLegendSpec({
				legend: true,
				marks: [bar({ fill: 'steelblue', stroke: 'rgb(0, 0, 0)' }), bar({ fill: 'team' })]
			})
		).toEqual({ color: 'team' });
	});
});
