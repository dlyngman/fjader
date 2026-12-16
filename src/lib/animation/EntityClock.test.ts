import { describe, expect, it } from 'vitest';
import { EntityClocks, entityClockKey } from './EntityClock';
import type { ClockLoop, TransitionClock } from './TransitionClock';

/** The coordinator's loop as a clock sees it: which clocks it drives. */
function loop() {
	const driven = new Set<TransitionClock>();
	const l: ClockLoop = {
		addAnimatedSource: (c) => void driven.add(c),
		removeAnimatedSource: (c) => void driven.delete(c)
	};
	return { l, driven };
}

const KEY = entityClockKey({ table: 't', tableVersion: 1, order: 'by:country' });

describe('EntityClocks', () => {
	it('gives the marks that hold one key one clock, stopped when the last lets go', () => {
		const { l, driven } = loop();
		const clocks = new EntityClocks();
		const a = clocks.hold(KEY, l, () => []);
		const b = clocks.hold(KEY, l, () => []);
		expect(b.clock).toBe(a.clock);
		a.clock.startTransition();
		expect(driven.has(a.clock.clock)).toBe(true);
		a.release();
		a.release();
		expect(clocks.size).toBe(1);
		b.release();
		expect(clocks.size).toBe(0);
		expect(driven.size).toBe(0);
	});

	it('another table version or by is another clock', () => {
		const { l } = loop();
		const clocks = new EntityClocks();
		const a = clocks.hold(KEY, l, () => []);
		const b = clocks.hold(
			entityClockKey({ table: 't', tableVersion: 2, order: 'by:country' }),
			l,
			() => []
		);
		const c = clocks.hold(
			entityClockKey({ table: 't', tableVersion: 1, order: 'by:region' }),
			l,
			() => []
		);
		expect(new Set([a.clock, b.clock, c.clock]).size).toBe(3);
	});
});

describe('EntityClock.startTransition', () => {
	it('starts once for marks releasing before it steps, and again after', () => {
		const { l } = loop();
		const { clock } = new EntityClocks().hold(KEY, l, () => []);
		clock.startTransition();
		const first = clock.clock.version;
		// A second mark, released after the same gathering frame.
		clock.startTransition();
		expect(clock.clock.version).toBe(first);
		expect(clock.clock.t).toBe(0);
		clock.clock.step();
		// A change on a later frame starts it again.
		clock.startTransition();
		expect(clock.clock.version).toBe(first + 1);
	});

	it('with no loop, each start lands at once', () => {
		const { clock } = new EntityClocks().hold(KEY, null, () => []);
		clock.startTransition();
		clock.startTransition();
		expect(clock.clock.version).toBe(2);
		expect(clock.clock.t).toBe(1);
	});
});
