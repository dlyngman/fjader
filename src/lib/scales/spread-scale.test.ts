import { describe, expect, it } from 'vitest';
import { SpreadScaleState } from './SpreadScaleState.svelte';

function setup() {
	const writes: number[][] = [];
	const sources = new Set<unknown>();
	const charts = ['a'];
	const scale = new SpreadScaleState({
		gpu: {
			addAnimatedSource: (s: unknown) => void sources.add(s),
			removeAnimatedSource: (s: unknown) => void sources.delete(s),
			writeSizeConfig: (slot: number, data: ArrayBufferLike) =>
				writes.push([slot, ...new Float32Array(data as ArrayBuffer)])
		} as never,
		slot: 5,
		charts: () => charts
	});
	const frame = (steps = 6) => {
		for (let i = 0; i < steps; i++) scale.step();
		scale.updateRenderState(0);
	};
	return { scale, writes, sources, frame, charts };
}

describe('a violin’s spread scale', () => {
	it('draws no width until a widest value is known, then that one at once', () => {
		const { scale, writes, sources } = setup();
		scale.setSides(-1, 1);
		expect(writes).toEqual([[5, 0, 0, -1, 1]]);
		scale.show(0.25);
		expect(writes.at(-1)).toEqual([5, 0, 0.25, -1, 1]);
		expect(sources.size).toBe(0);
	});

	it('eases to another on the coordinator’s loop, writing its slot each frame it moves', () => {
		const { scale, writes, sources, frame, charts } = setup();
		scale.setSides(0, 1);
		scale.show(1);
		writes.length = 0;
		scale.show(2);
		expect(writes).toEqual([]);
		expect([...sources]).toEqual([scale]);
		expect(scale._affectedChartsArray).toBe(charts);
		frame();
		expect(writes).toHaveLength(1);
		expect(writes[0][2]).toBeGreaterThan(1);
		expect(writes[0][2]).toBeLessThan(2);
		for (let i = 0; i < 400; i++) frame();
		expect(writes.at(-1)![2]).toBeCloseTo(2, 4);
		expect(scale.isAtRest()).toBe(true);
		// Still: nothing more is written.
		const after = writes.length;
		frame();
		frame();
		expect(writes.length - after).toBeLessThanOrEqual(1);
	});

	it('keeps its width over a result with nothing in it, and lands at once when told', () => {
		const { scale, writes } = setup();
		scale.show(3);
		scale.show(0);
		scale.show(NaN);
		expect(writes.at(-1)![2]).toBe(3);
		scale.show(4, 'once');
		expect(writes.at(-1)![2]).toBe(4);
	});

	it('tweens a change of unit from where it is drawn, for the values to keep their place', () => {
		const { scale, sources, frame, writes } = setup();
		scale.show(8);
		scale.show(4, 'unit');
		// Marks follow it as they do an axis's (ChannelScale.tween).
		expect(scale.tween).not.toBeNull();
		expect(scale.tween!.targetParams.domainMax).toBe(4);
		expect(sources.size).toBe(1);
		expect(scale.gpuState.domainMax).toBe(8);
		for (let i = 0; i < 400; i++) frame();
		expect(scale.tween).toBeNull();
		expect(writes.at(-1)![2]).toBeCloseTo(4, 6);
	});

	it('leaves the loop when its mark goes', () => {
		const { scale, sources } = setup();
		scale.show(1);
		scale.show(2);
		scale.destroy();
		expect(sources.size).toBe(0);
	});
});
