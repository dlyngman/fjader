import { describe, it, expect } from 'vitest';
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
		expect(rung.readout()).toBe('smooth 12');
		window = 0;
		expect(rung.readout()).toBe('smooth off');
	});
});

describe('the overlay between off and on', () => {
	// A window of 0 lies on the line: the overlay is mounted there before it
	// moves out to the window asked for, and moves back there before it is
	// taken down. `sync` is what the rung's effect runs when the window changes.
	function rung(morphs = true, start: number | null = 0) {
		const state = { window: 0 };
		const fields = { y: () => 'low', x: () => 'date', partition: () => null };
		const r = new SmoothRung(
			() => state.window,
			() => 'centered',
			fields,
			() => {},
			() => morphs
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
		const { r } = rung(true, 7);
		expect([r.mounted, r.shown, r.dimsLine]).toEqual([true, 7, true]);
		expect(r.node?.windowSize).toBe(7);
	});

	it('with an overlay that cannot report its rest, is mounted while asked for and gone at once', () => {
		const { r, ask } = rung(false);
		ask(3);
		expect([r.mounted, r.shown, r.dimsLine]).toEqual([true, 3, true]);
		ask(0);
		expect([r.mounted, r.node]).toEqual([false, null]);
	});
});
