import { describe, it, expect, vi } from 'vitest';
import { EasedValue } from './EasedValue';
import type { ClockLoop, TransitionClock } from './TransitionClock';

/**
 * A loop that drives its clocks by hand as GPUCoordinator's frames do: step,
 * take the frame's state (which calls the owner's onFrame), and settle a
 * clock at rest by removing it before telling it.
 */
function loop() {
	const clocks = new Set<TransitionClock>();
	const l: ClockLoop & { frame(): void } = {
		addAnimatedSource: (c) => void clocks.add(c),
		removeAnimatedSource: (c) => void clocks.delete(c),
		frame() {
			for (const c of [...clocks]) {
				c.step();
				c.updateRenderState(0);
			}
			for (const c of [...clocks]) {
				if (!c.isAtRest()) continue;
				clocks.delete(c);
				c._markAtRest();
			}
		}
	};
	return l;
}

function eased(initial: number, l = loop()) {
	const writes: [number, boolean][] = [];
	const value = new EasedValue(initial, {
		loop: l,
		stiffness: 360,
		precision: 0.008,
		snap: 0,
		charts: () => [],
		write: (v, settled) => writes.push([v, settled])
	});
	return { value, writes, l };
}

describe('EasedValue', () => {
	it('eases from the value drawn to the target, and settles there', () => {
		const { value, writes, l } = eased(0.2);
		const onRest = vi.fn();
		value.easeTo(0.25, onRest);
		for (let i = 0; i < 200 && !onRest.mock.calls.length; i++) l.frame();
		expect(onRest).toHaveBeenCalledTimes(1);
		expect(value.now).toBe(0.25);
		const between = writes.filter(([v, settled]) => !settled && v > 0.2 && v < 0.25);
		expect(between.length).toBeGreaterThan(0);
		expect(writes.at(-1)).toEqual([0.25, true]);
	});

	it('retargeted mid-ease, goes on from where it is', () => {
		const { value, l } = eased(0);
		value.easeTo(1);
		for (let i = 0; i < 5; i++) l.frame();
		const mid = value.now;
		expect(mid).toBeGreaterThan(0);
		expect(mid).toBeLessThan(1);
		value.easeTo(0);
		l.frame();
		expect(value.now).toBeLessThanOrEqual(mid);
		expect(value.now).toBeGreaterThan(0);
	});

	it('set lands at once without the pending onRest; stop ends it for good', () => {
		const { value, writes, l } = eased(0);
		const onRest = vi.fn();
		value.easeTo(1, onRest);
		value.set(0.5);
		expect(value.now).toBe(0.5);
		expect(writes.at(-1)).toEqual([0.5, true]);
		value.easeTo(1, onRest);
		value.stop();
		const n = writes.length;
		for (let i = 0; i < 50; i++) l.frame();
		expect(writes.length).toBe(n);
		expect(onRest).not.toHaveBeenCalled();
	});
});
