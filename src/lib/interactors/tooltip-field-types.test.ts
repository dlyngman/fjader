import { describe, it, expect } from 'vitest';
import {
	tableFromArrays,
	dateDay,
	timeMicrosecond,
	timestamp,
	tableFromIPC,
	tableToIPC
} from '@uwdata/flechette';
import { scaleLinear } from 'd3-scale';
import { TooltipManager } from './TooltipManager.svelte';

/** Which of a hovered point's fields are dates or times, named as the point names them. */
describe('a hovered point’s date and time fields', () => {
	it('are its date columns, and the categories whose scale says so', async () => {
		const DAY = Date.UTC(2024, 2, 1);
		const table = tableFromIPC(
			tableToIPC(
				tableFromArrays(
					{
						x: [0],
						y: [7],
						fill: [2],
						seen: [DAY],
						at: [DAY],
						slot: [30_600_000_000n],
						_distance: [0]
					},
					{ types: { seen: dateDay(), at: timestamp(), slot: timeMicrosecond() } }
				),
				{ format: 'stream' }
			)!
		);
		const tm = new TooltipManager({ query: async () => table } as never, {
			xScale: scaleLinear().domain([0, 10]).range([0, 1000]) as never,
			yScale: scaleLinear().domain([0, 10]).range([1000, 0]) as never,
			xScaleState: {
				scaleType: 'band',
				idAtSlot: () => 0,
				categoryAt: () => DAY,
				categoryType: 'DATE'
			} as never,
			yScaleState: null
		});
		tm.registerMark('m', {
			tempTable: '_tt_m',
			markType: 'bary',
			scaleTypes: { x: 'band', y: 'linear' },
			bandDomains: { x: [DAY] },
			channelFields: { x: 'day', y: 'count', fill: 'kind' },
			colorColumn: 'fill',
			colorScaleState: { getColor: () => null, categoryType: 'VARCHAR' }
		});
		tm.updatePosition(0, 7);
		tm.tick();
		await new Promise((r) => setTimeout(r, 0));
		expect(tm.visible).toBe(true);
		expect(tm.currentPoint).toMatchObject({ day: DAY });
		expect(tm.currentFieldTypes).toEqual({
			day: 'DATE',
			seen: 'DATE',
			at: 'TIMESTAMP',
			slot: 'TIME'
		});
	});
});
