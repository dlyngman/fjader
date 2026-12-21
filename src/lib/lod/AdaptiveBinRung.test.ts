/**
 * A mark re-bins when the rebin level of its view changes and the resolved bins
 * differ: decided from the view alone, with no baseline of the rung's own.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { AdaptiveBinRung } from './AdaptiveBinRung.svelte';
import { bin, rebinLevel } from '$lib/sql/bin';

const INFO = { v: { min: 0, max: 1000 } };

function harness() {
	const frames: Array<() => void> = [];
	const coordinator = {
		addFrameCallback: (fn: () => void) => frames.push(fn),
		removeFrameCallback: (fn: () => void) => frames.splice(frames.indexOf(fn), 1)
	};
	const target: [number, number] = [0, 1000];
	/** The domain as drawn: the target's unless a test springs it apart. */
	const current: [number, number] = [0, 1000];
	const chart = {
		xScaleState: { domain: { target, current } },
		yScaleState: null,
		innerWidth: 400,
		innerHeight: 300,
		binStepMultiplier: 1
	};
	/** A mark: its rung, the domain its bins were last resolved at, its re-bins. */
	const mark = (
		differ = true,
		more: Partial<ConstructorParameters<typeof AdaptiveBinRung>[2]> = {}
	) => {
		const state = { domain: null as [number, number] | null, rebins: [] as number[][], asked: 0 };
		const rung = new AdaptiveBinRung(coordinator as never, chart as never, {
			binAxes: ['x'],
			getData: () => ({ getColumn: () => null, length: 3 }),
			levelOf: (_axis, lo, hi) => rebinLevel(hi - lo, 1000),
			binsDiffer: () => {
				state.asked++;
				return differ;
			},
			triggerReBin: (_axis, domain) => {
				state.domain = [domain[0], domain[1]];
				state.rebins.push([domain[0], domain[1]]);
			},
			...more
		});
		return { rung, state, bins: () => bin('v').padding(INFO, 'linear', state.domain) };
	};
	/** Move the view (drawn at `drawn`, else at it), render a frame, and let the debounce run. */
	const view = (lo: number, hi: number, drawn: [number, number] = [lo, hi]) => {
		target[0] = lo;
		target[1] = hi;
		current[0] = drawn[0];
		current[1] = drawn[1];
		for (const frame of [...frames]) frame();
		vi.advanceTimersByTime(20);
	};
	/** Move the view and render a frame, without letting any timer run. */
	const frameAt = (lo: number, hi: number, drawn: [number, number]) => {
		target[0] = lo;
		target[1] = hi;
		current[0] = drawn[0];
		current[1] = drawn[1];
		for (const frame of [...frames]) frame();
	};
	return { mark, view, frames, frameAt };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('AdaptiveBinRung', () => {
	it('does not re-bin on a pan, however far', () => {
		const { mark, view } = harness();
		const a = mark();
		view(0, 1000);
		view(0, 300);
		expect(a.state.rebins).toHaveLength(1);
		for (let lo = 0; lo <= 700; lo += 70) view(lo, lo + 300);
		expect(a.state.rebins).toHaveLength(1);
	});

	it('counts first bins planned at a view from that view’s level', () => {
		// Planned at a narrow view the chart no longer shows (a scale that kept
		// another column's view): the whole extent is another level, so it re-bins.
		const stale = harness();
		const a = stale.mark();
		a.rung.resolvedAt('x', 0, 10);
		stale.view(0, 1000);
		expect(a.state.rebins).toEqual([[0, 1000]]);

		// Planned at the view the chart shows: nothing to re-bin.
		const zoomed = harness();
		const b = zoomed.mark();
		b.rung.resolvedAt('x', 0, 10);
		zoomed.view(0, 10);
		expect(b.state.rebins).toEqual([]);

		// Not planned at a view: level 0, as before, and a narrow view re-bins.
		const plain = harness();
		const c = plain.mark();
		plain.view(0, 10);
		expect(c.state.rebins).toEqual([[0, 10]]);
	});

	it('re-bins when the view reaches another level, to the view at that moment', () => {
		const { mark, view } = harness();
		const a = mark();
		view(0, 1000);
		view(0, 900);
		expect(a.state.rebins).toEqual([]);
		view(0, 600);
		expect(a.state.rebins).toEqual([[0, 600]]);
	});

	it('two marks seeded apart have the same bins at every view', () => {
		const { mark, view } = harness();
		const first = mark();
		view(0, 1000);
		view(0, 520);
		// The second mounts after the view has moved, and sees other frames.
		const second = mark();
		const widths = [520, 470, 410, 300, 260, 150, 90, 200, 480, 760, 1000, 640];
		for (const width of widths) {
			view(100, 100 + width);
			expect(second.bins()).toEqual(first.bins());
		}
		expect(first.state.rebins.length).toBeGreaterThan(3);
	});

	it('comes back to the same bins after zooming in and out', () => {
		const { mark, view } = harness();
		const a = mark();
		view(0, 400);
		const before = a.bins();
		view(0, 30);
		expect(a.bins()).not.toEqual(before);
		view(200, 600);
		expect(a.bins()).toEqual(before);
	});

	it('sends nothing when the bins at the new level are the same, and asks once', () => {
		const { mark, view } = harness();
		const a = mark(false);
		view(0, 1000);
		view(0, 600);
		view(0, 600);
		view(10, 610);
		expect(a.state.rebins).toEqual([]);
		expect(a.state.asked).toBe(1);
	});

	it('re-bins on a change of the step multiplier, at the view it has', () => {
		const { mark, view, frames } = harness();
		const a = mark();
		view(0, 1000);
		expect(a.state.rebins).toEqual([]);
		// The harness's chart object is the rung's: the frame callback reads it.
		a.rung.adjustResolution(-1);
		expect(frames).toHaveLength(1);
	});

	it('allocates no view per frame: the viewport callback gets the same buffer', () => {
		const seen = new Set<unknown>();
		const frames: Array<() => void> = [];
		const rung = new AdaptiveBinRung(
			{
				addFrameCallback: (fn: () => void) => frames.push(fn),
				removeFrameCallback: () => {}
			} as never,
			{ xScaleState: { domain: { target: [0, 1000] } }, binStepMultiplier: 1 } as never,
			{
				binAxes: ['x'],
				getData: () => ({ getColumn: () => null, length: 1 }),
				levelOf: () => 0,
				binsDiffer: () => true,
				triggerReBin: () => {},
				onViewport: (_axis, domain) => seen.add(domain)
			}
		);
		for (let i = 0; i < 5; i++) frames[0]();
		expect(seen.size).toBe(1);
		rung.destroy();
	});
});

describe('Shift+scroll at a held bound', () => {
	/** A rung over a chart whose multiplier moves by what it is asked, and bins held as told. */
	function rungHeld() {
		const chart = {
			xScaleState: { domain: { target: [0, 1000] } },
			binStepMultiplier: 1,
			adjustBinMultiplier(delta: number) {
				this.binStepMultiplier += delta;
				return true;
			}
		};
		const state = { held: null as 'finest' | 'coarsest' | null };
		const rung = new AdaptiveBinRung(
			{ addFrameCallback: () => {}, removeFrameCallback: () => {} } as never,
			chart as never,
			{
				binAxes: ['x'],
				getData: () => null,
				levelOf: () => 0,
				binsDiffer: () => true,
				triggerReBin: () => {},
				held: () => state.held
			}
		);
		return { rung, chart, state };
	}

	it('leaves the multiplier where it is past the bound it is held at', () => {
		const { rung, chart, state } = rungHeld();
		state.held = 'finest';
		for (let i = 0; i < 20; i++) expect(rung.adjustResolution(-40)).toBe(false);
		expect(chart.binStepMultiplier).toBe(1);
		state.held = 'coarsest';
		for (let i = 0; i < 20; i++) expect(rung.adjustResolution(40)).toBe(false);
		expect(chart.binStepMultiplier).toBe(1);
		rung.destroy();
	});

	it('moves at once the other way: no steps to unwind first', () => {
		const { rung, chart, state } = rungHeld();
		state.held = 'finest';
		for (let i = 0; i < 20; i++) rung.adjustResolution(-40);
		expect(rung.adjustResolution(40)).toBe(true);
		expect(chart.binStepMultiplier).toBeCloseTo(1 - 0.035);
		rung.destroy();
	});

	it('takes no step for a gesture of no delta', () => {
		const { rung, chart } = rungHeld();
		expect(rung.adjustResolution(0)).toBe(false);
		expect(chart.binStepMultiplier).toBe(1);
		rung.destroy();
	});
});

describe('the bins readout', () => {
	function rungWith(label: string | null, held: 'finest' | 'coarsest' | null) {
		const views: number[][] = [];
		const rung = new AdaptiveBinRung(
			{ addFrameCallback: () => {}, removeFrameCallback: () => {} } as never,
			{ xScaleState: { domain: { target: [100, 900] } }, binStepMultiplier: 1 } as never,
			{
				binAxes: ['x'],
				getData: () => null,
				levelOf: () => 0,
				binsDiffer: () => true,
				triggerReBin: () => {},
				held: () => held,
				binLabel: (_axis, lo, hi) => {
					views.push([lo, hi]);
					return label;
				}
			}
		);
		return { rung, views };
	}

	it('the bins as planned at the view now', () => {
		const { rung, views } = rungWith('1 h bins', null);
		expect(rung.readout()).toBe('1 h bins');
		expect(views).toEqual([[100, 900]]);
		rung.destroy();
	});

	it('with the bound the bins are held at', () => {
		const { rung } = rungWith('1 h bins', 'finest');
		expect(rung.readout()).toBe('1 h bins · finest');
		rung.destroy();
	});

	it('nothing without a label', () => {
		const { rung } = rungWith(null, 'coarsest');
		expect(rung.readout()).toBeNull();
		rung.destroy();
	});
});

describe('the palette’s step row', () => {
	const stepRow = (stepLabel?: () => string | null) => {
		const edges: Record<string, number[]> = { x1: [0], x2: [0.5] };
		const rung = new AdaptiveBinRung(
			{ addFrameCallback: () => {}, removeFrameCallback: () => {} } as never,
			{ xScaleState: { domain: { target: [0, 10] } }, binStepMultiplier: 1 } as never,
			{
				binAxes: ['x'],
				getData: () => ({ getColumn: (ch) => edges[ch] ?? null, length: 1 }),
				levelOf: () => 0,
				binsDiffer: () => true,
				triggerReBin: () => {},
				stepLabel
			}
		);
		const row = rung
			.param()
			.readouts?.()
			.find((r) => r.label === 'step');
		rung.destroy();
		return row?.value;
	};

	it('as the readout writes the step', () => {
		expect(stepRow(() => '0.5')).toBe('0.5');
		expect(stepRow(() => '1 h')).toBe('1 h');
	});

	it('the first bin’s width where the step has no words', () => {
		expect(stepRow(() => null)).toBe('0.500');
		expect(stepRow()).toBe('0.500');
	});
});

describe('the bins readout at the multiplier’s bounds', () => {
	function rungAt(multiplier: number, held: 'finest' | 'coarsest' | null = null) {
		return new AdaptiveBinRung(
			{ addFrameCallback: () => {}, removeFrameCallback: () => {} } as never,
			{ xScaleState: { domain: { target: [0, 1000] } }, binStepMultiplier: multiplier } as never,
			{
				binAxes: ['x'],
				getData: () => null,
				levelOf: () => 0,
				binsDiffer: () => true,
				triggerReBin: () => {},
				held: () => held,
				binLabel: () => '12 h bins'
			}
		);
	}

	it('names the bound a bar chart’s multiplier is clamped at', () => {
		expect(rungAt(20).readout()).toBe('12 h bins · finest');
		expect(rungAt(0.1).readout()).toBe('12 h bins · coarsest');
		expect(rungAt(4.5).readout()).toBe('12 h bins');
	});

	it('a path mark’s own bound first', () => {
		expect(rungAt(4.5, 'finest').readout()).toBe('12 h bins · finest');
	});

	describe('held until its window holds the drawn domain', () => {
		/** As Bins answers it: the target's window, 1.5 views each side. */
		const covers = (
			_axis: 'x' | 'y',
			t: readonly [number, number],
			d: readonly [number, number]
		) => {
			const w = t[1] - t[0];
			return d[0] >= t[0] - 1.5 * w && d[1] <= t[1] + 1.5 * w;
		};

		it('waits on a deep zoom-in while the drawn domain is wider, then re-bins at the target', () => {
			const { mark, view } = harness();
			const a = mark(true, { rebinCovers: covers });
			view(0, 1000);
			const first = a.state.rebins.length;
			// The target jumps to [500, 510]; the drawn domain springs in.
			view(500, 510, [0, 1000]);
			view(500, 510, [300, 700]);
			expect(a.state.rebins).toHaveLength(first);
			view(500, 510, [495, 520]);
			expect(a.state.rebins.at(-1)).toEqual([500, 510]);
		});

		it('re-bins a zoom-out in the frame, without the debounce', () => {
			const { mark, view, frameAt } = harness();
			const a = mark(true, { rebinCovers: covers });
			view(500, 510);
			const first = a.state.rebins.length;
			frameAt(0, 1000, [495, 515]);
			expect(a.state.rebins).toHaveLength(first + 1);
		});

		it('leaves no debounced re-bin pending once a zoom-out re-bins in the frame', () => {
			const { mark, view, frameAt } = harness();
			const a = mark(true, { rebinCovers: covers });
			view(500, 510);
			// A zoom-in: due, held by the debounce.
			frameAt(500, 501, [500, 501]);
			expect(vi.getTimerCount()).toBe(1);
			// Then out, before the timer ran: re-binned in the frame, the timer gone.
			const before = a.state.rebins.length;
			frameAt(0, 1000, [499, 502]);
			expect(a.state.rebins).toHaveLength(before + 1);
			expect(vi.getTimerCount()).toBe(0);
		});

		it('does not wait on a zoom-out: the wider window holds the drawn domain', () => {
			const { mark, view } = harness();
			const a = mark(true, { rebinCovers: covers });
			view(500, 510);
			const first = a.state.rebins.length;
			view(0, 1000, [495, 515]);
			expect(a.state.rebins).toHaveLength(first + 1);
		});

		it('passes the drawn domain beside the target to the window while no re-bin is due', () => {
			const { mark, view } = harness();
			const seen: number[][] = [];
			mark(true, {
				onViewport: (_axis, t, d) => seen.push([t[0], t[1], d[0], d[1]])
			});
			view(0, 1000);
			view(100, 1100, [40, 1040]);
			expect(seen.at(-1)).toEqual([100, 1100, 40, 1040]);
		});
	});
});
