import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SPREAD_SETTLE_MS, SpreadScales } from './SpreadScales';

function setup(slots = Infinity) {
	const free: number[] = [];
	const redrawn: string[] = [];
	let next = 0;
	const scales = new SpreadScales({
		registry: {
			get hasSizeSlot() {
				return next - free.length < slots;
			},
			allocateSizeSlot: () => next++,
			releaseSizeSlot: (slot: number) => void free.push(slot)
		},
		gpu: {
			addAnimatedSource() {},
			removeAnimatedSource() {},
			writeSizeConfig() {},
			invalidateChart: (id: string) => redrawn.push(id)
		} as never,
		chartIds: () => ['a', 'b']
	});
	/** A mark's place on a scale, where there is one for it. */
	const join = (markId: string, key: string | null) => scales.join(markId, key)!;
	return { scales, join, free, redrawn };
}
const width = (hold: { scale: { domain: { target: readonly number[] } } }) =>
	hold.scale.domain.target[1];

describe('the width scales of a chart’s violins', () => {
	beforeEach(() => void vi.useFakeTimers());
	afterEach(() => void vi.useRealTimers());

	it('one for the marks that name the same, one each for those that name none', () => {
		const { join } = setup();
		const curve = join('curve', 'density');
		const bars = join('bars', 'density');
		expect(bars.scale).toBe(curve.scale);
		expect(bars.slot).toBe(curve.slot);
		const slots = [curve, join('m', null), join('n', null)].map((h) => h.slot);
		expect(new Set(slots).size).toBe(3);
	});

	it('fits the widest of them all, whichever result comes last', () => {
		const { join, redrawn } = setup();
		const curve = join('curve', 'density');
		const bars = join('bars', 'density');
		curve.report(2, 'settle');
		// The first there is, at once, in every cell of the chart.
		expect(width(curve)).toBe(2);
		expect(redrawn).toEqual(['a', 'b']);
		// Room for one that joins now, not after a rest.
		bars.report(5, 'settle');
		expect(width(curve)).toBe(5);
		curve.report(3, 'settle');
		vi.advanceTimersByTime(SPREAD_SETTLE_MS);
		expect(width(curve)).toBe(5);
	});

	it('holds while results of any keep coming, and settles once they rest', () => {
		const { join } = setup();
		const curve = join('curve', 'density');
		const bars = join('bars', 'density');
		curve.report(4, 'settle');
		bars.report(4, 'settle');
		curve.report(1, 'settle');
		vi.advanceTimersByTime(SPREAD_SETTLE_MS - 50);
		bars.report(2, 'settle');
		vi.advanceTimersByTime(SPREAD_SETTLE_MS - 50);
		expect(width(curve)).toBe(4);
		vi.advanceTimersByTime(50);
		expect(width(curve)).toBe(2);
	});

	it('keeps the width over a result with nothing in it', () => {
		const { join } = setup();
		const hold = join('m', null);
		hold.report(4, 'settle');
		hold.report(0, 'settle');
		vi.advanceTimersByTime(SPREAD_SETTLE_MS);
		expect(width(hold)).toBe(4);
	});

	it('is fitted to the others once one of them is emptied, and to it again when it is not', () => {
		const { join } = setup();
		const curve = join('curve', 'density');
		const bars = join('bars', 'density');
		curve.report(2, 'settle');
		bars.report(5, 'settle');
		bars.report(0, 'settle');
		expect(width(curve)).toBe(5);
		vi.advanceTimersByTime(SPREAD_SETTLE_MS);
		expect(width(curve)).toBe(2);
		// Both empty: as it was.
		curve.report(0, 'settle');
		vi.advanceTimersByTime(SPREAD_SETTLE_MS);
		expect(width(curve)).toBe(2);
		// It has joined already: held as any result is, not made room for at once.
		bars.report(4, 'settle');
		expect(width(curve)).toBe(2);
		vi.advanceTimersByTime(SPREAD_SETTLE_MS);
		expect(width(curve)).toBe(4);
	});

	it('has no place for a mark past the last size slot, but on a scale that has one', () => {
		const { join } = setup(1);
		const curve = join('curve', 'density');
		expect(join('m', null)).toBeNull();
		expect(join('bars', 'density').slot).toBe(curve.slot);
		curve.leave();
		expect(join('m', null)).toBeNull();
	});

	it('is fitted to the rest when the widest leaves, and gives its slot back with the last', () => {
		const { scales, join, free } = setup();
		const curve = join('curve', 'density');
		const bars = join('bars', 'density');
		curve.report(2, 'settle');
		bars.report(5, 'settle');
		bars.leave();
		expect(width(curve)).toBe(2);
		expect(free).toEqual([]);
		bars.report(9, 'once');
		expect(width(curve)).toBe(2);
		curve.leave();
		curve.leave();
		expect(free).toEqual([curve.slot]);
	});

	it('goes with its chart, and nothing settles after', () => {
		const { scales, join, free } = setup();
		const hold = join('m', null);
		hold.report(4, 'settle');
		hold.report(2, 'settle');
		scales.destroy();
		expect(vi.getTimerCount()).toBe(0);
		hold.leave();
		expect(free).toEqual([hold.slot]);
	});
});
