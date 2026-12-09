import { describe, it, expect } from 'vitest';
import { GuideHandoff } from './guide-handoff.svelte';

/** A guide's layers through hand-offs: ids, order, and what is given back. */

function setup() {
	const released: string[] = [];
	const h = new GuideHandoff<string>((f) => released.push(f));
	return { h, released };
}

describe('a guide hand-off', () => {
	it('starts with one live layer, drawn at once (not incoming)', () => {
		const { h } = setup();
		expect(h.layers).toEqual([{ id: 0, frozen: null, incoming: false }]);
	});

	it('freezes the live layer under its own id, and adds an incoming one', () => {
		const { h } = setup();
		const before = h.layers;
		h.handOff('A');
		// The same id: its component and renderer stay, drawing the frozen data.
		expect(h.layers).toEqual([
			{ id: 0, frozen: 'A', incoming: false },
			{ id: 1, frozen: null, incoming: true }
		]);
		expect(h.layers).not.toBe(before);
		expect(h.live.id).toBe(1);
	});

	it('an outgoing layer that has faded goes, and gives back what it held', () => {
		const { h, released } = setup();
		h.handOff('A');
		h.faded(0);
		expect(h.layers).toEqual([{ id: 1, frozen: null, incoming: true }]);
		expect(released).toEqual(['A']);
		// Twice, or the live layer: nothing.
		h.faded(0);
		h.faded(1);
		expect(released).toEqual(['A']);
		expect(h.layers).toHaveLength(1);
	});

	it('hands off again mid-fade: each outgoing layer fades on its own', () => {
		const { h, released } = setup();
		h.handOff('A');
		h.handOff('B');
		expect(h.layers.map((l) => [l.id, l.frozen])).toEqual([
			[0, 'A'],
			[1, 'B'],
			[2, null]
		]);
		h.faded(1);
		h.faded(0);
		expect(released).toEqual(['B', 'A']);
		expect(h.layers.map((l) => l.id)).toEqual([2]);
	});

	it('gives back everything outgoing layers held when the guide goes', () => {
		const { h, released } = setup();
		h.handOff('A');
		h.handOff('B');
		h.destroy();
		expect(released).toEqual(['A', 'B']);
		expect(h.layers.map((l) => l.id)).toEqual([2]);
	});
});
