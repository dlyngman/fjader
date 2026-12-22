import { describe, it, expect } from 'vitest';
import { ParallelAxisReorder } from './ParallelAxisReorder.svelte';

/** A reorder driven as the coordinator drives it: physics steps and frames. */
function reorder(axes: number) {
	let physics = () => {};
	let frame = () => {};
	let order = Array.from({ length: axes }, (_, i) => i);
	const r = new ParallelAxisReorder({
		chartId: 'c',
		gpuCoordinator: {
			addPhysicsCallback: (f: () => void) => (physics = f),
			addFrameCallback: (f: () => void) => (frame = f),
			invalidateChart: () => {}
		},
		getAxisOrder: () => order,
		setAxisOrder: (o: number[]) => (order = o)
	} as never);
	/** Six physics steps a frame, as at 60 fps. */
	const run = (frames: number) => {
		for (let f = 0; f < frames; f++) {
			for (let i = 0; i < 6; i++) physics();
			frame();
		}
	};
	/** The chart's columns replaced by `n` others, as ChartScales does it. */
	const replaceColumns = (n: number) => {
		order = Array.from({ length: n }, (_, i) => i);
		r.resetSprings();
	};
	return {
		r,
		replaceColumns,
		orderNow: () => order,
		run,
		at: (axis: number, width: number) => r.animatedAxisXPositions[order.indexOf(axis)] * width
	};
}

describe('an axis held mid-reorder', () => {
	it('stays under the pointer once the others settle', () => {
		const W = 300; // four axes, 100 px apart
		const { r, run, at } = reorder(4);
		r.startReorder(0, W);
		r.updateReorder(160, W); // past axis 1: its slot is now 200 px
		run(1);
		expect(at(0, W)).toBeCloseTo(160, 6);
		run(300); // held still for five seconds: the others come to rest
		expect(at(0, W)).toBeCloseTo(160, 6);
		r.endReorder();
	});
});

describe('columns replaced', () => {
	const W = 300;

	for (const n of [3, 4, 5]) {
		it(`while a released axis settles: nothing animates on (4 to ${n})`, () => {
			const { r, run, replaceColumns } = reorder(4);
			r.startReorder(0, W);
			r.updateReorder(160, W);
			r.endReorder();
			run(1);
			replaceColumns(n);
			expect(() => run(5)).not.toThrow();
			// None: every reader spaces the axes evenly, not where the old ones were.
			expect(r.animatedAxisXPositions).toEqual([]);
		});

		it(`while an axis is dragged: the drag is over (4 to ${n})`, () => {
			const { r, run, replaceColumns, orderNow } = reorder(4);
			r.startReorder(0, W);
			r.updateReorder(160, W);
			run(1);
			replaceColumns(n);
			expect(() => run(5)).not.toThrow();
			// The pointer is still down, and is then released.
			expect(() => {
				r.updateReorder(200, W);
				run(1);
				r.endReorder();
				run(1);
			}).not.toThrow();
			expect(r.reorderDataIdx).toBe(null);
			expect(r.reorderCurrentX).toBe(null);
			expect(orderNow()).toEqual(Array.from({ length: n }, (_, i) => i));
			// And the next drag is one like any other.
			expect(r.startReorder(0, W)).toBe(true);
			r.updateReorder(W, W);
			r.endReorder();
			run(300);
			expect(orderNow()[n - 1]).toBe(0);
			expect(r.animatedAxisXPositions).toHaveLength(n);
		});
	}
});
