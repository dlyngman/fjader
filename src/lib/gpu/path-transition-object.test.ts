import { describe, it, expect, beforeAll } from 'vitest';
import { PathTransition, planStride, type PathSide, type TransitionPlan } from './PathTransition';
import type { MorphHost, MorphWork } from './MorphedChannels';
import { TransitionClock } from '$lib/animation/TransitionClock';
import {
	NO_SLOT,
	TRANSITION_REFINE_MAX,
	TRANSITION_SLOT_MAX,
	transitionBudget,
	type PathScale
} from './PathTransitionShader';

/**
 * A path's transition, as commands issued: which kernels a frame dispatches,
 * in what order, and what is retired when. What the kernels compute is the
 * references' business (path-transition.test.ts) and a device's
 * (/test/path-transition).
 */

beforeAll(() => {
	(globalThis as Record<string, unknown>).GPUBufferUsage ??= {
		COPY_SRC: 4,
		COPY_DST: 8,
		UNIFORM: 64,
		STORAGE: 128
	};
	(globalThis as Record<string, unknown>).GPUShaderStage ??= { COMPUTE: 4 };
});

interface FakeBuffer {
	label: string;
	size: number;
	destroyed: boolean;
	destroy(): void;
}

function fakes() {
	/** A frame's commands: `kernel:<name>` for a dispatch, by its pipeline. */
	const log: string[] = [];
	let current = '';
	const buffer = (label: string, size: number): FakeBuffer => ({
		label,
		size,
		destroyed: false,
		destroy() {
			this.destroyed = true;
		}
	});
	/** What was last written to each buffer, by its label. */
	const written = new Map<string, number[]>();
	const device = {
		createBuffer: ({ label, size }: { label: string; size: number }) => buffer(label, size),
		createShaderModule: () => ({}),
		createBindGroupLayout: () => ({}),
		createPipelineLayout: () => ({}),
		createComputePipeline: ({ label }: { label: string }) => ({ label }),
		createBindGroup: ({ entries }: { entries: { resource: { buffer: FakeBuffer } }[] }) => ({
			buffers: entries.map((e) => e.resource.buffer)
		}),
		queue: {
			writeBuffer(b: FakeBuffer, _at: number, data: ArrayLike<number>, from = 0, n?: number) {
				if (data instanceof Float32Array)
					written.set(b.label, [...data.subarray(from, from + (n ?? data.length))]);
			}
		}
	} as unknown as GPUDevice;
	/** The buffers each dispatch was bound to. */
	const bound: { kernel: string; buffers: FakeBuffer[] }[] = [];
	let group: { buffers?: FakeBuffer[] } = {};
	const encoder = {
		copyBufferToBuffer(src: FakeBuffer, _a: number, dst: FakeBuffer) {
			log.push(`copy ${src.label} -> ${dst.label}`);
		},
		beginComputePass: () => ({
			setPipeline(pipeline: { label?: string }) {
				const label = pipeline.label ?? '';
				current = label.startsWith('path-')
					? label.split('-')[1]
					: label.startsWith('resolve')
						? 'resolve'
						: label;
			},
			setBindGroup(_index: number, g: { buffers?: FakeBuffer[] }) {
				group = g;
			},
			setImmediates() {},
			dispatchWorkgroups(n: number) {
				log.push(`${current}:${n}`);
				bound.push({ kernel: current, buffers: group.buffers ?? [] });
			},
			end() {}
		})
	} as unknown as GPUCommandEncoder;

	const retired: FakeBuffer[] = [];
	const works = new Map<string, MorphWork>();
	const asked: string[] = [];
	const host: MorphHost = {
		registerMorphWork: (key, work) => {
			works.set(key, work);
			asked.push(`register ${key}`);
		},
		removeMorphWork: (key) => {
			works.delete(key);
			asked.push(`unregister ${key}`);
		},
		retire: (b) => retired.push(b as unknown as FakeBuffer),
		addAnimatedSource: () => {},
		removeAnimatedSource: () => {}
	};
	const slots = {
		clock: new TransitionClock({ loop: host }),
		startTransition() {
			this.clock.restart();
		}
	};
	const frame = () => {
		log.length = 0;
		bound.length = 0;
		const staged = [...works.values()].filter((w) => w.prepare(encoder));
		if (staged.length > 0) {
			const pass = encoder.beginComputePass();
			for (const w of staged) w.dispatch(pass);
		}
		// As the coordinator: retired buffers go once the frame is submitted.
		const gone = retired.splice(0);
		for (const b of gone) b.destroy();
		return [...log];
	};
	return { device, host, slots, asked, bound, frame, buffer, written };
}

const linear = (min: number, max: number): PathScale => ({
	kind: 'linear',
	p: [min, max, 1 / (max - min), 0],
	px0: 0,
	pxLen: 100
});

function setup(over: { area?: boolean; onLand?: () => void } = {}) {
	const f = fakes();
	const transition = new PathTransition({
		device: f.device,
		host: f.host,
		label: 'line',
		curve: 'linear',
		swap: false,
		area: over.area ?? false,
		colour: false,
		faceted: false,
		clockHost: () => f.slots,
		affectedCharts: () => ['chart-1'],
		valueScale: () => null,
		onLand: over.onLand
	});
	const side = (count: number, name: string): PathSide => ({
		count,
		layout: { kind: 'grid', bins: count, series: 1 },
		dim: f.buffer(`${name}-dim`, count * 4) as unknown as GPUBuffer,
		a: f.buffer(`${name}-a`, count * 4) as unknown as GPUBuffer,
		b: f.buffer(`${name}-b`, count * 4) as unknown as GPUBuffer,
		series: f.buffer(`${name}-series`, count * 4) as unknown as GPUBuffer,
		dimScale: linear(0, 100),
		valueScale: linear(0, 100)
	});
	const plan = (points: number): TransitionPlan => ({
		slotSeries: [0],
		facets: 1,
		...transitionBudget(points, 1, 'linear')!
	});
	return { ...f, transition, side, plan };
}

describe('the stride of a transition', () => {
	it('from rest is the budget of the busier side', () => {
		expect(planStride('linear', 1, 20, { points: 50 })).toEqual(transitionBudget(50, 1, 'linear'));
	});

	it('while one runs is at least the samples on screen: a short gesture loses nothing', () => {
		// 51 a slot drawn as up to 102 samples; the new side alone would take 21.
		expect(planStride('linear', 1, 20, { running: { stride: 51 } })).toEqual({
			stride: 102,
			segCap: 1
		});
	});

	it('stops at the limit, where pack decimates: restarts do not double it until it snaps', () => {
		const plan = planStride('linear', 1, 20, { running: { stride: 3000 } })!;
		expect(plan.stride).toBe(TRANSITION_REFINE_MAX);
		// A new side that needs more than that is the stride: never less than its own.
		expect(planStride('linear', 1, 12_000, { running: { stride: 3000 } })!.stride).toBe(12_001);
		// And with many slots the limit is the total's share.
		expect(planStride('linear', 300, 20, { running: { stride: 800 } })!.stride).toBe(
			Math.floor(262_144 / 300)
		);
	});

	it('is null when the new side alone does not fit', () => {
		expect(planStride('linear', 1, TRANSITION_SLOT_MAX, { running: { stride: 10 } })).toBeNull();
	});
});

describe('a path’s transition', () => {
	it('arms with the old side’s extract alone: no merge, no resolve, nothing drawn from samples', () => {
		const t = setup();
		t.transition.arm(t.side(8, 'old'), t.plan(16));
		expect(t.asked).toEqual(['register line']);
		expect(t.frame()).toEqual(['extract:1']);
		expect(t.transition.armed).toBe(true);
		expect(t.transition.running).toBe(false);
		// And nothing more until its new side comes.
		expect(t.frame()).toEqual([]);
	});

	it('starts with the new side’s extract, the merge, then the resolve, in one pass', () => {
		const t = setup();
		t.transition.arm(t.side(8, 'old'), t.plan(16));
		t.frame();
		t.transition.start(t.side(16, 'new'));
		// Merge in its two dispatches, then a resolve for the value and one for the dim.
		expect(t.frame()).toEqual(['extract:1', 'merge:1', 'merge:1', 'resolve:1', 'resolve:1']);
		expect(t.transition.running).toBe(true);
		// 17 a slot, two sides' worth of samples.
		expect(t.transition.sampleCount).toBe(34);
		// The merge wrote where the resolve reads.
		const merges = t.bound.filter((b) => b.kernel === 'merge');
		const resolve = t.bound.find((b) => b.kernel === 'resolve')!;
		const labels = (b: { buffers: FakeBuffer[] }) => b.buffers.map((x) => x.label);
		// The dims' dispatch, then the values'.
		expect(labels(merges[0])).toContain('line-samples-2-from');
		expect(labels(merges[0])).toContain('line-samples-2-to');
		expect(labels(merges[1])).toContain('line-samples-0-from');
		expect(labels(merges[1])).toContain('line-samples-0-to');
		expect(labels(resolve)).toEqual([
			'line-samples-0-from',
			'line-samples-0-to',
			'line-samples-0-resolved'
		]);
	});

	it('names each sample’s facet by its id, not by its place among the rows', () => {
		const t = setup();
		// As a padded result has them: a value its dim does not hold comes first.
		const plan = { ...t.plan(1), facets: 3, facetIds: [-1, 0, 4], stride: 2, segCap: 1 };
		t.transition.arm(t.side(8, 'old'), plan);
		t.frame();
		t.transition.start(t.side(8, 'new'));
		expect(t.written.get('line-facet')).toEqual([-1, -1, -1, -1, 0, 0, 0, 0, 4, 4, 4, 4]);
	});

	it('extracts the old side from the rows it was armed with, and the new from the new', () => {
		const t = setup();
		t.transition.arm(t.side(8, 'old'), t.plan(16));
		t.frame();
		expect(t.bound[0].buffers.map((b) => b.label)).toContain('old-a');
		t.transition.start(t.side(16, 'new'));
		t.frame();
		expect(t.bound[0].buffers.map((b) => b.label)).toContain('new-a');
	});

	it('writes both edges of an area: two channels, one merge', () => {
		const t = setup({ area: true });
		t.transition.arm(t.side(8, 'old'), t.plan(16));
		t.frame();
		t.transition.start(t.side(16, 'new'));
		expect(t.frame()).toEqual([
			'extract:1',
			'merge:1',
			'merge:1',
			'resolve:1',
			'resolve:1',
			'resolve:1'
		]);
		expect(t.transition.resolvedB).not.toBeNull();
	});

	it('does nothing when started with nothing to travel from', () => {
		const t = setup();
		t.transition.start(t.side(16, 'new'));
		expect(t.frame()).toEqual([]);
		expect(t.transition.running).toBe(false);
	});

	it('restarts from the samples on screen: pack, then the new side, then the merge', () => {
		const t = setup();
		t.transition.arm(t.side(8, 'old'), t.plan(16));
		t.frame();
		t.transition.start(t.side(16, 'new'));
		t.frame();
		const drawn = t.transition.drawnPlan!;
		const next = planStride('linear', 1, 12, { running: { stride: drawn.stride } })!;
		t.transition.start(t.side(12, 'third'), {
			plan: { slotSeries: [0], facets: 1, ...next },
			drawn: { valueScale: linear(0, 100) },
			slotMap: [0]
		});
		const issued = t.frame();
		// A workgroup a slot for the kernels; the resolve's by its sample count.
		expect(issued.map((c) => c.split(':')[0])).toEqual([
			'pack',
			'extract',
			'merge',
			'merge',
			'resolve',
			'resolve'
		]);
		expect(issued.slice(0, 4)).toEqual(['pack:1', 'extract:1', 'merge:1', 'merge:1']);
		// Pack read the samples that were on screen: the resolved edge.
		const pack = t.bound.find((b) => b.kernel === 'pack')!;
		expect(pack.buffers.map((b) => b.label)).toContain('line-samples-0-resolved');
		expect(t.transition.sampleCount).toBe(next.stride * 2);
	});

	it('keeps what pack reads alive through a restart that outgrows its buffers', () => {
		const t = setup();
		t.transition.arm(t.side(8, 'old'), t.plan(16));
		t.frame();
		t.transition.start(t.side(16, 'new'));
		t.frame();
		const before = t.transition.dim as unknown as FakeBuffer;
		const resolved = t.transition.resolvedA as unknown as FakeBuffer;
		// A far busier new side: every buffer is replaced.
		const big = planStride('linear', 1, 2000, { running: { stride: 17 } })!;
		t.transition.start(t.side(2000, 'big'), {
			plan: { slotSeries: [0], facets: 1, ...big },
			drawn: { valueScale: linear(0, 100) },
			slotMap: [0]
		});
		expect(before.destroyed).toBe(false);
		expect(resolved.destroyed).toBe(false);
		t.frame();
		// Pack was bound to the old ones, and they went once the frame was done.
		const pack = t.bound.find((b) => b.kernel === 'pack')!;
		expect(pack.buffers).toContain(before);
		expect(pack.buffers).toContain(resolved);
		expect(before.destroyed).toBe(true);
		expect(resolved.destroyed).toBe(true);
		expect(t.transition.dim).not.toBe(before);
	});

	it('routes a restart’s slots through the map it is given', () => {
		const t = setup();
		t.transition.arm(t.side(8, 'old'), t.plan(16));
		t.frame();
		t.transition.start(t.side(16, 'new'));
		t.frame();
		// A series came: two slots now, the second new to this side.
		const next = planStride('linear', 2, 16, { running: { stride: 17 } })!;
		t.transition.start(t.side(16, 'two'), {
			plan: { slotSeries: [0, 5], facets: 1, ...next },
			drawn: { valueScale: linear(0, 100) },
			slotMap: [0, NO_SLOT]
		});
		expect(t.frame().slice(0, 4)).toEqual(['pack:2', 'extract:2', 'merge:2', 'merge:2']);
	});

	it('says when the old side has been extracted: only then may its rows be written over', () => {
		const t = setup();
		t.transition.arm(t.side(8, 'old'), t.plan(16));
		// Armed, but the frame that dispatches the extract has not run (one
		// skipped for back-pressure comes in between).
		expect(t.transition.armed).toBe(true);
		expect(t.transition.armedAndExtracted).toBe(false);
		t.frame();
		expect(t.transition.armedAndExtracted).toBe(true);
	});

	it('has no samples on screen until a start’s kernels have run', () => {
		const t = setup();
		t.transition.arm(t.side(8, 'old'), t.plan(16));
		t.frame();
		t.transition.start(t.side(16, 'new'));
		expect(t.transition.drawnPlan).toBeNull();
		expect(t.transition.sampleCount).toBe(0);
		t.frame();
		expect(t.transition.sampleCount).toBe(34);
	});

	it('snaps a start that comes before the last one ran: its samples were never written', () => {
		let landed = 0;
		const t = setup({ onLand: () => landed++ });
		t.transition.arm(t.side(8, 'old'), t.plan(16));
		t.frame();
		t.transition.start(t.side(16, 'new'));
		// No frame in between: two commits before a render.
		const next = planStride('linear', 1, 12, { running: { stride: 17 } })!;
		t.transition.start(t.side(12, 'third'), {
			plan: { slotSeries: [0], facets: 1, ...next },
			drawn: { valueScale: linear(0, 100) },
			slotMap: [0]
		});
		// Nothing packed from buffers no kernel wrote; the rows are drawn.
		expect(t.frame()).toEqual([]);
		expect(t.transition.running).toBe(false);
		expect(landed).toBe(1);
	});

	it('lands when its samples arrive, and tells its owner once', () => {
		let landed = 0;
		const t = setup({ onLand: () => landed++ });
		t.transition.arm(t.side(8, 'old'), t.plan(16));
		t.frame();
		t.transition.start(t.side(16, 'new'));
		t.frame();
		expect(landed).toBe(0);
		t.slots.clock.settle();
		t.frame();
		expect(landed).toBe(1);
		expect(t.transition.running).toBe(false);
		expect(t.transition.sampleCount).toBe(0);
		expect(t.frame()).toEqual([]);
		expect(landed).toBe(1);
	});

	it('can be landed at once, and disarmed', () => {
		let landed = 0;
		const t = setup({ onLand: () => landed++ });
		t.transition.arm(t.side(8, 'old'), t.plan(16));
		t.transition.disarm();
		expect(t.transition.armed).toBe(false);
		expect(t.frame()).toEqual([]);
		// Disarming draws nothing differently: no landing to tell of.
		expect(landed).toBe(0);

		t.transition.arm(t.side(8, 'old'), t.plan(16));
		t.frame();
		t.transition.start(t.side(16, 'new'));
		t.frame();
		t.transition.land();
		expect(landed).toBe(1);
		expect(t.transition.running).toBe(false);
	});

	it('unregisters and retires its buffers when destroyed', () => {
		const t = setup();
		t.transition.arm(t.side(8, 'old'), t.plan(16));
		t.frame();
		// One of the buffers it sized when it armed.
		const colour = t.transition.colour as unknown as FakeBuffer;
		t.transition.destroy();
		expect(t.asked).toEqual(['register line', 'unregister line']);
		expect(colour.destroyed).toBe(false);
		t.frame();
		expect(colour.destroyed).toBe(true);
	});
});
