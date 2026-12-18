import { describe, it, expect, vi } from 'vitest';
import type { AnimatedSource } from '$lib/gpu/GPUCoordinator.svelte';
import type { DensityContext, DensityHost } from './DensityHost.svelte';
import { DotsRung } from './DotsRung.svelte';

function setup(initial?: Partial<DensityContext>, threshold = 18, baseR = 3) {
	const ctx: DensityContext = {
		measured: false,
		visibleCount: 0,
		pixelWidth: 0,
		density: 0,
		avgSpacing: NaN,
		...initial
	};
	const host = { ctx } as unknown as DensityHost;
	const active = new Set<AnimatedSource>();
	const coordinator = {
		addAnimatedSource: vi.fn((s: AnimatedSource) => active.add(s)),
		removeAnimatedSource: vi.fn((s: AnimatedSource) => active.delete(s)),
		addPhysicsCallback: vi.fn(),
		addFrameCallback: vi.fn()
	};
	const written: number[] = [];
	const invalidate = vi.fn();
	const rung = new DotsRung(
		host,
		coordinator as never,
		() => threshold,
		() => baseR
	);
	rung.setRenderTarget((r) => written.push(r), invalidate);

	/** Run the coordinator's physics + render + rest-removal cycle until rest. */
	const runToRest = (maxFrames = 600) => {
		let frames = 0;
		while (active.has(rung) && frames < maxFrames) {
			for (let s = 0; s < 6; s++) rung.step();
			rung.updateRenderState(0);
			if (rung.isAtRest()) {
				active.delete(rung);
				rung._markAtRest();
			}
			frames++;
		}
		return frames;
	};

	return { ctx, rung, coordinator, active, written, invalidate, runToRest };
}

describe('DotsRung', () => {
	it('stays off and idle before density has been measured (never flashes dots on dense lines)', () => {
		const { rung, coordinator, written } = setup();
		rung.sync();
		expect(rung.active).toBe(false);
		expect(rung.targetRadius).toBe(0);
		expect(rung.dotRadius).toBe(0);
		expect(coordinator.addAnimatedSource).not.toHaveBeenCalled();
		expect(coordinator.addPhysicsCallback).not.toHaveBeenCalled();
		expect(coordinator.addFrameCallback).not.toHaveBeenCalled();
		expect(written).toEqual([]);
	});

	it('joins the coordinator as an AnimatedSource on sparse density and snaps to exact baseR at rest', () => {
		const { ctx, rung, coordinator, active, written, invalidate, runToRest } = setup();
		ctx.measured = true;
		ctx.avgSpacing = 30;
		rung.sync();

		expect(rung.active).toBe(true);
		expect(rung.targetRadius).toBe(3);
		expect(coordinator.addAnimatedSource).toHaveBeenCalledWith(rung);
		expect(active.has(rung)).toBe(true);

		const frames = runToRest();
		expect(frames).toBeGreaterThan(0);
		expect(active.has(rung)).toBe(false);
		expect(rung.dotRadius).toBe(3);
		expect(written.at(-1)).toBe(3);
		expect(invalidate).toHaveBeenCalled();
	});

	it('snaps to exact 0 when density returns to dense (never leaves 1e-6 collapsing line joins)', () => {
		const { ctx, rung, active, written, runToRest } = setup();
		ctx.measured = true;
		ctx.avgSpacing = 30;
		rung.sync();
		runToRest();
		expect(rung.dotRadius).toBe(3);

		ctx.avgSpacing = 2;
		rung.sync();
		expect(rung.active).toBe(false);
		expect(rung.targetRadius).toBe(0);
		expect(active.has(rung)).toBe(true);
		runToRest();

		expect(active.has(rung)).toBe(false);
		expect(rung.dotRadius).toBe(0);
		expect(written.at(-1)).toBe(0);
	});

	it('removes itself from the coordinator on destroy and exposes no Shift+scroll handler', () => {
		const { ctx, rung, coordinator, active } = setup();
		ctx.measured = true;
		ctx.avgSpacing = 30;
		rung.sync();
		expect(active.has(rung)).toBe(true);

		rung.destroy();
		expect(rung.destroyed).toBe(true);
		expect(coordinator.removeAnimatedSource).toHaveBeenCalledWith(rung);
		expect(active.has(rung)).toBe(false);
		expect('adjustResolution' in rung).toBe(false);
		expect('readout' in rung).toBe(false);
	});
});

describe('a threshold at the ramp start', () => {
	it('gives a finite radius, not 0/0', () => {
		const { rung } = setup({ measured: true, avgSpacing: 8 }, 8, 3);
		expect(rung.targetRadius).toBe(3);
	});

	it('gives none below it', () => {
		const { rung } = setup({ measured: true, avgSpacing: 7 }, 8, 3);
		expect(rung.targetRadius).toBe(0);
	});
});
