import { describe, it, expect } from 'vitest';
import { ChartConfig } from '$lib/config/ChartConfig.svelte';
import { createOpacityParam } from '$lib/lod/recipe-params';
import { numericRowValue, resetChartTab, writeNumericRow } from './palette-actions';

function dots() {
	const config = new ChartConfig();
	const entry = config.registerMark('dot-1', 'dot', {
		table: () => 't',
		opacity: () => 0.5,
		r: () => 4,
		preferredXScaleType: () => 'log',
		preferredYScaleType: () => 'log'
	});
	const opacity = createOpacityParam({
		getBase: () => entry.opacity as number,
		getParam: (id, base) => config.getParam('dot-1', id, base),
		setParam: (id, value, base) => config.setParam('dot-1', id, value, base)
	});
	return { config, entry, params: [opacity] };
}

describe("the chart tab's reset", () => {
	it('puts back the scale types the mark was authored with', () => {
		const { config, entry } = dots();
		config.setMarkProp('dot-1', 'preferredXScaleType', 'linear');
		config.setMarkProp('dot-1', 'preferredYScaleType', 'symlog');
		resetChartTab(config);
		expect(entry.preferredXScaleType).toBe('log');
		expect(entry.preferredYScaleType).toBe('log');
	});
});

describe("a mark's opacity row, after a Shift+scroll", () => {
	it('shows the opacity drawn, not the authored one', () => {
		const { config, entry, params } = dots();
		params[0].scrub!.step(-600); // fainter, as a scroll does
		const drawn = config.getParam('dot-1', 'opacity', 0.5);
		expect(drawn).toBeLessThan(0.5);
		expect(numericRowValue(entry, 'opacity', params)).toBe(drawn);
	});

	it('edits that opacity, and leaves the authored one as it was', () => {
		const { config, entry, params } = dots();
		params[0].scrub!.step(-600);
		writeNumericRow(config, 'dot-1', 'opacity', 0.3, params);
		expect(config.getParam('dot-1', 'opacity', 0.5)).toBe(0.3);
		expect(entry.opacity).toBe(0.5);
	});

	it('edits the prop of a row with no param', () => {
		const { config, entry, params } = dots();
		writeNumericRow(config, 'dot-1', 'r', 6, params);
		expect(entry.r).toBe(6);
	});
});
