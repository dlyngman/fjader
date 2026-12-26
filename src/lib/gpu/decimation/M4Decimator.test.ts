import { describe, it, expect, beforeAll } from 'vitest';
import { M4Decimator } from './M4Decimator.svelte';

// A fake device that records the passes and dispatches an encode issues: the
// claims below are about commands, not about the decimator's own flags.

beforeAll(() => {
	const g = globalThis as Record<string, unknown>;
	g.GPUBufferUsage ??= { COPY_SRC: 4, COPY_DST: 8, UNIFORM: 64, STORAGE: 128, INDIRECT: 256 };
	g.GPUShaderStage ??= { COMPUTE: 4 };
});

function setup(opts: { split?: boolean; features?: string[]; device?: GPUDevice } = {}) {
	const log: string[] = [];
	const destroyed: string[] = [];
	const buffer = (label = '') =>
		({ label, destroy: () => destroyed.push(label) }) as unknown as GPUBuffer;
	/** Every call that reaches the GPU's buffers and bind groups, by what it touched. */
	const gpu: string[] = [];
	/** Each compute pipeline's shader, by the pipeline's label. */
	const shaders = new Map<string, string>();
	const made = { pipelines: 0, shaders: 0, layouts: 0 };
	const device = (opts.device ?? {
		// The test devices of older tests have no `features`: left out, as there.
		...(opts.features ? { features: new Set(opts.features) } : {}),
		createBuffer: ({ label }: { label?: string }) => {
			gpu.push(`create ${label}`);
			return buffer(label);
		},
		createShaderModule: ({ code }: { code: string }) => {
			made.shaders++;
			return { code };
		},
		createBindGroupLayout: () => {
			made.layouts++;
			return {};
		},
		createPipelineLayout: () => ({}),
		createComputePipeline: ({
			label,
			compute
		}: {
			label?: string;
			compute: { module: { code: string } };
		}) => {
			made.pipelines++;
			shaders.set(label ?? '', compute.module.code);
			return { label };
		},
		createBindGroup: ({ label }: { label?: string }) => {
			gpu.push(`bind ${label}`);
			return { label };
		},
		queue: { writeBuffer: (b: { label: string }) => gpu.push(`write ${b.label}`) }
	}) as unknown as GPUDevice;
	const encoder = {
		beginComputePass({ label }: { label?: string }) {
			log.push(`pass ${label}`);
			return {
				setPipeline: ({ label: name }: { label?: string }) => log.push(`pipeline ${name}`),
				setBindGroup() {},
				setImmediates: () => log.push('immediates'),
				dispatchWorkgroups: () => log.push('dispatch'),
				end: () => log.push('end')
			};
		}
	} as unknown as GPUCommandEncoder;

	const retired: GPUBuffer[] = [];
	/** The x scale as the coordinator would write it; a test moves it. */
	const scale = [0, 100, 0.01, 0];
	/** The origin each frame's params were asked for. */
	const origins: (number | undefined)[] = [];
	const m4 = new M4Decimator(device, {
		writeScaleParams(_id, view, offset, origin) {
			view.set(scale, offset);
			origins.push(origin);
			return true;
		},
		retire: (old) => retired.push(old),
		m4SplitPasses: opts.split ?? false
	});
	m4.configure(800, 3, 'x');
	const inputs = { x: buffer('x'), y: buffer('y'), series: buffer('s'), color: buffer('c') };
	/** One frame's encode, and what it issued. */
	const frame = (points = 5000, version = 1, buffers = inputs, originX?: number) => {
		log.length = 0;
		m4.encode(encoder, buffers, points, version, originX);
		return [...log];
	};
	return {
		m4,
		device,
		made,
		scale,
		origins,
		inputs,
		buffer,
		frame,
		retired,
		destroyed,
		gpu,
		shaders
	};
}

describe('M4Decimator.outputFor', () => {
	it('is there from the start (auto, the default), and null once destroyed', () => {
		const { m4 } = setup();
		expect(m4.outputFor(5000)).not.toBeNull();
		m4.destroy();
		expect(m4.outputFor(5000)).toBeNull();
	});

	it('in auto with a window: every block whole, at most four rows a bin a series', () => {
		const { m4 } = setup();
		// The GPU picks per frame; either way no series has more than four rows a
		// bin, and a passthrough's rows end within the blocks.
		expect(m4.outputFor(5000)).toMatchObject({ count: 4 * 802 * 3, points: 4 * 802 });
		// Fewer rows than one series' block: the blocks still, which a dense
		// series after an empty one is placed in.
		expect(m4.outputFor(1000)).toMatchObject({ count: 4 * 802 * 3, points: 1000 });
	});

	it('in auto without a window: by the row count, as the GPU decides it', () => {
		const { m4 } = setup();
		m4.setWindowed(false);
		expect(m4.outputFor(5000)).toMatchObject({ count: 5000, points: 5000 });
		expect(m4.outputFor(20_000)).toMatchObject({ count: 4 * 802 * 3, points: 4 * 802 });
	});

	it('in auto, an unchanged frame is still skipped: the choice is a function of the frame', () => {
		const { frame } = setup();
		expect(frame(5000)).toContain('pass m4');
		expect(frame(5000)).toEqual([]);
	});

	it('decimating, is every series’ block whole: four rows a bin, a series', () => {
		const { m4 } = setup();
		m4.setDecimationMode('decimate');
		const out = m4.outputFor(5000)!;
		// 800 bins and the two boundary bins, three series.
		expect(out.points).toBe(4 * 802);
		expect(out.count).toBe(4 * 802 * 3);
		expect(m4.pointsFor(5000)).toBe(out.points);
		expect(m4.series).toBe(3);
	});

	it('passing through, is the rows: as many, and no better bound on a series', () => {
		const { m4 } = setup();
		m4.setDecimationMode('passthrough');
		expect(m4.outputFor(5000)).toMatchObject({ count: 5000, points: 5000 });
	});

	it('makes the buffers the frame’s encode then writes into: none is made after it', () => {
		const { m4, frame, gpu } = setup();
		m4.setDecimationMode('passthrough');
		frame(5000);
		// More rows than the output holds: asked for before the encode.
		const out = m4.outputFor(50_000)!;
		const made = gpu.filter((c) => c.startsWith('create m4-output')).length;
		expect(frame(50_000, 2)).toContain('pass m4');
		expect(gpu.filter((c) => c.startsWith('create m4-output')).length).toBe(made);
		expect(m4.outputFor(50_000)!.x).toBe(out.x);
	});

	it('for the rows already encoded changes nothing: the next frame is still skipped', () => {
		const { m4, frame } = setup();
		m4.setDecimationMode('decimate');
		frame(5000);
		m4.outputFor(5000);
		expect(frame(5000)).toEqual([]);
	});
});

describe('M4Decimator binning kernel', () => {
	const subgroupOps = (code: string | undefined) => /subgroupMin|enable subgroups/.test(code ?? '');

	it('reduces across a subgroup where the device has `subgroups`', () => {
		const { shaders } = setup({ features: ['timestamp-query', 'subgroups'] });
		expect(subgroupOps(shaders.get('m4-bin-points'))).toBe(true);
	});

	it('bins a row at a time without it, or on a device that lists no features', () => {
		expect(subgroupOps(setup({ features: ['timestamp-query'] }).shaders.get('m4-bin-points'))).toBe(
			false
		);
		expect(subgroupOps(setup().shaders.get('m4-bin-points'))).toBe(false);
	});

	it('is the only kernel that changes: every other is the same on both devices', () => {
		const plain = setup().shaders;
		const sub = setup({ features: ['subgroups'] }).shaders;
		for (const [label, code] of plain) {
			if (label !== 'm4-bin-points') expect(sub.get(label), label).toBe(code);
		}
	});
});

describe('M4Decimator kernels', () => {
	it('are made once a device: a second line on it makes no pipeline, shader or layout', () => {
		const first = setup();
		expect(first.made.pipelines).toBe(10);
		const counts = { ...first.made };
		const second = setup({ device: first.device });
		expect(first.made).toEqual(counts);
		// The shared kernels still run: the second line encodes its ten dispatches.
		expect(second.frame().filter((c) => c === 'dispatch')).toHaveLength(10);
	});

	it('are made again for another device', () => {
		setup();
		expect(setup().made.pipelines).toBe(10);
	});
});

describe('M4Decimator.encode', () => {
	it('is one pass of ten dispatches', () => {
		const { frame } = setup();
		const issued = frame();
		expect(issued.filter((c) => c.startsWith('pass'))).toEqual(['pass m4']);
		expect(issued.filter((c) => c === 'dispatch')).toHaveLength(10);
		expect(issued.at(-1)).toBe('end');
	});

	it('asks for its x scale counted from the rows’ origin', () => {
		const { frame, origins } = setup();
		frame(5000, 1, undefined, 4096);
		frame(5000, 2);
		// Left out: the rows count from 0.
		expect(origins).toEqual([4096, 0]);
	});

	it('split for timing (m4SplitPasses), is ten passes of one dispatch each, named for it', () => {
		const { frame } = setup({ split: true });
		const issued = frame();
		expect(issued.filter((c) => c.startsWith('pass'))).toEqual([
			'pass m4:init',
			'pass m4:bin',
			'pass m4:window',
			'pass m4:window-scan',
			'pass m4:minmax',
			'pass m4:plan',
			'pass m4:scan',
			'pass m4:emit',
			'pass m4:pass-xy',
			'pass m4:pass-sc'
		]);
		// Each pass: begun, one dispatch, ended, before the next begins.
		const shape = issued
			.filter((c) => c.startsWith('pass') || c === 'dispatch' || c === 'end')
			.map((c) => (c.startsWith('pass') ? 'pass' : c));
		expect(shape).toEqual(Array(10).fill(['pass', 'dispatch', 'end']).flat());
	});

	it('pushes the x scale for each of the three dispatches that read it, after its pipeline', () => {
		const { frame } = setup();
		const issued = frame();
		// The plan reads its direction: a boundary bin's side of the view.
		for (const name of ['m4-bin-points', 'm4-find-minmax', 'm4-plan']) {
			const at = issued.indexOf(`pipeline ${name}`);
			expect(at).toBeGreaterThan(-1);
			const next = issued.findIndex((c, i) => i > at && c === 'dispatch');
			expect(issued.slice(at, next)).toContain('immediates');
		}
		expect(issued.filter((c) => c === 'immediates')).toHaveLength(3);
	});

	it('encodes nothing for a frame that would write what the last one did', () => {
		const { frame } = setup();
		expect(frame()).not.toEqual([]);
		// A hover, a dim: the chart redraws, x has not moved, the rows are the same.
		expect(frame()).toEqual([]);
		expect(frame()).toEqual([]);
	});

	describe('runs again when', () => {
		const settled = () => {
			const s = setup();
			s.frame();
			expect(s.frame()).toEqual([]);
			return s;
		};

		it('the x scale moves', () => {
			const s = settled();
			s.scale[0] = 10;
			expect(s.frame()).toContain('pass m4');
			expect(s.frame()).toEqual([]);
		});

		it("the input's contents change in the same buffers", () => {
			const s = settled();
			// The renderer overwrote its buffers in place: same objects, new rows.
			expect(s.frame(5000, 2)).toContain('pass m4');
			expect(s.frame(5000, 2)).toEqual([]);
		});

		it('an input buffer is another one', () => {
			const s = settled();
			const moved = { ...s.inputs, y: s.buffer('y2') };
			expect(s.frame(5000, 1, moved)).toContain('pass m4');
		});

		it('the row count changes', () => {
			const s = settled();
			expect(s.frame(6000)).toContain('pass m4');
		});

		it('the mode changes', () => {
			const s = settled();
			s.m4.setDecimationMode('passthrough');
			expect(s.frame()).toContain('pass m4');
			// The same mode again is no change.
			s.m4.setDecimationMode('passthrough');
			expect(s.frame()).toEqual([]);
		});

		it('it is configured for other dimensions, or another scale', () => {
			const s = settled();
			s.m4.configure(900, 3, 'x');
			expect(s.frame()).toContain('pass m4');
			s.m4.configure(900, 3, 'y');
			expect(s.frame()).toContain('pass m4');
			// Configured as it is: nothing changed.
			s.m4.configure(900, 3, 'y');
			expect(s.frame()).toEqual([]);
		});

		it('the passthrough is windowed or not', () => {
			const s = settled();
			s.m4.setWindowed(false);
			expect(s.frame()).toContain('pass m4');
			// Windowed was the default; the same again is no change.
			s.m4.setWindowed(false);
			expect(s.frame()).toEqual([]);
			s.m4.setWindowed(true);
			expect(s.frame()).toContain('pass m4');
		});

		it('the vertex count is set', () => {
			const s = settled();
			s.m4.setVertexCount(12);
			expect(s.frame()).toContain('pass m4');
		});
	});

	it('retires the buffers it replaces: the coming frame may still hold them', () => {
		const { m4, frame, retired, destroyed } = setup();
		frame();
		// Other dimensions, from an effect: new bins and new outputs, at the
		// next encode.
		m4.configure(900, 3, 'x');
		expect(retired).toEqual([]);
		frame();
		expect(retired.map((b) => b.label).sort()).toEqual([
			'm4-bins',
			'm4-output-color',
			'm4-output-series',
			'm4-output-x',
			'm4-output-y',
			'm4-plan',
			'm4-windows'
		]);
		// More rows than the outputs hold, found inside an encode.
		retired.length = 0;
		frame(20_000);
		expect(retired.map((b) => b.label).sort()).toEqual([
			'm4-output-color',
			'm4-output-series',
			'm4-output-x',
			'm4-output-y'
		]);
		expect(destroyed).toEqual([]);
	});

	it('touches the GPU only in an encode: what an effect asks for is kept until then', () => {
		const { m4, frame, gpu } = setup();
		frame();
		gpu.length = 0;
		// As the mark's effects call them, between frames.
		m4.configure(900, 4, 'x');
		m4.setVertexCount(12);
		m4.setDecimationMode('passthrough');
		expect(gpu).toEqual([]);
		// And they answer for what was asked, at once: effects read them.
		expect(m4.configured).toBe(true);
		expect(m4.outputSize).toBe(4 * 902 * 4);

		frame();
		expect(gpu).toContain('write m4-control');
		expect(gpu).toContain('create m4-bins');
		expect(gpu).toContain('create m4-plan');
		expect(gpu).toContain('create m4-output-x');
		// The config once, with everything that changed in it.
		expect(gpu.filter((c) => c === 'write m4-config')).toHaveLength(1);
		gpu.length = 0;
		frame();
		expect(gpu).toEqual([]);
	});

	it('allocates its outputs once on a first encode with more rows than its bins hold', () => {
		const { frame, gpu, retired } = setup();
		// 800 bins of 3 series hold 9 624 points; the line has 100 000.
		frame(100_000);
		expect(gpu.filter((c) => c === 'create m4-output-x')).toHaveLength(1);
		expect(retired).toEqual([]);
	});

	describe('bindForRender', () => {
		const layout = {} as GPUBindGroupLayout;
		const render = (gpu: string[]) => gpu.filter((c) => c === 'bind m4-render-bind-group');

		it('makes the render bind group once the outputs exist, and not again for the same', () => {
			const { m4, frame, buffer, gpu } = setup();
			const constants = buffer('constants');
			// Before the first encode there are no outputs to bind.
			m4.bindForRender(layout, constants);
			expect(m4.renderBindGroup).toBeNull();
			frame();
			expect(render(gpu)).toHaveLength(1);
			expect(m4.renderBindGroup).not.toBeNull();
			// Every frame calls it; the same two objects make nothing.
			m4.bindForRender(layout, constants);
			frame();
			expect(render(gpu)).toHaveLength(1);
		});

		it('makes it again for another constants buffer, another layout, or other outputs', () => {
			const { m4, frame, buffer, gpu } = setup();
			const constants = buffer('constants');
			m4.bindForRender(layout, constants);
			frame();
			// The renderer replaced its constants buffer.
			m4.bindForRender(layout, buffer('constants-2'));
			expect(render(gpu)).toHaveLength(2);
			// The pipeline was rebuilt for other scale types.
			m4.bindForRender({} as GPUBindGroupLayout, constants);
			expect(render(gpu)).toHaveLength(3);
			// More rows than the outputs hold: new outputs, inside the encode.
			frame(50_000);
			expect(render(gpu)).toHaveLength(4);
		});
	});

	it('skips no frame when the input has no version', () => {
		const { m4, inputs, frame } = setup();
		frame();
		const log: string[] = [];
		const encoder = {
			beginComputePass: () => {
				log.push('pass');
				return {
					setPipeline() {},
					setBindGroup() {},
					setImmediates() {},
					dispatchWorkgroups() {},
					end() {}
				};
			}
		} as unknown as GPUCommandEncoder;
		m4.encode(encoder, inputs, 5000);
		m4.encode(encoder, inputs, 5000);
		expect(log).toEqual(['pass', 'pass']);
	});
});

describe('more series than the device’s limits hold', () => {
	// 24 bytes a bin of each series, in 128 MiB: 2,793 series at 2,002 bins.
	it('is refused: no buffers, no passes, and its line draws its rows', () => {
		const { m4, frame, gpu } = setup();
		frame();
		gpu.length = 0;
		m4.configure(2000, 2793, 'x');
		expect([m4.refused, m4.configured]).toEqual([false, true]);
		m4.configure(2000, 2794, 'x');
		expect([m4.refused, m4.configured]).toEqual([true, false]);
		expect(m4.renderBindGroup).toBeNull();
		expect(m4.outputFor(5000)).toBeNull();
		expect(frame()).toEqual([]);
		expect(gpu).toEqual([]);
	});

	it('gives its buffers up once, and makes them again when fewer are asked for', () => {
		const { m4, frame, retired, gpu } = setup();
		m4.bindForRender({} as never, { label: 'constants' } as never);
		frame();
		expect(m4.renderBindGroup).not.toBeNull();
		m4.configure(800, 70_000, 'x');
		m4.configure(900, 70_000, 'x');
		const labels = retired.map((b) => b.label).sort();
		expect(labels).toEqual([
			'm4-bins',
			'm4-output-color',
			'm4-output-series',
			'm4-output-x',
			'm4-output-y',
			'm4-plan',
			'm4-windows'
		]);
		gpu.length = 0;
		m4.configure(800, 3, 'x');
		expect([m4.refused, m4.configured]).toEqual([false, true]);
		expect(frame().filter((c) => c === 'dispatch')).toHaveLength(10);
		expect(gpu.filter((c) => c === 'create m4-bins')).toHaveLength(1);
		expect(m4.renderBindGroup).not.toBeNull();
		expect(retired).toHaveLength(7);
	});

	it('encodes no more rows than a column holds', () => {
		const { m4, frame } = setup();
		expect(frame(33_554_433)).toEqual([]);
		expect(m4.outputFor(33_554_433)).toBeNull();
	});
});
