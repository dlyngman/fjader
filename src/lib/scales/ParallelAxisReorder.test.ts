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
	return {
		r,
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
