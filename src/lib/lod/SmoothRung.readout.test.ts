import { describe, it, expect } from 'vitest';
import { avg, column, sql } from '@uwdata/mosaic-sql';
import { SmoothRung } from './SmoothRung.svelte';

describe('the smoothing readout', () => {
	it('the window in points, or off', () => {
		let window = 12;
		const rung = new SmoothRung(
			() => window,
			() => 'centered',
			{} as never,
			() => {}
		);
		expect(rung.readout()).toBe('smooth 12, centered');
		window = 0;
		expect(rung.readout()).toBe('smooth off');
	});

	it('which points the window takes: the same number reads differently in each mode', () => {
		let mode: 'centered' | 'trailing' | 'leading' = 'trailing';
		const rung = new SmoothRung(
			() => 7,
			() => mode,
			{} as never,
			() => {}
		);
		expect(rung.readout()).toBe('smooth 7, trailing');
		mode = 'leading';
		expect(rung.readout()).toBe('smooth 7, leading');
	});
});

describe('the fields the overlay smooths', () => {
	// As the line has them. A line with gaps has a CASE for its y: handed on
	// as text it was read as a column of that name, and the query failed.
	const gaps = sql`CASE WHEN EXTRACT(MONTH FROM ${column('Date')}) < 4 THEN NULL ELSE ${column('Close')} END`;
	const resolved = (fields: {
		y: unknown;
		x: unknown;
		partition?: unknown;
		partitionChannel?: string;
	}) => {
		const rung = new SmoothRung(
			() => 3,
			() => 'centered',
			{
				y: () => fields.y,
				x: () => fields.x,
				partition: () => fields.partition ?? null,
				partitionChannel: () => fields.partitionChannel ?? null
			},
			() => {}
		);
		rung.sync();
		return String(rung.node!.resolve());
	};

	it('a column by its name', () => {
		expect(resolved({ y: 'Close', x: 'Date' })).toBe(
			'avg("Close") OVER (ORDER BY "Date" ROWS BETWEEN 3 PRECEDING AND 3 FOLLOWING)'
		);
	});

	it('an expression by its node, not by its text as a column name', () => {
		const text = resolved({ y: gaps, x: 'Date' });
		expect(text).toContain(
			'avg(CASE WHEN EXTRACT(MONTH FROM "Date") < 4 THEN NULL ELSE "Close" END)'
		);
		expect(text).not.toContain('avg("CASE');
	});

	it('an aggregate as it is: the window smooths the groups', () => {
		expect(resolved({ y: avg('ms'), x: 'day', partition: 'region' })).toBe(
			'avg("ms") OVER (PARTITION BY "region" ORDER BY "day" ROWS BETWEEN 3 PRECEDING AND 3 FOLLOWING)'
		);
	});

	it('a plain column to order or partition by: by its name, or as its reference', () => {
		expect(resolved({ y: 'Close', x: column('Date'), partition: column('region') })).toBe(
			'avg("Close") OVER (PARTITION BY "region" ORDER BY "Date" ROWS BETWEEN 3 PRECEDING AND 3 FOLLOWING)'
		);
	});

	it('an expression to order or partition by: through the channel that carries it', () => {
		// The window runs over the mark's grouped rows, whose columns are its
		// channels: "at" and "region" are not among them, "x" and "stroke" are.
		const text = resolved({
			y: 'Close',
			x: sql`date_trunc('day', ${column('at')})`,
			partition: sql`lower(${column('region')})`,
			partitionChannel: 'stroke'
		});
		expect(text).toBe(
			'avg("Close") OVER (PARTITION BY "stroke" ORDER BY "x" ROWS BETWEEN 3 PRECEDING AND 3 FOLLOWING)'
		);
	});

	it('a series that is an expression with no channel named: not partitioned by', () => {
		expect(resolved({ y: 'Close', x: 'Date', partition: sql`lower(${column('region')})` })).toBe(
			'avg("Close") OVER (ORDER BY "Date" ROWS BETWEEN 3 PRECEDING AND 3 FOLLOWING)'
		);
	});
});

describe('the overlay between off and on', () => {
	// A window of 0 lies on the line: the overlay is mounted there before it
	// moves out to the window asked for, and moves back there before it is
	// taken down. `sync` is what the rung's effect runs when the window changes.
	function rung(start: number | null = 0) {
		const state = { window: 0 };
		const fields = { y: () => 'low', x: () => 'date', partition: () => null };
		const r = new SmoothRung(
			() => state.window,
			() => 'centered',
			fields,
			() => {}
		);
		const ask = (window: number) => {
			state.window = window;
			r.sync();
		};
		// As the rung's effect does when it is made: the mark's own state.
		if (start !== null) ask(start);
		return { r, ask };
	}

	it('is not mounted while off', () => {
		const { r } = rung();
		expect([r.mounted, r.node, r.shown, r.dimsLine]).toEqual([false, null, 0, false]);
	});

	it('switched on, mounts at window 0 and moves out once it has drawn there', () => {
		const { r, ask } = rung();
		ask(3);
		// Mounted on the line; the line keeps its full strength meanwhile.
		expect([r.mounted, r.shown, r.dimsLine]).toEqual([true, 0, false]);
		expect(r.node?.windowSize).toBe(0);
		r.overlayAtRest();
		expect([r.mounted, r.shown, r.dimsLine]).toEqual([true, 3, true]);
		expect(r.node?.windowSize).toBe(3);
	});

	it('follows the window between levels, with the same node', () => {
		const { r, ask } = rung();
		ask(3);
		r.overlayAtRest();
		const node = r.node;
		ask(2);
		expect([r.shown, r.node === node]).toEqual([2, true]);
		// At rest between levels: nothing to end.
		r.overlayAtRest();
		expect([r.mounted, r.shown]).toEqual([true, 2]);
	});

	it('switched off, moves to window 0 and is taken down when it has arrived', () => {
		const { r, ask } = rung();
		ask(2);
		r.overlayAtRest();
		ask(0);
		// Still mounted, on its way onto the line. The line stays back until
		// the overlay is on it: at full strength now it would read as the
		// overlay having snapped there, beside the one still travelling.
		expect([r.mounted, r.shown, r.dimsLine, r.active]).toEqual([true, 0, true, false]);
		expect(r.node?.windowSize).toBe(0);
		r.overlayAtRest();
		expect([r.mounted, r.node, r.dimsLine]).toEqual([false, null, false]);
	});

	it('asked back while leaving, stays and moves to the window', () => {
		const { r, ask } = rung();
		ask(2);
		r.overlayAtRest();
		ask(0);
		ask(4);
		expect([r.mounted, r.shown]).toEqual([true, 4]);
		// The rest of whatever lands now ends no wait.
		r.overlayAtRest();
		expect([r.mounted, r.shown]).toEqual([true, 4]);
	});

	it('asked off before it had drawn, is gone at once: nothing to collapse', () => {
		const { r, ask } = rung();
		ask(3);
		ask(0);
		expect([r.mounted, r.node]).toEqual([false, null]);
	});

	it('takes the latest window asked for while it was entering', () => {
		const { r, ask } = rung();
		ask(3);
		ask(5);
		expect(r.shown).toBe(0);
		r.overlayAtRest();
		expect(r.shown).toBe(5);
	});

	it('smoothed from the start, comes up at its window: nothing was switched on', () => {
		const { r } = rung(7);
		expect([r.mounted, r.shown, r.dimsLine]).toEqual([true, 7, true]);
		expect(r.node?.windowSize).toBe(7);
	});

	it('rebuilds RollingAvgNode when base mark fields change while mounted', () => {
		let yCol = 'Close';
		let xCol = 'Date';
		let partition: string | null = 'Symbol';
		const r = new SmoothRung(
			() => 5,
			() => 'centered',
			{
				y: () => yCol,
				x: () => xCol,
				partition: () => partition,
				partitionChannel: () => 'stroke'
			},
			() => {}
		);
		r.sync();
		const initialNode = r.node!;
		expect(String(initialNode.resolve())).toContain('avg("Close")');
		expect(String(initialNode.resolve())).toContain('PARTITION BY "Symbol"');

		// Re-syncing with unchanged fields keeps the exact same node.
		r.sync();
		expect(r.node).toBe(initialNode);

		// Switching y in the palette replaces the node to smooth the new column.
		yCol = 'Open';
		r.sync();
		expect(r.node).not.toBe(initialNode);
		expect(String(r.node!.resolve())).toContain('avg("Open")');

		// Clearing partition updates the window partition clause too.
		const afterY = r.node!;
		partition = null;
		r.sync();
		expect(r.node).not.toBe(afterY);
		expect(String(r.node!.resolve())).not.toContain('PARTITION BY');

		// Changing x updates ORDER BY.
		xCol = 'Timestamp';
		r.sync();
		expect(String(r.node!.resolve())).toContain('ORDER BY "Timestamp"');
	});

	it('orders the rolling window by the explicit order channel when set', () => {
		let orderCol: unknown = 'year';
		const r = new SmoothRung(
			() => 3,
			() => 'centered',
			{
				y: () => 'gas',
				x: () => 'miles',
				order: () => orderCol,
				partition: () => null
			},
			() => {}
		);
		r.sync();
		// Connected scatterplot: averages neighbours along `year`, not `miles`.
		expect(String(r.node!.resolve())).toContain('ORDER BY "year"');

		// Expression order uses the `__order` alias that LineMark selects.
		orderCol = sql`extract(year from ${column('date')})`;
		r.sync();
		expect(String(r.node!.resolve())).toContain('ORDER BY "__order"');

		// Clearing `order` falls back to ordering by `x`.
		orderCol = undefined;
		r.sync();
		expect(String(r.node!.resolve())).toContain('ORDER BY "miles"');
	});
});
