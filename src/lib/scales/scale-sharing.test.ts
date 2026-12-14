/**
 * Which charts share an axis scale (its domain, zoom and pan). Shared by
 * default: the same table and column; another table's column only through a
 * named group. An aggregate or a stacked measure is the chart's own. `xScale` names a group, or keeps the axis to the chart
 * (false). Labels are display only: they neither join nor split axes.
 */
import { describe, it, expect, vi } from 'vitest';
import { column, count, dateMonthDay, sql, sum } from '@uwdata/mosaic-sql';
import { bin } from '$lib/sql/bin';
import { ChartScales, resolveAxisTitle, resolveScaleTypes } from './ChartScales.svelte';
import { ScaleRegistry } from './ScaleRegistry.svelte';
import { TimeScaleState, originShift } from './TimeScaleState.svelte';
import type { LinearScaleState } from './LinearScaleState.svelte';
import { SCALE_PRIORITIES, resolveScaleConfiguration } from './ScalePriorities';

const registry = new ScaleRegistry();
let charts = 0;

function chart(
	options: {
		xLabel?: string;
		xScale?: string | false;
		useXSelection?: boolean | string;
		xDomain?: [number | null, number | null] | null;
	} = {}
) {
	return new ChartScales({
		gpuCoordinator: {} as never,
		scaleRegistry: registry,
		layout: { chartId: `chart-${++charts}` } as never,
		...options
	});
}

function onTable(scales: ChartScales, column: string, table: string, markId = `m${charts}`) {
	scales.registerScaleType('x', 'linear', SCALE_PRIORITIES.PREFER, markId, {}, column, { table });
	return scales.xScaleState;
}

function onX(scales: ChartScales, column: unknown, markId = `m${charts}`) {
	scales.registerScaleType('x', 'linear', SCALE_PRIORITIES.PREFER, markId, {}, column as never);
	return scales.xScaleState;
}

describe('which charts share an axis', () => {
	it('the same label on different columns: each its own (a label is display only)', () => {
		const a = onX(chart({ xLabel: 'Delay (min)' }), 'dep_delay');
		const b = onX(chart({ xLabel: 'Delay (min)' }), 'delay_min');
		expect(a).not.toBe(b);
	});

	it('the same column under different labels: shared ("date" and "Date" are one axis)', () => {
		const a = onX(chart({ xLabel: 'date' }), 'label_date');
		const b = onX(chart({ xLabel: 'Date' }), 'label_date');
		expect(a).toBe(b);
	});

	it('the same table and column: shared', () => {
		const a = onTable(chart(), 'distance', 'flights');
		const b = onTable(chart(), 'distance', 'flights');
		expect(a).toBe(b);
	});

	it('the same column of another table: its own axis (two datasets with a `date`)', () => {
		const a = onTable(chart(), 'date', 'aapl');
		const b = onTable(chart(), 'date', 'unemployment');
		expect(a).not.toBe(b);
		// A group joins them on purpose.
		expect(onTable(chart({ xScale: 'when' }), 'date', 'aapl')).toBe(
			onTable(chart({ xScale: 'when' }), 'date', 'unemployment')
		);
	});

	it('a constant mark beside a data mark does not keep the axis from sharing', () => {
		const withRule = chart();
		onTable(withRule, 'temp', 'weather', 'data');
		// A rule at 0: no column, no table.
		withRule.registerScaleType('x', 'linear', SCALE_PRIORITIES.PREFER, 'rule', {}, 0 as never);
		const resolved = resolveScaleConfiguration(withRule.scaleRequirements.x as never);
		expect(resolved?.table).toBe('weather');
		expect(onTable(chart(), 'temp', 'weather')).toBe(withRule.xScaleState);
	});

	it('no label, an aggregate: each chart its own', () => {
		const a = onX(chart(), count());
		const b = onX(chart(), count());
		expect(a).not.toBe(b);
	});

	it('the same label on aggregates: still each its own', () => {
		const a = onX(chart({ xLabel: 'flights' }), count());
		const b = onX(chart({ xLabel: 'flights' }), count());
		expect(a).not.toBe(b);
	});

	it('a stacked or normalized measure on a column: its own, like an aggregate', () => {
		const stacked = (scales: ChartScales, column: string) => {
			scales.registerScaleType('x', 'linear', SCALE_PRIORITIES.PREFER, `s${charts}`, {}, column, {
				derived: true
			});
			return scales.xScaleState;
		};
		const dots = onX(chart(), 'stack_mass');
		const bars = stacked(chart(), 'stack_mass');
		expect(bars).not.toBe(dots);
		expect(stacked(chart(), 'stack_mass')).not.toBe(bars);
		expect(onX(chart(), 'stack_mass')).toBe(dots);
	});

	it('a named group shares different columns and labels', () => {
		const a = onX(chart({ xLabel: 'departure', xScale: 'delays' }), 'dep_delay');
		const b = onX(chart({ xLabel: 'arrival', xScale: 'delays' }), 'arr_delay');
		expect(a).toBe(b);
	});

	it('xScale={false}: its own, even with the same label', () => {
		const a = onX(chart({ xLabel: 'price' }), 'price');
		const b = onX(chart({ xLabel: 'price', xScale: false }), 'price');
		expect(a).not.toBe(b);
	});
});

describe('x and y on one scale', () => {
	it('re-keying x keeps the scale y still holds, alive and the same', () => {
		let domain: [number, number] | undefined = undefined;
		const scales = new ChartScales({
			gpuCoordinator: {} as never,
			scaleRegistry: registry,
			layout: { chartId: `chart-${++charts}` } as never,
			get xDomain() {
				return domain;
			}
		});
		const on = (axis: 'x' | 'y', markId: string) =>
			scales.registerScaleType(axis, 'linear', SCALE_PRIORITIES.PREFER, markId, {}, 'xy_mass', {
				table: 'xy_penguins'
			});
		// Both axes' requirements before the first resolution: on the server,
		// where Vitest compiles runes, scaleConfigurations keeps what it first
		// computed (see 'an aggregate among several marks').
		const requirement = {
			type: 'linear',
			priority: SCALE_PRIORITIES.PREFER,
			markId: 'xy-1',
			config: {},
			columnName: 'xy_mass',
			aggregate: false,
			title: 'xy_mass',
			table: 'xy_penguins'
		};
		scales.scaleRequirements = { x: [requirement], y: [requirement] };
		on('x', 'xy-1');
		const both = scales.yScaleState!;
		expect(scales.xScaleState).toBe(both);

		// x becomes the chart's own (a pin); y stays on the shared scale.
		domain = [0, 100];
		on('x', 'xy-2');
		expect(scales.xScaleState).not.toBe(both);
		expect(scales.yScaleState).toBe(both);
		expect(registry.findScale((both as LinearScaleState).name, 'linear')).toBe(both);
		expect(registry.chartsUsing(both)).toContain(scales.chartId);
	});
});

describe('parallel axes', () => {
	it('are named by table and column, and re-key when the table changes', () => {
		const noop = () => {};
		const scales = new ChartScales({
			gpuCoordinator: {
				addPhysicsCallback: noop,
				addFrameCallback: noop,
				removePhysicsCallback: noop,
				removeFrameCallback: noop,
				invalidateChart: noop
			} as never,
			scaleRegistry: registry,
			layout: { chartId: `chart-${++charts}` } as never
		});
		scales.setParallelColumns('pc', ['pc_a', 'pc_b'], 'pc_one');
		const first = scales.parallelScales!.scaleStates;
		expect(first.map((s) => s.name)).toEqual(['"pc_one"."pc_a"', '"pc_one"."pc_b"']);
		scales.setParallelColumns('pc', ['pc_a', 'pc_b'], 'pc_two');
		const second = scales.parallelScales!.scaleStates;
		expect(second.map((s) => s.name)).toEqual(['"pc_two"."pc_a"', '"pc_two"."pc_b"']);
		expect(registry.findScale(first[0].name, 'linear')).toBeNull();
	});

	it('holds axes and manual axis order on suspend, and releases on unmount or non-parallel takeover', () => {
		const noop = () => {};
		const scales = new ChartScales({
			gpuCoordinator: {
				addPhysicsCallback: noop,
				addFrameCallback: noop,
				removePhysicsCallback: noop,
				removeFrameCallback: noop,
				invalidateChart: noop
			} as never,
			scaleRegistry: registry,
			layout: { chartId: `chart-${++charts}` } as never
		});

		scales.setParallelColumns('pc', ['p_a', 'p_b', 'p_c'], 'pc_tbl');
		scales.reorderParallelAxis(0, 2);
		const heldBefore = scales.parallelScales!;
		expect(heldBefore.axisOrder).toEqual([1, 2, 0]);

		// Suspending the sole parallel mark keeps the axes and manual axis order.
		scales.setParallelColumns('pc', [], null, { holdIfEmpty: true });
		expect(scales.parallelScales?.columns).toEqual(['p_a', 'p_b', 'p_c']);
		expect(scales.parallelScales?.axisOrder).toEqual([1, 2, 0]);
		expect(scales.parallelScales?.scaleStates).toEqual(heldBefore.scaleStates);

		// Showing the same mark again reuses the scales and keeps the axis order.
		scales.setParallelColumns('pc', ['p_a', 'p_b', 'p_c'], 'pc_tbl');
		expect(scales.parallelScales?.axisOrder).toEqual([1, 2, 0]);
		expect(scales.parallelScales?.scaleStates).toEqual(heldBefore.scaleStates);

		// Suspending and then letting a non-parallel mark register on y releases the held axes.
		scales.setParallelColumns('pc', [], null, { holdIfEmpty: true });
		expect(scales.parallelScales).not.toBeNull();
		scales.registerScaleType('y', 'linear', SCALE_PRIORITIES.PREFER, 'dot-1', {}, 'y_col');
		expect(scales.parallelScales).toBeNull();
		expect(registry.findScale(heldBefore.scaleStates[0].name, 'linear')).toBeNull();

		// Unmounting (without holdIfEmpty) clears axes directly even with no y mark.
		scales.unregisterScaleType('y', 'dot-1');
		scales.setParallelColumns('pc', ['p_a', 'p_b'], 'pc_tbl');
		expect(scales.parallelScales).not.toBeNull();
		scales.setParallelColumns('pc', []);
		expect(scales.parallelScales).toBeNull();
	});
});

describe('a pinned domain (xDomain)', () => {
	it("makes the axis the chart's own, though its column is shared", () => {
		const a = onX(chart({ xDomain: [0, 100] }), 'pinned_v');
		const b = onX(chart(), 'pinned_v');
		const c = onX(chart(), 'pinned_v');
		expect(a).not.toBe(b);
		expect(b).toBe(c);
	});

	it("passed as null, still the chart's own: it may be set later", () => {
		const a = onX(chart({ xLabel: 'Pinned later', xDomain: null }), 'v');
		const b = onX(chart({ xLabel: 'Pinned later' }), 'v');
		expect(a).not.toBe(b);
	});

	it('cleared to undefined after being set, keeps the same scale (it springs back)', () => {
		let domain: [number, number] | undefined = [0, 100];
		const scales = new ChartScales({
			gpuCoordinator: {} as never,
			scaleRegistry: registry,
			layout: { chartId: `chart-${++charts}` } as never,
			xLabel: 'Cleared later',
			get xDomain() {
				return domain;
			}
		});
		const pinned = onX(scales, 'v', 'cleared-1');
		domain = undefined;
		expect(onX(scales, 'v', 'cleared-2')).toBe(pinned);
		expect(onX(chart({ xLabel: 'Cleared later' }), 'v')).not.toBe(pinned);
	});

	it('stays in a named group, which is shared on purpose', () => {
		const a = onX(chart({ xScale: 'pinned-group', xDomain: [0, 100] }), 'v');
		const b = onX(chart({ xScale: 'pinned-group' }), 'w');
		expect(a).toBe(b);
	});
});

describe('named groups', () => {
	it('do not capture a chart whose column or label has the same text', () => {
		const named = onX(chart({ xScale: 'capture' }), 'dep_delay');
		expect(named).not.toBe(onX(chart(), 'capture'));
		expect(named).not.toBe(onX(chart({ xLabel: 'capture' }), 'arr_delay'));
	});

	it.each(['band', 'point'])('are ignored with one warning on a %s axis', (type) => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const on = (column: string, xScale?: string) => {
			const scales = chart({ xScale });
			scales.registerScaleType('x', type, SCALE_PRIORITIES.MANDATE, 'm', {}, column);
			return scales.xScaleState;
		};
		const departure = on(`dep_${type}`, 'schedule');
		expect(warn.mock.calls.filter(([m]) => String(m).includes('is ignored'))).toHaveLength(1);
		// Never one scale for two columns; the same column shares as it does unnamed.
		expect(on(`arr_${type}`, 'schedule')).not.toBe(departure);
		expect(on(`dep_${type}`)).toBe(departure);
		warn.mockRestore();
	});
});

describe('time axes share as numeric ones do', () => {
	// Each mark draws its own date column from the shared origin, so two date
	// columns can be one axis: a timeline's start and end, or order and ship dates.
	function onTime(scales: ChartScales, column: string) {
		scales.registerScaleType('x', 'time', SCALE_PRIORITIES.MANDATE, `t${charts}`, {}, column);
		return scales.xScaleState;
	}

	it('a named group shares two date columns, without a warning', () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const a = onTime(chart({ xScale: 'schedule' }), 'started');
		const b = onTime(chart({ xScale: 'schedule' }), 'ended');
		expect(a).toBe(b);
		expect(warn.mock.calls.filter(([m]) => String(m).includes('is ignored'))).toEqual([]);
		warn.mockRestore();
	});

	it('the same label does not share two date columns (a group does)', () => {
		const a = onTime(chart({ xLabel: 'when' }), 'ordered');
		const b = onTime(chart({ xLabel: 'when' }), 'shipped');
		expect(a).not.toBe(b);
	});

	it('without a label, only the same column shares', () => {
		const a = onTime(chart(), 'opened');
		expect(onTime(chart(), 'closed')).not.toBe(a);
		expect(onTime(chart(), 'opened')).toBe(a);
	});

	it('a following chart in the same group takes the overview on another date column', () => {
		const overview = chart({ xScale: 'period' });
		const written = onTime(overview, 'from_date');
		const release = overview.registerBrushTarget('x');
		const follower = chart({ xScale: 'period', useXSelection: true });
		const own = onTime(follower, 'to_date');
		expect(own).not.toBe(written);
		expect(follower.selectionSourceScale('x')).toBe(written);
		release?.();
	});

	it('a label does not link a follower to another date column', () => {
		const overview = chart({ xLabel: 'unlinked span' });
		onTime(overview, 'unlinked_from');
		const release = overview.registerBrushTarget('x');
		const follower = chart({ xLabel: 'unlinked span', useXSelection: true });
		onTime(follower, 'unlinked_to');
		expect(follower.selectionSourceScale('x')).toBeNull();
		release?.();
	});

	it('of several brushed overviews, a follower takes the one on its own column', () => {
		const from = chart({ xScale: false });
		onTime(from, 'from_date');
		const releaseFrom = from.registerBrushTarget('x');
		const to = chart({ xScale: false });
		const own = onTime(to, 'to_date');
		const releaseTo = to.registerBrushTarget('x');

		const follower = chart({ xScale: false, useXSelection: true });
		onTime(follower, 'to_date');
		// from_date's brush registered first; the follower links by its column.
		expect(follower.selectionSourceScale('x')).toBe(own);
		releaseFrom?.();
		releaseTo?.();
	});
});

describe('a window copied between two time scales', () => {
	// What the link effects do with it (they are $effects, which do not run in
	// this server-side test environment): each time scale counts its offsets
	// from its own origin, so a window is shifted by the gap between them.
	const day = (d: string) => new Date(`${d}T00:00:00Z`);
	function timeScale(earliest: string, latest: string) {
		const scale = new TimeScaleState('t', [0, 1], 'time', [1e-6, 1e6], {}, null);
		scale.addDatetimeExtent([day(earliest), day(latest)], 'm', { instant: true });
		return scale;
	}

	it('lands on the same dates, not shifted by the gap between origins', () => {
		const overview = timeScale('2024-01-01', '2024-06-01'); // on from_date
		const follower = timeScale('2024-02-01', '2024-07-01'); // on to_date
		const brush = [
			overview.dateToOffset(day('2024-03-01'))!,
			overview.dateToOffset(day('2024-03-10'))!
		];

		const shift = originShift(overview, follower)!;
		const window = brush.map((offset) => follower.offsetToDate(offset + shift)?.toISOString());
		expect(window).toEqual(['2024-03-01T00:00:00.000Z', '2024-03-10T00:00:00.000Z']);
		// And back: the follower's zoom moves the brush to the same dates.
		const back = originShift(follower, overview)!;
		expect(overview.offsetToDate(follower.dateToOffset(day('2024-03-10'))! + back)).toEqual(
			day('2024-03-10')
		);
	});

	it('no shift between numeric scales, and none known before an origin', () => {
		const empty = new TimeScaleState('t', [0, 1], 'time', [1e-6, 1e6], {}, null);
		expect(originShift(timeScale('2024-01-01', '2024-02-01'), empty)).toBeNull();
		const linear = onX(chart(), 'shift_linear') as LinearScaleState;
		expect(originShift(linear, linear)).toBe(0);
	});
});

describe('an aggregate among several marks', () => {
	it.each([
		['first', [count(), 'target']],
		['last', ['target', count()]]
	] as const)('registered %s: the axis counts as an aggregate’s', (_order, columns) => {
		const mixed = chart();
		columns.forEach((column, i) => onX(mixed, column, `mark-${i}`));
		// Resolved directly: Vitest compiles runes for the server, where
		// scaleConfigurations keeps what it computed after the first registration.
		const resolved = resolveScaleConfiguration(mixed.scaleRequirements.x as never);
		expect(resolved?.aggregate).toBe(true);
	});
});

describe('the scale a following chart takes its domain from', () => {
	function link(
		overview: Parameters<typeof chart>[0],
		detail: Parameters<typeof chart>[0],
		column: () => unknown
	) {
		const source = chart(overview);
		const written = onX(source, column());
		const release = source.registerBrushTarget('x');
		const follower = chart({ ...detail, useXSelection: true });
		const own = onX(follower, column());
		return { written, release, follower, own };
	}

	it.each([
		['both default', {}, {}, () => 'link_a'],
		['detail xScale={false}', {}, { xScale: false }, () => 'link_b'],
		['overview xScale={false}', { xScale: false }, {}, () => 'link_c'],
		['different group names', { xScale: 'over' }, { xScale: 'detail' }, () => 'link_d'],
		['an unlabelled aggregate', {}, {}, () => count()]
	] as const)('%s: the scale the brush writes', (_name, overview, detail, column) => {
		const { written, release, follower, own } = link(overview, detail, column);
		expect(follower.selectionSourceScale('x')).toBe(written);
		expect(own).not.toBe(written);
		release?.();
	});

	it('prefers the brushed overview to an unbrushed chart sharing the column', () => {
		onX(chart(), 'link_e');
		const { written, follower, release } = link({ xScale: false }, {}, () => 'link_e');
		expect(follower.selectionSourceScale('x')).toBe(written);
		release?.();
	});

	it('stops following a chart-local overview once its brush is gone', () => {
		const { follower, release } = link({ xScale: false }, {}, () => 'link_f');
		release?.();
		expect(follower.selectionSourceScale('x')).toBeNull();
	});

	it('a following chart’s own brush is no source for a follower by column', () => {
		const overview = chart();
		const written = onX(overview, 'link_g');
		const releaseOverview = overview.registerBrushTarget('x');
		// Registered first, so a lookup that did not leave it out would take it.
		const range = chart({ useXSelection: true });
		onX(range, 'link_g');
		const releaseRange = range.registerBrushTarget('x');
		releaseOverview?.();
		const follower = chart({ useXSelection: true });
		onX(follower, 'link_g');
		// The overview's brush gone, the column's shared scale; never the range's.
		expect(follower.selectionSourceScale('x')).toBe(written);
		releaseRange?.();
	});
});

describe('a cascade: following a brush by its filter group', () => {
	it('overview → range → detail, on one table and column', () => {
		const overview = chart();
		const written = onX(overview, 'cascade_a');
		const releaseB1 = overview.registerBrushTarget('x', 'b1');
		const range = chart({ useXSelection: 'b1' });
		const rangeScale = onX(range, 'cascade_a');
		const releaseB2 = range.registerBrushTarget('x', 'b2');
		const detail = chart({ useXSelection: 'b2' });
		const detailScale = onX(detail, 'cascade_a');

		expect(range.selectionSourceScale('x')).toBe(written);
		expect(detail.selectionSourceScale('x')).toBe(rangeScale);
		expect(new Set([written, rangeScale, detailScale]).size).toBe(3);
		// A follower by column still takes the overview, not the range.
		const plain = chart({ useXSelection: true });
		onX(plain, 'cascade_a');
		expect(plain.selectionSourceScale('x')).toBe(written);

		releaseB2?.();
		expect(detail.selectionSourceScale('x')).toBeNull();
		releaseB1?.();
	});

	it('across tables and columns, which a follower by column cannot cross', () => {
		const overview = chart();
		const written = onTable(overview, 'cascade_from', 'cascade_t1');
		const release = overview.registerBrushTarget('x', 'b3');
		const follower = chart({ useXSelection: 'b3' });
		onTable(follower, 'cascade_to', 'cascade_t2');
		expect(follower.selectionSourceScale('x')).toBe(written);
		release?.();
	});

	it('not its own brush, and not a brush of another filter group or scale type', () => {
		const range = chart({ useXSelection: 'b4' });
		onX(range, 'cascade_b');
		const releaseOwn = range.registerBrushTarget('x', 'b4');
		expect(range.selectionSourceScale('x')).toBeNull();

		const other = chart();
		onX(other, 'cascade_b');
		const releaseOther = other.registerBrushTarget('x', 'b5');
		expect(range.selectionSourceScale('x')).toBeNull();

		const time = chart({ xScale: false });
		time.registerScaleType('x', 'time', SCALE_PRIORITIES.MANDATE, 'cascade-t', {}, 'cascade_ts');
		const releaseTime = time.registerBrushTarget('x', 'b4');
		expect(range.selectionSourceScale('x')).toBeNull();

		releaseOwn?.();
		releaseOther?.();
		releaseTime?.();
	});
});

describe('the title of an axis without a label', () => {
	const titleOf = (value: unknown, xLabel?: string) => {
		const scales = chart({ xLabel });
		onX(scales, value);
		return scales.xTitle;
	};

	it.each([
		['a column', () => 'temp_max', 'temp_max'],
		['column(), unquoted', () => column('economy (mpg)'), 'economy (mpg)'],
		['a bin of a column', () => bin('distance'), 'distance'],
		['a bin of column()', () => bin(column('flipper_length')), 'flipper_length']
	] as const)('%s: its name', (_name, value, title) => {
		expect(titleOf(value())).toBe(title);
	});

	it.each([
		['a date function (/mosaic/weather)', () => dateMonthDay('date')],
		['count()', () => count()],
		['sum()', () => sum('fare')],
		['a sql fragment', () => sql`100.0 / ${column('economy (mpg)')}`],
		['a bin of an expression', () => bin(dateMonthDay('date'))],
		['a constant', () => 10]
	] as const)('%s: none, never SQL', (_name, value) => {
		expect(titleOf(value())).toBeNull();
	});

	it('a label always wins, and an empty one hides the title', () => {
		expect(titleOf(dateMonthDay('date'), 'Day of year')).toBe('Day of year');
		expect(titleOf('temp_max', '')).toBe('');
	});

	it.each([
		['one column twice', () => ['temp', 'temp'], 'temp'],
		['a column and a constant rule', () => [10, 'temp'], 'temp'],
		['two columns', () => ['Open', 'Close'], null],
		['a column, then an expression', () => ['target', count()], null],
		['an expression, then a column', () => [count(), 'target'], null]
	] as const)('several marks, %s', (_name, values, title) => {
		const scales = chart();
		values().forEach((value, i) => onX(scales, value, `title-${i}`));
		const resolved = resolveScaleConfiguration(scales.scaleRequirements.x as never);
		expect(resolved?.title).toBe(title);
	});
});

describe('scaleTypes when the sole mark unregisters (hide/show)', () => {
	it('retains the last resolved scale types instead of bouncing through linear', () => {
		// Before any mark has registered: provisional linear default.
		expect(resolveScaleTypes({ x: null, y: null }, { x: null, y: null })).toEqual({
			x: 'linear',
			y: 'linear'
		});

		// Active requirements resolve directly.
		expect(
			resolveScaleTypes({ x: { type: 'time' }, y: { type: 'log' } }, { x: null, y: null })
		).toEqual({
			x: 'time',
			y: 'log'
		});

		// Sole mark hidden: requirements empty, retained types prevent linear bounce.
		expect(resolveScaleTypes({ x: null, y: null }, { x: 'time', y: 'log' })).toEqual({
			x: 'time',
			y: 'log'
		});

		// A genuinely new requirement overrides the retained type.
		expect(resolveScaleTypes({ x: { type: 'point' }, y: null }, { x: 'time', y: 'log' })).toEqual({
			x: 'point',
			y: 'log'
		});

		// ChartScales itself keeps its resolved scale instance across unregisterScaleType.
		const scales = chart();
		scales.registerScaleType('x', 'time', SCALE_PRIORITIES.PREFER, 'line-1', {}, 'Date', {
			table: 'aapl'
		});
		const xBefore = scales.xScaleState;
		expect(scales.scaleTypes.x).toBe('time');

		scales.unregisterScaleType('x', 'line-1');
		expect(scales.xScaleState).toBe(xBefore);
	});

	it('retains the last inferred axis title when 0 marks remain, while explicit labels and new marks win', () => {
		// Explicit label (including empty string) always wins.
		expect(resolveAxisTitle('Price', { title: 'Close' }, 'Open')).toBe('Price');
		expect(resolveAxisTitle('', { title: 'Close' }, 'Open')).toBe('');
		expect(resolveAxisTitle('Price', null, 'Open')).toBe('Price');

		// Sole mark hidden (config null): retain last inferred title.
		expect(resolveAxisTitle(undefined, null, 'Close')).toBe('Close');
		expect(resolveAxisTitle(null, null, 'Date')).toBe('Date');

		// Another mark enabled with a different column wins.
		expect(resolveAxisTitle(undefined, { title: 'Volume' }, 'Close')).toBe('Volume');

		// Active config with null title (disagreeing columns or aggregate) clears rather than falling back.
		expect(resolveAxisTitle(undefined, { title: null }, 'Close')).toBeNull();
	});
});
