/**
 * An axis no mark asks for: a rule across the plot asks only for the axis it
 * stands on, and a chart can have no marks at all. Mark setup, the GPU's scale
 * mapping and the guides want both axes, so such an axis gets a placeholder
 * scale, where the chart draws without it, and is not drawn itself.
 */
import { describe, expect, it } from 'vitest';
import { ChartScales } from './ChartScales.svelte';
import { ScaleRegistry } from './ScaleRegistry.svelte';
import { LinearScaleState } from './LinearScaleState.svelte';
import { SCALE_PRIORITIES } from './ScalePriorities';
import { EntranceGate } from '$lib/animation/EntranceGate';
import { scaleKeyFor, unusedAxisKey } from './scale-key';

const registry = new ScaleRegistry();
let charts = 0;

function chart(
	options: { xDomain?: [number | null, number | null]; entranceGate?: EntranceGate } = {}
) {
	return new ChartScales({
		gpuCoordinator: {} as never,
		scaleRegistry: registry,
		layout: { chartId: `unused-${++charts}` } as never,
		...options
	});
}

/** A data rule on y (RuleMarkY without an extent): y only. */
const ruleOnY = (scales: ChartScales, column = 'temp', table = 'weather') =>
	scales.registerScaleType('y', 'linear', SCALE_PRIORITIES.ACCEPT, 'rule', {}, column, { table });

describe('an axis no mark asks for', () => {
	it('beside a rule: a placeholder, ready, on [0, 1], not drawn', () => {
		const scales = chart();
		ruleOnY(scales);
		expect(scales.xScaleState).toBeNull();
		scales.fillUnusedAxes();
		const x = scales.xScaleState;
		expect(x).toBeInstanceOf(LinearScaleState);
		expect(x!.ready).toBe(true);
		expect((x as LinearScaleState).effectiveExtent).toEqual([0, 1]);
		expect(scales.axisWithoutMarks('x')).toBe(true);
		expect(scales.axisWithoutMarks('y')).toBe(false);
	});

	// A mark that comes later (`{#if}`) replaces the placeholder in
	// #resolveScaleInstances, as any re-keyed axis is replaced: checked in the
	// browser, since under Vitest's server build `scaleConfigurations` keeps
	// its first value. What keeps the placeholder's [0, 1] out of the mark's
	// scale is its key: never one a mark's axis resolves to.
	it('its key is never one a mark resolves to, its own axis included', () => {
		const placeholder = unusedAxisKey('c', 'x');
		const spec = {
			chartId: 'c',
			axis: 'x' as const,
			type: 'linear',
			group: null,
			unshared: false,
			column: null,
			table: null,
			aggregate: false,
			followsSelection: false,
			fitted: false,
			pinned: false,
			config: {}
		};
		for (const over of [
			{},
			{ unshared: true },
			{ pinned: true },
			{ aggregate: true },
			{ fitted: true },
			{ followsSelection: true },
			{ column: 'x', table: 't' },
			{ group: 'g' }
		]) {
			expect(scaleKeyFor({ ...spec, ...over }).name).not.toBe(placeholder.name);
		}
	});

	it('a placeholder is no other chart’s own axis', () => {
		const a = chart();
		ruleOnY(a);
		a.fillUnusedAxes();
		const b = chart();
		ruleOnY(b, 'rain');
		b.fillUnusedAxes();
		expect(a.xScaleState).not.toBe(b.xScaleState);
	});

	it('a chart no data mark holds: both axes, neither drawn', () => {
		const scales = chart({ entranceGate: new EntranceGate() });
		scales.fillUnusedAxes();
		expect(scales.xScaleState).not.toBeNull();
		expect(scales.yScaleState).not.toBeNull();
		expect(scales.axisWithoutMarks('x')).toBe(true);
		expect(scales.axisWithoutMarks('y')).toBe(true);
	});

	it('a pinned domain is drawn, with no mark on it', () => {
		const scales = chart({ xDomain: [10, 20], entranceGate: new EntranceGate() });
		scales.fillUnusedAxes();
		expect(scales.axisWithoutMarks('x')).toBe(false);
		expect(scales.axisWithoutMarks('y')).toBe(true);
	});

	it('not while the chart waits for its data marks to register', () => {
		const gate = new EntranceGate();
		gate.hold('dots');
		const scales = chart({ entranceGate: gate });
		scales.fillUnusedAxes();
		expect(scales.xScaleState).toBeNull();
		expect(scales.yScaleState).toBeNull();
		// Nor without a gate to say so.
		const bare = chart();
		bare.fillUnusedAxes();
		expect(bare.xScaleState).toBeNull();
	});
});
