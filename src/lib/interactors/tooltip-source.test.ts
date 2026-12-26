import { describe, it, expect } from 'vitest';
import { scaleLinear } from 'd3-scale';
import { TooltipManager, type TooltipBox } from './TooltipManager.svelte';

/**
 * A mark that reads its table itself (TooltipSource): the hover's lookup is
 * its query with the box, routed by the table it reads, and its colours are
 * the column's values. One that gives no source reads its copy, as before.
 */

function setup(source: { from: (box: TooltipBox) => string | null } | null) {
	const sent: { sql: string; opts: Record<string, unknown> }[] = [];
	const engine = {
		query: async (sql: string, opts: Record<string, unknown>) => {
			sent.push({ sql, opts });
			// A table as the engine gives one: rows, and a schema (no date fields).
			return Object.assign([{ x: 5, y: 5, fill: 'AA', _distance: 0, __dplot_rowid: 41 }], {
				schema: { fields: [] }
			});
		}
	};
	const xScale = scaleLinear().domain([0, 10]).range([0, 1000]);
	const yScale = scaleLinear().domain([0, 10]).range([1000, 0]);
	const tm = new TooltipManager(engine as never, {
		xScale: xScale as never,
		yScale: yScale as never,
		xScaleState: null,
		yScaleState: null
	});
	tm.registerMark('m', {
		tempTable: '_tt_m',
		markType: 'dot',
		scaleTypes: { x: 'linear', y: 'linear' },
		channelFields: { x: 'distance', y: 'delay', fill: 'carrier' },
		colorColumn: 'fill',
		// A scale with identity decodes an id: never asked for a column's value.
		colorScaleState: { getColor: () => '#000', categoryAt: () => 'decoded' } as never,
		source: source ? { from: source.from } : undefined
	});
	const hover = async () => {
		tm.updatePosition(5, 5);
		tm.tick();
		await new Promise((r) => setTimeout(r, 0));
	};
	return { tm, sent, hover };
}

describe('a hover over a mark that reads its table', () => {
	it('reads its query with the box, on the main connection, not the copy', async () => {
		let box: TooltipBox | null = null;
		const { sent, hover } = setup({
			from: (b) => {
				box = b;
				return 'SELECT 1';
			}
		});
		await hover();
		expect(sent).toHaveLength(1);
		expect(sent[0].sql).toContain('FROM (SELECT 1)');
		expect(sent[0].sql).not.toContain('_tt_m');
		// Not routed by its table's cost: a slow scan would go to a sliced lane.
		expect(sent[0].opts.source).toBeUndefined();
		expect(sent[0].opts.connectionLocal).toBeUndefined();
		// 50 px either way of the pointer, in data units: 0.5 on a 100 px-a-unit scale.
		expect(box).toEqual({ x: [4.5, 5.5], y: [4.5, 5.5] });
	});

	it("shows its colour as the column's value, and no rowid", async () => {
		const { tm, hover } = setup({ from: () => 'SELECT 1' });
		await hover();
		expect(tm.currentPoints[0].carrier).toBe('AA');
		expect(Object.keys(tm.currentPoints[0])).not.toContain('__dplot_rowid');
	});

	it('reads the copy, on the main connection, while the mark draws a result', async () => {
		const { tm, sent, hover } = setup({ from: () => null });
		await hover();
		expect(sent[0].sql).toContain('FROM "_tt_m"');
		expect(sent[0].opts.connectionLocal).toBe(true);
		expect(sent[0].opts.source).toBeUndefined();
		// The copy holds ids: decoded by the scale.
		expect(tm.currentPoints[0].carrier).toBe('decoded');
	});
});

describe('what a mark adds to a row looked up', () => {
	it('is asked of the row by its channels, and shown beside its fields', async () => {
		const { tm, hover } = setup(null);
		const asked: Record<string, unknown>[] = [];
		tm.registerMark('m', {
			tempTable: '_tt_m',
			markType: 'line',
			scaleTypes: { x: 'linear', y: 'linear' },
			channelFields: { x: 'delay', y: 'density' },
			complete: (row) => {
				asked.push(row);
				return { ...row, percentile: '64%' };
			}
		});
		await hover();
		expect(asked).toHaveLength(1);
		expect(asked[0]).toMatchObject({ x: 5, y: 5 });
		expect(tm.currentPoint).toMatchObject({ delay: 5, density: 5, percentile: '64%' });
	});
});
