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
