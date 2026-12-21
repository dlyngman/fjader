import { describe, it, expect } from 'vitest';
import { scaleLinear } from 'd3-scale';
import { LinearScaleState } from '$lib/scales/LinearScaleState.svelte';
import { binValueResolution } from '$lib/scales/point-format';
import { TooltipManager } from './TooltipManager.svelte';

/** An axis whose ticks are whole numbers. */
function axis(): LinearScaleState {
	const s = new LinearScaleState('x', [-100, 100]);
	s.entered = true;
	s.domain.set([-100, 100], { instant: true });
	return s;
}

describe('one value of a bin', () => {
	it.each([
		[3.25, 0.5, '3.25'],
		[3.5, 0.5, '3.5'],
		[3, 0.5, '3'],
		[3.5, 1, '3.5'],
		[2.5, 5, '2.5'],
		[10, 5, '10'],
		[25, 10, '25'],
		[-1.75, 0.5, '−1.75'],
		[Math.fround(80.15), 0.1, '80.15']
	])('%s of bins of %s is %s', (value, step, text) => {
		expect(axis().formatValue(value, null, binValueResolution(value, step))).toBe(text);
	});
});

describe('a hover over a mark at a bin()', () => {
	const row = { x: 3.25, y: 7, _distance: 0 };
	async function hovered(binStep?: (channel: string) => number | null) {
		const engine = {
			query: async () => Object.assign([row], { schema: { fields: [] } })
		};
		const tm = new TooltipManager(engine as never, {
			xScale: scaleLinear().domain([0, 10]).range([0, 1000]) as never,
			yScale: scaleLinear().domain([0, 10]).range([1000, 0]) as never,
			xScaleState: null,
			yScaleState: null
		});
		tm.registerMark('m', {
			tempTable: '_tt_m',
			markType: 'dot',
			scaleTypes: { x: 'linear', y: 'linear' },
			channelFields: { x: 'delay', y: 'count' },
			binStep
		});
		tm.updatePosition(3.25, 7);
		tm.tick();
		await new Promise((r) => setTimeout(r, 0));
		expect(tm.visible).toBe(true);
		return tm;
	}

	it('asks for the step when it writes the value: a rebin changes it', async () => {
		let step = 0.5;
		const tm = await hovered((channel) => (channel === 'x' ? step : null));
		expect(tm.binResolution('delay', 'x', 3.25)).toBe(0.01);
		step = 1;
		expect(tm.binResolution('delay', 'x', 3.5)).toBe(0.1);
	});

	it('only of a binned channel, on its own axis', async () => {
		const tm = await hovered((channel) => (channel === 'x' ? 0.5 : null));
		expect(tm.binResolution('count', 'y', 7)).toBeUndefined();
		expect(tm.binResolution('delay', 'y', 3.25)).toBeUndefined();
		expect((await hovered()).binResolution('delay', 'x', 3.25)).toBeUndefined();
	});
});
