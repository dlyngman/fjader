import { describe, it, expect } from 'vitest';
import { BrushWindow, followed } from './BrushWindow.svelte';
import { ChartScales, linkSelectionBackward, linkSelectionForward } from './ChartScales.svelte';
import { LinearScaleState } from './LinearScaleState.svelte';
import { ScaleRegistry } from './ScaleRegistry.svelte';
import { SCALE_PRIORITIES } from './ScalePriorities';
import { TimeScaleState } from './TimeScaleState.svelte';

/**
 * A brush holds its own range, whatever scale it is on: two on one scale do
 * not write over each other. A following chart takes the last one moved that
 * is still drawn.
 */

const axis = () => {
	const s = new LinearScaleState('x');
	s.addMark([0, 100], 'm', { instant: true });
	s.entered = true;
	return s;
};
const day = (d: string) => new Date(`${d}T00:00:00Z`);
function timeAxis(earliest: string, latest: string) {
	const s = new TimeScaleState('t', [0, 1], 'time', [1e-6, 1e6], {}, null);
	s.addDatetimeExtent([day(earliest), day(latest)], 'm', { instant: true });
	return s;
}
const range = (w: BrushWindow, s: LinearScaleState) => {
	const r = w.rangeOn(s);
	return r && [...r];
};

describe('a brush’s window', () => {
	it('is its own, beside another on the same scale', () => {
		const s = axis();
		const [a, b] = [new BrushWindow(), new BrushWindow()];
		a.set(s, 10, 20, 'brush');
		b.set(s, 60, 70, 'brush');
		b.clear();
		expect(range(a, s)).toEqual([10, 20]);
		expect(range(b, s)).toBeNull();
		expect([a.drawn, a.source, b.drawn, b.source]).toEqual([true, 'brush', false, null]);
	});

	it('is the same dates on another time axis, and once either origin moves', () => {
		const overview = timeAxis('2024-01-01', '2024-06-01');
		const detail = timeAxis('2024-02-01', '2024-07-01');
		const w = new BrushWindow();
		const [from, to] = ['2024-03-01', '2024-03-10'].map((d) => overview.dateToOffset(day(d))!);
		w.set(overview, from, to, 'brush');
		const dates = (s: TimeScaleState) =>
			range(w, s)!.map((v) => s.offsetToDate(v)!.toISOString().slice(0, 10));
		expect(dates(overview)).toEqual(['2024-03-01', '2024-03-10']);
		expect(dates(detail)).toEqual(['2024-03-01', '2024-03-10']);
		for (const s of [overview, detail]) {
			s.addDatetimeExtent([day('2020-01-01'), day('2021-01-01')], 'n', { instant: true });
			expect(dates(overview)).toEqual(['2024-03-01', '2024-03-10']);
			expect(dates(detail)).toEqual(['2024-03-01', '2024-03-10']);
		}
	});

	it('names no instant while a time axis has no origin', () => {
		const empty = new TimeScaleState('t', [0, 1], 'time', [1e-6, 1e6], {}, null);
		const w = new BrushWindow();
		w.set(timeAxis('2024-01-01', '2024-02-01'), 1, 2, 'brush');
		expect(range(w, empty)).toBeNull();
		w.set(empty, 1, 2, 'brush');
		expect(range(w, timeAxis('2024-01-01', '2024-02-01'))).toBeNull();
		expect(w.drawn).toBe(true);
	});
});

describe('which brush a chart follows', () => {
	const s = axis();
	const brushes = () => [0, 1, 2].map((id) => ({ id, window: new BrushWindow() }));
	const id = (all: ReturnType<typeof brushes>) => followed(all)?.id ?? null;

	it('the last one moved, a drag of an earlier one included', () => {
		const all = brushes();
		all[0].window.set(s, 1, 2, 'brush');
		expect(id(all)).toBe(0);
		all[2].window.set(s, 3, 4, 'brush');
		expect(id(all)).toBe(2);
		all[0].window.set(s, 1, 3, 'brush');
		expect(id(all)).toBe(0);
	});

	it('the last one moved of those still drawn, once it is cleared', () => {
		const all = brushes();
		for (const { window } of all) window.set(s, 1, 2, 'brush');
		all[2].window.clear();
		expect(id(all)).toBe(1);
		all[1].window.clear();
		expect(id(all)).toBe(0);
	});

	it('with none drawn, the last one moved, else the oldest: where a pan draws one', () => {
		const all = brushes();
		expect(id(all)).toBe(0);
		all[1].window.set(s, 1, 2, 'brush');
		all[1].window.clear();
		expect(id(all)).toBe(1);
		expect(followed([])).toBeNull();
	});
});

describe('the link between a brush and a chart following it', () => {
	it('goes both ways, and back to the data when the brush goes', () => {
		const [overview, detail] = [axis(), axis()];
		const w = new BrushWindow();
		w.set(overview, 10, 20, 'brush');
		linkSelectionForward(w, detail);
		expect([...detail.domain.target]).toEqual([10, 20]);
		detail.domain.set([30, 40]);
		linkSelectionBackward(detail, w);
		expect(range(w, overview)).toEqual([30, 40]);
		expect(w.source).toBe('external');
		// Taken off the page: nothing left to follow.
		linkSelectionForward(null, detail);
		expect([...detail.domain.target]).toEqual([0, 100]);
	});

	it('a brush drawn by a zoom of the detail holds it as one drawn by hand', () => {
		const detail = axis();
		const w = new BrushWindow();
		detail.domain.set([30, 40]);
		linkSelectionBackward(detail, w);
		expect(range(w, detail)).toEqual([30, 40]);
		// The forward link finds the detail there already.
		linkSelectionForward(w, detail);
		w.clear();
		linkSelectionForward(w, detail);
		expect([...detail.domain.target]).toEqual([0, 100]);
	});

	it('a detail back at its full extent clears the brush', () => {
		const detail = axis();
		const w = new BrushWindow();
		w.set(detail, 10, 20, 'brush');
		linkSelectionBackward(detail, w);
		expect(w.drawn).toBe(false);
	});
});

describe('of several brushes on one axis', () => {
	const registry = new ScaleRegistry();
	let charts = 0;
	const chart = (props: Record<string, unknown> = {}) => {
		const scales = new ChartScales({
			gpuCoordinator: {} as never,
			scaleRegistry: registry,
			layout: { chartId: `brush-${++charts}` } as never,
			...props
		});
		scales.registerScaleType('x', 'linear', SCALE_PRIORITIES.PREFER, `m${charts}`, {}, 'v');
		return scales;
	};

	it('a named follower takes its filter group’s, and an unnamed one the last moved', () => {
		const [a, b] = [chart(), chart()];
		const s = a.xScaleState as LinearScaleState;
		expect(b.xScaleState).toBe(s);
		const [sales, returns] = [new BrushWindow(), new BrushWindow()];
		const release = [
			a.registerBrushTarget('x', sales, 'sales'),
			b.registerBrushTarget('x', returns, 'returns')
		];
		const named = chart({ useXSelection: 'sales' });
		const any = chart({ useXSelection: true });
		sales.set(s, 10, 20, 'brush');
		returns.set(s, 60, 70, 'brush');
		expect(named.selectionSource('x')?.window).toBe(sales);
		expect(any.selectionSource('x')?.window).toBe(returns);
		returns.clear();
		expect(any.selectionSource('x')?.window).toBe(sales);
		release.forEach((r) => r?.());
	});

	it('with no brush, charts following one scale take the same window', () => {
		chart();
		const [a, b] = [chart({ useXSelection: true }), chart({ useXSelection: true })];
		const source = a.selectionSource('x');
		expect(source).not.toBeNull();
		expect(b.selectionSource('x')).toBe(source);
	});
});
