/**
 * M4Decimator - GPU compute-based M4 decimation for line charts.
 *
 * Manages compute pipelines, buffers, and bind groups for the M4 algorithm.
 * Whether to decimate or pass the raw rows through is the GPU's, every frame
 * (`setDecimationMode('auto')`, the default): whichever draws the same line
 * with fewer segments, by the drawn view's rows (M4Shader's M4_CONFIG). A
 * render optimization, like DotsCull: it follows the view as drawn with no
 * frame of lag, where a decision from JS (the density host's count of the
 * view the scale is heading to, debounced) drew a line's every row in view for
 * about 200 ms of a fast zoom. `'decimate'` and `'passthrough'` force one, for
 * parity checks. An encode's output depends on its inputs, the config and the
 * x scale only, never on the frame before, which is what lets a frame with
 * the same be skipped.
 *
 * The decision flag is stored in an extended indirect buffer (20 bytes:
 * 4 drawIndirect args + 1 decision flag). This merges what was previously
 * a separate DecisionBuffer, saving 1 storage binding per stage.
 *
 * Passthrough is split into two sub-dispatches (XY + series/color) to stay
 * within the 8 storage buffer per-stage limit.
 *
 * Usage:
 *   const decimator = new M4Decimator(device, gpuCoordinator);
 *   decimator.configure(numBins, numSeries, xScaleId);
 *   decimator.setVertexCount(quadVertexCount);
 *   gpuCoordinator.registerComputeWork(key, (encoder) =>
 *       decimator.encode(encoder, inputBuffers, pointCount, inputVersion));
 *   // in the same callback, before encode:
 *   decimator.bindForRender(renderer.perDataLayout, constantsBuffer);
 *   passEncoder.setBindGroup(1, decimator.renderBindGroup);
 *   passEncoder.drawIndirect(decimator.indirectBuffer, 0);
 */

import { dispatchLines, MAX_WORKGROUPS, maxStorageBytes, maxStorageRows } from '../device-limits';
import {
	WORKGROUP_SIZE,
	INIT_BINS_SHADER,
	BIN_POINTS_SHADER,
	BIN_POINTS_SUBGROUP_SHADER,
	FIND_MINMAX_SHADER,
	WINDOW_SHADER,
	WINDOW_SCAN_SHADER,
	PLAN_SHADER,
	SCAN_SHADER,
	EMIT_SHADER,
	PASSTHROUGH_XY_SHADER,
	PASSTHROUGH_SC_SHADER,
	X_SCALE_IMMEDIATE_SIZE
} from './M4Shader';

/** The passes of a split encode (M4ScaleSource.m4SplitPasses), one a dispatch, in order. */
const SPLIT_PASSES: readonly GPUComputePassDescriptor[] = [
	'init',
	'bin',
	'window',
	'window-scan',
	'minmax',
	'plan',
	'scan',
	'emit',
	'pass-xy',
	'pass-sc'
].map((name) => ({ label: `m4:${name}` }));

/**
 * What the decimator needs of the coordinator: its x scale's params, and
 * somewhere to leave a buffer it replaces.
 */
export interface M4ScaleSource {
	writeScaleParams(scaleId: string, view: Float32Array, offset: number, origin?: number): boolean;
	/** Each dispatch in a pass of its own, for timing them apart (GPUCoordinator.m4SplitPasses). */
	readonly m4SplitPasses?: boolean;
	/** Destroy `buffer` once the next frame is submitted (the coordinator's `retire`). */
	retire(buffer: GPUBuffer): void;
}

interface M4InputBuffers {
	x: GPUBuffer;
	y: GPUBuffer;
	series: GPUBuffer;
	color: GPUBuffer;
}

interface M4OutputBuffers {
	x: GPUBuffer | null;
	y: GPUBuffer | null;
	series: GPUBuffer | null;
	color: GPUBuffer | null;
}

/**
 * The output as rows to read, not to draw: runs, a block a series when
 * decimating (its points first, the rest of the block NaN in every column);
 * passing through, the rows as they are, or windowed (the default) each
 * series' rows around the view one after the other, then NaN in every column
 * up to the row count.
 */
export interface M4Output {
	x: GPUBuffer;
	y: GPUBuffer;
	series: GPUBuffer;
	color: GPUBuffer;
	/** The rows to read: every block whole, or the rows passed through. */
	count: number;
	/** The most rows a series has among them. */
	points: number;
}

// M4Bin struct: 6 × u32 atomics = 24 bytes per bin
const M4_BIN_SIZE = 24;
// BinPlan struct: 4 indices, count, offset = 24 bytes per bin
const M4_PLAN_SIZE = 24;
// SeriesWindow struct: start, count, offset, pad = 16 bytes per series
const M4_WINDOW_SIZE = 16;
// M4Config: 8 × u32 = 32 bytes
const M4_CONFIG_SIZE = 32;
// Control buffer: 5 × u32 = 20 bytes (4 drawIndirect args + shouldDecimate flag)
const CONTROL_BUFFER_SIZE = 20;

/**
 * Test-only: bin by the chart's y scale instead of its x scale.
 *
 * The scale-source parity page's control for M4 — a wrong scale reaching the
 * binning, deliberately, which the comparison must see. Read by LineMark when
 * it configures the decimator, so it takes effect on the next mount. Never set
 * in production.
 */
export const m4Parity = { swapScale: false };

/** The layouts and pipelines M4 runs with: the device's, not a line's. */
interface M4Kernels {
	inputLayout: GPUBindGroupLayout;
	emitInputLayout: GPUBindGroupLayout;
	outputLayout: GPUBindGroupLayout;
	windowLayout: GPUBindGroupLayout;
	windowScanLayout: GPUBindGroupLayout;
	planLayout: GPUBindGroupLayout;
	scanLayout: GPUBindGroupLayout;
	controlLayout: GPUBindGroupLayout;
	passthroughInputLayout: GPUBindGroupLayout;
	halfOutputLayout: GPUBindGroupLayout;
	initBinsPipeline: GPUComputePipeline;
	binPointsPipeline: GPUComputePipeline;
	findMinMaxPipeline: GPUComputePipeline;
	windowPipeline: GPUComputePipeline;
	windowScanPipeline: GPUComputePipeline;
	planPipeline: GPUComputePipeline;
	scanPipeline: GPUComputePipeline;
	emitPipeline: GPUComputePipeline;
	passthroughXYPipeline: GPUComputePipeline;
	passthroughSCPipeline: GPUComputePipeline;
}

const KERNELS = new WeakMap<GPUDevice, M4Kernels>();

/**
 * The device's M4 kernels, made by its first line. Nothing in them is a
 * line's: the binning shader is chosen by the device's features alone.
 */
function kernelsFor(device: GPUDevice): M4Kernels {
	const cached = KERNELS.get(device);
	if (cached) return cached;
	const k = {} as M4Kernels;
	// Group 0 for passes 0, 1, 2 — input data + config + bins
	k.inputLayout = device.createBindGroupLayout({
		label: 'm4-input-layout',
		entries: [
			{ binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
			{ binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
			{ binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
			{ binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
			{ binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
			{ binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } }
		]
	});

	// Group 1 for control (merged indirect+decision)
	k.controlLayout = device.createBindGroupLayout({
		label: 'm4-control-layout',
		entries: [{ binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } }]
	});

	// Group 0 for pass 5 (emit) — x, y, color, config, plan (no decision)
	k.emitInputLayout = device.createBindGroupLayout({
		label: 'm4-emit-input-layout',
		entries: [
			{ binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
			{ binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
			{ binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
			{ binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
			{ binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } }
		]
	});

	// Group 1 for output arrays — pass 5
	k.outputLayout = device.createBindGroupLayout({
		label: 'm4-output-layout',
		entries: [
			{ binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
			{ binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
			{ binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
			{ binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } }
		]
	});

	// Group 0 for pass 3 (plan) — x, y, config, bins (read as plain u32s), plan
	k.planLayout = device.createBindGroupLayout({
		label: 'm4-plan-layout',
		entries: [
			{ binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
			{ binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
			{ binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
			{ binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
			{ binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } }
		]
	});

	// Windowed passthrough: config, bins (read as plain u32s), windows
	k.windowLayout = device.createBindGroupLayout({
		label: 'm4-window-layout',
		entries: [
			{ binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
			{ binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
			{ binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } }
		]
	});

	// Windowed passthrough's offsets: config, windows, control (the draw's count)
	k.windowScanLayout = device.createBindGroupLayout({
		label: 'm4-window-scan-layout',
		entries: [
			{ binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
			{ binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
			{ binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } }
		]
	});

	// Group 0 for pass 4 (scan) — config, plan
	k.scanLayout = device.createBindGroupLayout({
		label: 'm4-scan-layout',
		entries: [
			{ binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
			{ binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } }
		]
	});

	// Group 0 for pass 6a/6b (passthrough) — 2 data + config + control + windows
	k.passthroughInputLayout = device.createBindGroupLayout({
		label: 'm4-passthrough-input-layout',
		entries: [
			{ binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
			{ binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
			{ binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
			{ binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
			{ binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } }
		]
	});

	// Group 1 for pass 6a/6b — 2 output channels
	k.halfOutputLayout = device.createBindGroupLayout({
		label: 'm4-half-output-layout',
		entries: [
			{ binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
			{ binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } }
		]
	});

	// Pass 0: [inputLayout, controlLayout]
	const inputControlLayout = device.createPipelineLayout({
		label: 'm4-input-control-layout',
		bindGroupLayouts: [k.inputLayout, k.controlLayout]
	});

	// Passes 1, 2: the same groups, plus the x scale as immediates
	const inputControlScaleLayout = device.createPipelineLayout({
		label: 'm4-input-control-scale-layout',
		bindGroupLayouts: [k.inputLayout, k.controlLayout],
		immediateSize: X_SCALE_IMMEDIATE_SIZE
	});

	// Pass 3: [planLayout]
	const windowLayout = device.createPipelineLayout({
		label: 'm4-window-pipeline-layout',
		bindGroupLayouts: [k.windowLayout]
	});
	const windowScanLayout = device.createPipelineLayout({
		label: 'm4-window-scan-pipeline-layout',
		bindGroupLayouts: [k.windowScanLayout]
	});

	// The decision (control[4]) as group 1, which the plan reads.
	// The x scale as immediates: a boundary bin's side of the view.
	const planLayout = device.createPipelineLayout({
		label: 'm4-plan-pipeline-layout',
		bindGroupLayouts: [k.planLayout, k.controlLayout],
		immediateSize: X_SCALE_IMMEDIATE_SIZE
	});

	// Pass 4: [scanLayout]
	const scanLayout = device.createPipelineLayout({
		label: 'm4-scan-pipeline-layout',
		bindGroupLayouts: [k.scanLayout]
	});

	// Pass 5: [emitInputLayout, outputLayout]
	const emitLayout = device.createPipelineLayout({
		label: 'm4-emit-layout',
		bindGroupLayouts: [k.emitInputLayout, k.outputLayout]
	});

	// Passes 6a, 6b: [passthroughInputLayout, halfOutputLayout]
	const passthroughLayout = device.createPipelineLayout({
		label: 'm4-passthrough-layout',
		bindGroupLayouts: [k.passthroughInputLayout, k.halfOutputLayout]
	});

	k.initBinsPipeline = device.createComputePipeline({
		label: 'm4-init-bins',
		layout: inputControlLayout,
		compute: {
			module: device.createShaderModule({ code: INIT_BINS_SHADER }),
			entryPoint: 'main'
		}
	});

	k.binPointsPipeline = device.createComputePipeline({
		label: 'm4-bin-points',
		layout: inputControlScaleLayout,
		compute: {
			// Subgroup-reduced atomics where the device has them (GPUCoordinator
			// asks for `subgroups` when the adapter offers it); the same bins.
			module: device.createShaderModule({
				code: device.features?.has('subgroups') ? BIN_POINTS_SUBGROUP_SHADER : BIN_POINTS_SHADER
			}),
			entryPoint: 'main'
		}
	});

	k.findMinMaxPipeline = device.createComputePipeline({
		label: 'm4-find-minmax',
		layout: inputControlScaleLayout,
		compute: {
			module: device.createShaderModule({ code: FIND_MINMAX_SHADER }),
			entryPoint: 'main'
		}
	});

	k.windowPipeline = device.createComputePipeline({
		label: 'm4-window',
		layout: windowLayout,
		compute: {
			module: device.createShaderModule({ code: WINDOW_SHADER }),
			entryPoint: 'main'
		}
	});

	k.windowScanPipeline = device.createComputePipeline({
		label: 'm4-window-scan',
		layout: windowScanLayout,
		compute: {
			module: device.createShaderModule({ code: WINDOW_SCAN_SHADER }),
			entryPoint: 'main'
		}
	});

	k.planPipeline = device.createComputePipeline({
		label: 'm4-plan',
		layout: planLayout,
		compute: {
			module: device.createShaderModule({ code: PLAN_SHADER }),
			entryPoint: 'main'
		}
	});

	k.scanPipeline = device.createComputePipeline({
		label: 'm4-scan',
		layout: scanLayout,
		compute: {
			module: device.createShaderModule({ code: SCAN_SHADER }),
			entryPoint: 'main'
		}
	});

	k.emitPipeline = device.createComputePipeline({
		label: 'm4-emit',
		layout: emitLayout,
		compute: {
			module: device.createShaderModule({ code: EMIT_SHADER }),
			entryPoint: 'main'
		}
	});

	k.passthroughXYPipeline = device.createComputePipeline({
		label: 'm4-passthrough-xy',
		layout: passthroughLayout,
		compute: {
			module: device.createShaderModule({ code: PASSTHROUGH_XY_SHADER }),
			entryPoint: 'main'
		}
	});

	k.passthroughSCPipeline = device.createComputePipeline({
		label: 'm4-passthrough-sc',
		layout: passthroughLayout,
		compute: {
			module: device.createShaderModule({ code: PASSTHROUGH_SC_SHADER }),
			entryPoint: 'main'
		}
	});
	KERNELS.set(device, k);
	return k;
}

export class M4Decimator {
	#device: GPUDevice;

	/** The device's layouts and pipelines, shared by its lines. */
	#k: M4Kernels;

	// Buffers
	#configBuffer: GPUBuffer | null = null;
	#binBuffer: GPUBuffer | null = null;
	/** Each bin's unique points, count and offset (BinPlan): plan, scan and emit. */
	#planBuffer: GPUBuffer | null = null;
	/** Each series' window in a windowed passthrough (SeriesWindow). */
	#windowBuffer: GPUBuffer | null = null;
	#controlBuffer: GPUBuffer | null = null;
	#outputBuffers: M4OutputBuffers = {
		x: null,
		y: null,
		series: null,
		color: null
	};

	// Bind groups
	#inputBindGroups = new Map<string, GPUBindGroup>();
	#outputBindGroup: GPUBindGroup | null = null;
	#scanBindGroup: GPUBindGroup | null = null;
	#windowBindGroup: GPUBindGroup | null = null;
	#windowScanBindGroup: GPUBindGroup | null = null;
	#controlBindGroup: GPUBindGroup | null = null;
	#passXYInputBindGroup: GPUBindGroup | null = null;
	#passSCInputBindGroup: GPUBindGroup | null = null;
	#passXYOutputBindGroup: GPUBindGroup | null = null;
	#passSCOutputBindGroup: GPUBindGroup | null = null;

	// Reactive configuration — LinesDriver.svelte.ts effects track these via getters
	#numBins = $state(0);
	#numSeries = $state(0);
	#configured = $state(false);
	#refused = $state(false);

	// Non-reactive internal state
	#scales: M4ScaleSource;
	#xScaleId: string | null = null;
	/** Reused per frame: the x scale's four floats, pushed as immediates. */
	#xScale = new Float32Array(X_SCALE_IMMEDIATE_SIZE / 4);
	#pointCount = 0;
	#outputCapacity = 0;

	// CPU-side config buffer for updates (8 × u32 = 32 bytes)
	// Windowed passthrough by default (index 3): see setWindowed.
	#configData = Uint32Array.of(0, 0, 0, 1, 0, 0, 0, 0);

	#lastInputBuffers: M4InputBuffers | null = null;

	/** Built once: a descriptor per encode would be an allocation per frame. */
	#passDescriptor: GPUComputePassDescriptor = { label: 'm4' };
	/**
	 * What the last encode ran with. A frame with the same x scale, the same
	 * input (its buffers and their contents' version) and the same
	 * configuration would write the same output, so it encodes nothing: a
	 * hover or a dim redraws the chart without moving x. `#stale` is everything
	 * else an output depends on: the dimensions, the mode, the buffers it is
	 * written to.
	 */
	#stale = true;
	#ranXScale = new Float32Array(X_SCALE_IMMEDIATE_SIZE / 4);
	#ranInputVersion = NaN;
	#dummyBuffer: GPUBuffer | null = null;

	// Stored references for rebuilding renderBindGroup after output buffer reallocation
	#renderBindGroupLayout: GPUBindGroupLayout | null = null;
	#renderMarkConstantsBuffer: GPUBuffer | null = null;

	constructor(device: GPUDevice, scales: M4ScaleSource) {
		this.#device = device;
		this.#scales = scales;
		this.#k = kernelsFor(device);
		this.#createConfigBuffer();
		this.#createControlBuffers();
	}

	get outputSize(): number {
		return 4 * this.#numBins * this.#numSeries;
	}

	get configured(): boolean {
		return this.#configured;
	}

	/**
	 * Whether what was asked for is more than the device's limits hold: a block
	 * a series of its bins, so many series. Its line then draws its rows as they
	 * are, which are few beside so many blocks. Reactive.
	 */
	get refused(): boolean {
		return this.#refused;
	}

	get indirectBuffer(): GPUBuffer | null {
		return this.#controlBuffer;
	}

	// What `configure`, `setVertexCount` and `setDecimationMode` ask for is kept
	// and reaches the GPU at the next encode (`#apply`): they are called from
	// effects, and the GPU is touched in the frame. `configured` and
	// `outputSize` answer for what is WANTED, at once: effects read them.

	/** The vertex count for drawIndirect, and whether the control buffer has it yet. */
	#vertexCount = 0;
	#vertexCountWritten = true;
	#vertexCountData = new Uint32Array(1);
	/** The dimensions the bin and output buffers were allocated for. */
	#allocatedBins = 0;
	#allocatedSeries = 0;
	/** Whether `#configData` has changed since the config buffer was written. */
	#configDirty = false;

	/**
	 * Set the vertex count for drawIndirect (curve-dependent): byte 0 of the
	 * control buffer, written at the next encode.
	 */
	setVertexCount(count: number): void {
		if (count === this.#vertexCount) return;
		this.#vertexCount = count;
		this.#vertexCountWritten = false;
		this.#stale = true;
	}

	/**
	 * Configure dimensions; the buffers for them are allocated at the next
	 * encode. Call when chart width or series count changes.
	 * @param xScaleId — the scale to bin by. Its params are looked up on every
	 *   dispatch, so they are the ones the chart draws through that frame.
	 */
	configure(numBins: number, numSeries: number, xScaleId: string | null): void {
		const internalBins = numBins + 2;
		if (xScaleId !== this.#xScaleId) this.#stale = true;
		this.#xScaleId = xScaleId;
		if (!this.#fits(internalBins, numSeries)) {
			this.#refuse();
			return;
		}
		this.#refused = false;
		if (internalBins === this.#numBins && numSeries === this.#numSeries) return;
		this.#numBins = internalBins;
		this.#numSeries = numSeries;
		this.#stale = true;
		this.#configured = true;
	}

	/** Whether the bins, their plan and their output fit a buffer, and every kernel over them a dispatch. */
	#fits(internalBins: number, numSeries: number): boolean {
		const blocks = internalBins * numSeries;
		// The output is 4 rows a bin, in columns of 4 bytes.
		const widest = Math.max(M4_BIN_SIZE, M4_PLAN_SIZE, 16);
		return (
			blocks * widest <= maxStorageBytes(this.#device) &&
			blocks <= MAX_WORKGROUPS * WORKGROUP_SIZE &&
			numSeries <= MAX_WORKGROUPS
		);
	}

	/** Not configured any more, and its buffers given up: made again by a `configure` that fits. */
	#refuse(): void {
		if (this.#refused) return;
		this.#refused = true;
		this.#configured = false;
		this.#numBins = this.#numSeries = 0;
		this.#allocatedBins = this.#allocatedSeries = 0;
		this.#outputCapacity = 0;
		this.#stale = true;
		// Retired: a frame already recorded may draw them.
		for (const buffer of [this.#binBuffer, this.#planBuffer, this.#windowBuffer]) {
			if (buffer) this.#scales.retire(buffer);
		}
		this.#binBuffer = this.#planBuffer = this.#windowBuffer = null;
		for (const key of ['x', 'y', 'series', 'color'] as const) {
			const buffer = this.#outputBuffers[key];
			if (buffer) this.#scales.retire(buffer);
			this.#outputBuffers[key] = null;
		}
		this.#inputBindGroups.clear();
		this.#lastInputBuffers = null;
		this.#outputBindGroup = this.#scanBindGroup = null;
		this.#windowBindGroup = this.#windowScanBindGroup = null;
		this.#passXYInputBindGroup = this.#passSCInputBindGroup = null;
		this.#passXYOutputBindGroup = this.#passSCOutputBindGroup = null;
		this.renderBindGroup = null;
	}

	/**
	 * Bring the GPU to what was asked for since the last encode. In the frame:
	 * called at the top of `encode`.
	 */
	#apply(): void {
		if (!this.#vertexCountWritten && this.#controlBuffer) {
			this.#vertexCountData[0] = this.#vertexCount;
			this.#device.queue.writeBuffer(this.#controlBuffer, 0, this.#vertexCountData);
			this.#vertexCountWritten = true;
		}
		if (this.#numBins !== this.#allocatedBins || this.#numSeries !== this.#allocatedSeries) {
			this.#allocatedBins = this.#numBins;
			this.#allocatedSeries = this.#numSeries;
			const totalBins = this.#numBins * this.#numSeries;

			// The old buffers are retired, not destroyed: a bind group made before
			// this may still be set in the frame being built.
			if (this.#binBuffer) this.#scales.retire(this.#binBuffer);
			this.#binBuffer = this.#device.createBuffer({
				size: Math.max(totalBins * M4_BIN_SIZE, 16),
				usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
				label: 'm4-bins'
			});
			if (this.#planBuffer) this.#scales.retire(this.#planBuffer);
			this.#planBuffer = this.#device.createBuffer({
				size: Math.max(totalBins * M4_PLAN_SIZE, 16),
				usage: GPUBufferUsage.STORAGE,
				label: 'm4-plan'
			});
			if (this.#windowBuffer) this.#scales.retire(this.#windowBuffer);
			this.#windowBuffer = this.#device.createBuffer({
				size: Math.max(this.#numSeries * M4_WINDOW_SIZE, 16),
				usage: GPUBufferUsage.STORAGE,
				label: 'm4-windows'
			});
			this.#windowBindGroup = this.#device.createBindGroup({
				label: 'm4-window',
				layout: this.#k.windowLayout,
				entries: [
					{ binding: 0, resource: { buffer: this.#configBuffer! } },
					{ binding: 1, resource: { buffer: this.#binBuffer } },
					{ binding: 2, resource: { buffer: this.#windowBuffer } }
				]
			});
			this.#windowScanBindGroup = this.#device.createBindGroup({
				label: 'm4-window-scan',
				layout: this.#k.windowScanLayout,
				entries: [
					{ binding: 0, resource: { buffer: this.#configBuffer! } },
					{ binding: 1, resource: { buffer: this.#windowBuffer } },
					{ binding: 2, resource: { buffer: this.#controlBuffer! } }
				]
			});
			this.#scanBindGroup = this.#device.createBindGroup({
				label: 'm4-scan',
				layout: this.#k.scanLayout,
				entries: [
					{ binding: 0, resource: { buffer: this.#configBuffer! } },
					{ binding: 1, resource: { buffer: this.#planBuffer } }
				]
			});

			this.#allocateOutputBuffers(Math.max(totalBins * 4, this.#pointCount));
			this.#inputBindGroups.clear();
			this.#passXYInputBindGroup = null;
			this.#passSCInputBindGroup = null;
			this.#updateConfig(this.#pointCount);
		}
	}

	/** The config as the shaders read it, when it changed: after everything that changes it. */
	#writeConfig(): void {
		if (!this.#configDirty) return;
		this.#configDirty = false;
		this.#device.queue.writeBuffer(
			this.#configBuffer!,
			0,
			this.#configData as Uint32Array<ArrayBuffer>
		);
	}

	/**
	 * Encode M4 into the provided command encoder: one compute pass of ten
	 * dispatches, initBins → binPoints → window → windowScan → findMinMax →
	 * plan → scan → emit → passthroughXY → passthroughSC. The window scan
	 * decides auto (M4Shader's M4_CONFIG), so it precedes what reads the
	 * decision. Dispatches in one pass run in order and
	 * see each other's writes.
	 *
	 * A frame whose x scale is not registered encodes nothing: the output keeps
	 * what the last dispatch wrote rather than being binned through a guess.
	 * So does a frame that would write what the last one did (see `#stale`).
	 *
	 * @param inputVersion — a number that changes whenever the input buffers'
	 *   CONTENTS do. The renderer overwrites a buffer in place when the new rows
	 *   fit, so the buffers being the same ones says nothing about what is in
	 *   them. Left out (NaN), no frame is skipped.
	 * @param originX — what the rows' x is counted from (their commit's
	 *   origin): x is binned through the scale's domain counted from it.
	 */
	encode(
		commandEncoder: GPUCommandEncoder,
		inputBuffers: M4InputBuffers,
		pointCount: number,
		inputVersion = NaN,
		originX = 0
	): void {
		if (!this.#configured || this.#numBins === 0 || pointCount === 0) return;
		// Its renderer draws none of so many (RendererCommit).
		if (pointCount > maxStorageRows(this.#device)) return;
		const scaleId = this.#xScaleId;
		if (!scaleId || !this.#scales.writeScaleParams(scaleId, this.#xScale, 0, originX)) return;

		this.#prepare(pointCount);
		this.#writeConfig();

		const last = this.#lastInputBuffers;
		const sameBuffers =
			last !== null &&
			last.x === inputBuffers.x &&
			last.y === inputBuffers.y &&
			last.series === inputBuffers.series &&
			last.color === inputBuffers.color;
		this.#ensureInputBindGroups(inputBuffers);
		this.#ensurePassthroughBindGroups(inputBuffers);

		const x = this.#xScale;
		const ran = this.#ranXScale;
		if (
			!this.#stale &&
			sameBuffers &&
			inputVersion === this.#ranInputVersion &&
			x[0] === ran[0] &&
			x[1] === ran[1] &&
			x[2] === ran[2] &&
			x[3] === ran[3]
		) {
			return;
		}
		ran.set(x);
		this.#ranInputVersion = inputVersion;
		this.#stale = false;

		const totalBins = this.#numBins * this.#numSeries;
		const pointWorkgroups = Math.ceil(pointCount / WORKGROUP_SIZE);
		const binWorkgroups = Math.ceil(totalBins / WORKGROUP_SIZE);

		// Split (m4SplitPasses): each dispatch in its own pass, named for it, so a
		// pass timer times them apart. Every dispatch sets its own pipeline, bind
		// groups and immediates, so a new pass loses nothing it relies on.
		const split = this.#scales.m4SplitPasses === true;
		let pass = commandEncoder.beginComputePass(split ? SPLIT_PASSES[0] : this.#passDescriptor);

		try {
			// 0: Decision + initialize bins
			pass.setPipeline(this.#k.initBinsPipeline);
			pass.setBindGroup(0, this.#inputBindGroups.get('initBins')!);
			pass.setBindGroup(1, this.#controlBindGroup!);
			pass.dispatchWorkgroups(binWorkgroups);

			if (split) pass = this.#nextPass(commandEncoder, pass, 1);
			// 1: Count visible points + bin points (if decimating). It and the next
			// read the x scale as immediates; each pushes its own, after its
			// pipeline, so neither relies on what the other left.
			pass.setPipeline(this.#k.binPointsPipeline);
			pass.setBindGroup(0, this.#inputBindGroups.get('binPoints')!);
			pass.setBindGroup(1, this.#controlBindGroup!);
			pass.setImmediates(0, this.#xScale);
			dispatchLines(pass, pointWorkgroups);

			if (split) pass = this.#nextPass(commandEncoder, pass, 2);
			// Windowed (a passthrough, or auto counting the rows in view): each
			// series' window, then their offsets, the draw's count and, in auto, the
			// decision (both return at once otherwise).
			pass.setPipeline(this.#k.windowPipeline);
			pass.setBindGroup(0, this.#windowBindGroup!);
			pass.dispatchWorkgroups(this.#numSeries);

			if (split) pass = this.#nextPass(commandEncoder, pass, 3);
			pass.setPipeline(this.#k.windowScanPipeline);
			pass.setBindGroup(0, this.#windowScanBindGroup!);
			pass.dispatchWorkgroups(1);

			if (split) pass = this.#nextPass(commandEncoder, pass, 4);
			// 2: Find min/max indices (skips unless decimating: control[4])
			pass.setPipeline(this.#k.findMinMaxPipeline);
			pass.setBindGroup(0, this.#inputBindGroups.get('findMinMax')!);
			pass.setBindGroup(1, this.#controlBindGroup!);
			pass.setImmediates(0, this.#xScale);
			dispatchLines(pass, pointWorkgroups);

			if (split) pass = this.#nextPass(commandEncoder, pass, 5);
			// 3: Plan each bin: its unique points and their count (empty unless decimating)
			pass.setPipeline(this.#k.planPipeline);
			pass.setBindGroup(0, this.#inputBindGroups.get('plan')!);
			pass.setBindGroup(1, this.#controlBindGroup!);
			pass.setImmediates(0, this.#xScale);
			pass.dispatchWorkgroups(binWorkgroups);

			if (split) pass = this.#nextPass(commandEncoder, pass, 6);
			// 4: Each bin's offset in its series: a workgroup a series
			pass.setPipeline(this.#k.scanPipeline);
			pass.setBindGroup(0, this.#scanBindGroup!);
			pass.dispatchWorkgroups(this.#numSeries);

			if (split) pass = this.#nextPass(commandEncoder, pass, 7);
			// 5: Emit at final places, NaN after (always runs: all NaN in passthrough)
			pass.setPipeline(this.#k.emitPipeline);
			pass.setBindGroup(0, this.#inputBindGroups.get('emit')!);
			pass.setBindGroup(1, this.#outputBindGroup!);
			pass.dispatchWorkgroups(binWorkgroups);

			if (split) pass = this.#nextPass(commandEncoder, pass, 8);
			// 6a: Passthrough x,y copy + set indirect count (skips in decimate)
			pass.setPipeline(this.#k.passthroughXYPipeline);
			pass.setBindGroup(0, this.#passXYInputBindGroup!);
			pass.setBindGroup(1, this.#passXYOutputBindGroup!);
			dispatchLines(pass, pointWorkgroups);

			if (split) pass = this.#nextPass(commandEncoder, pass, 9);
			// 6b: Passthrough series,color copy (skips in decimate)
			pass.setPipeline(this.#k.passthroughSCPipeline);
			pass.setBindGroup(0, this.#passSCInputBindGroup!);
			pass.setBindGroup(1, this.#passSCOutputBindGroup!);
			dispatchLines(pass, pointWorkgroups);
		} catch (error) {
			// Its output was not written: due again, whatever x does.
			this.#stale = true;
			throw error;
		} finally {
			// Left open by a throw, it would fail every chart's frame.
			pass.end();
		}
	}

	/**
	 * A split encode's next pass (m4SplitPasses): `pass` ended, the `i`th
	 * begun. A method, not a closure made in encode: encode runs every frame
	 * x moves, and makes nothing.
	 */
	#nextPass(
		encoder: GPUCommandEncoder,
		pass: GPUComputePassEncoder,
		i: number
	): GPUComputePassEncoder {
		pass.end();
		return encoder.beginComputePass(SPLIT_PASSES[i]);
	}

	/**
	 * The buffers for what was asked for and for `pointCount` rows: what an
	 * encode over that many rows writes into. In the frame.
	 */
	#prepare(pointCount: number): void {
		// The row count first: buffers allocated for new dimensions are sized
		// for it too, where sized for the old count they would be replaced at
		// once (a line's first encode, with more rows than its bins' outputs).
		const rowsChanged = pointCount !== this.#pointCount;
		if (rowsChanged) {
			this.#pointCount = pointCount;
			this.#stale = true;
		}
		this.#apply();
		if (rowsChanged) {
			this.#updateConfig(pointCount);
			this.#ensureOutputCapacity(pointCount);
		}
	}

	/** How many series' blocks the output has, as asked for. */
	get series(): number {
		return this.#numSeries;
	}

	/**
	 * The most rows a series has in the output of `pointCount` rows, in the
	 * mode asked for: four a bin when decimating, else no more than the rows.
	 * In auto, the GPU's choice is not known here: windowed, it passes through
	 * only while every series' window holds at most four rows a bin, so no
	 * series has more than that either way; unwindowed, the row count decides,
	 * as the GPU decides it.
	 */
	pointsFor(pointCount: number): number {
		const mode = this.#configData[7];
		if (mode === 1) return 4 * this.#numBins;
		if (mode === 2) return pointCount;
		if (this.#configData[3] === 1) return Math.min(pointCount, 4 * this.#numBins);
		return pointCount > this.outputSize ? 4 * this.#numBins : pointCount;
	}

	/**
	 * The rows to read of the output of `pointCount` rows. Decimating, every
	 * block whole (a series' block starts at 4·numBins·series, past
	 * `pointCount` where other series are sparse); passing through, the rows.
	 * In auto with a window, the blocks either way: a passthrough there holds
	 * at most four rows a bin a series, so its rows end within them, and the
	 * rest of them is NaN (emit pads every block).
	 */
	#readCount(pointCount: number): number {
		const mode = this.#configData[7];
		if (mode === 1) return this.outputSize;
		if (mode === 2) return pointCount;
		if (this.#configData[3] === 1) return this.outputSize;
		return pointCount > this.outputSize ? this.outputSize : pointCount;
	}

	/**
	 * The output as THIS FRAME'S encode over `pointCount` rows leaves it, for
	 * work that reads it later in the frame (a path's transition), or null
	 * when there is none to read. In the frame, before that encode: the
	 * buffers are made here if what was asked for needs new ones, since the
	 * encode would otherwise replace them after the reader bound the old.
	 *
	 * In the mode asked for, which is the one that encode writes in. An
	 * encode that is skipped left the same.
	 */
	outputFor(pointCount: number): M4Output | null {
		if (!this.#configured || !this.#controlBuffer || this.#numBins === 0) return null;
		const points = this.pointsFor(pointCount);
		if (pointCount === 0 || points === 0) return null;
		if (pointCount > maxStorageRows(this.#device)) return null;
		this.#prepare(pointCount);
		const { x, y, series, color } = this.#outputBuffers;
		if (!x || !y || !series || !color) return null;
		return { x, y, series, color, count: this.#readCount(pointCount), points };
	}

	/**
	 * What the line draws the output through: the render pipeline's group(1)
	 * layout and the renderer's constants buffer (slot 4, beside the output
	 * buffers in slots 0-3). Called in the frame, before `encode`, every time:
	 * the bind group is made again only when one of the two is another object,
	 * or when the output buffers are (an encode that reallocates them).
	 *
	 * In the frame and not from the component's effect, which would have to
	 * read the constants buffer right after writing it: a write that is applied
	 * later has made no buffer yet.
	 */
	bindForRender(perDataLayout: GPUBindGroupLayout, markConstantsBuffer: GPUBuffer): void {
		if (
			perDataLayout === this.#renderBindGroupLayout &&
			markConstantsBuffer === this.#renderMarkConstantsBuffer
		) {
			return;
		}
		this.#renderBindGroupLayout = perDataLayout;
		this.#renderMarkConstantsBuffer = markConstantsBuffer;
		this.#rebuildRenderBindGroup();
	}

	#rebuildRenderBindGroup(): void {
		if (!this.#renderBindGroupLayout || !this.#renderMarkConstantsBuffer) return;
		if (!this.#outputBuffers.x) return;
		this.renderBindGroup = this.#device.createBindGroup({
			label: 'm4-render-bind-group',
			layout: this.#renderBindGroupLayout,
			entries: [
				{ binding: 0, resource: { buffer: this.#outputBuffers.x! } },
				{ binding: 1, resource: { buffer: this.#outputBuffers.y! } },
				{ binding: 2, resource: { buffer: this.#outputBuffers.series! } },
				{ binding: 3, resource: { buffer: this.#outputBuffers.color! } },
				{ binding: 4, resource: { buffer: this.#renderMarkConstantsBuffer } }
			]
		});
	}

	/** Read by the line's draw callback, in the frame: plain, nothing reacts to it. */
	renderBindGroup: GPUBindGroup | null = null;

	destroy(): void {
		this.#configBuffer?.destroy();
		this.#configBuffer = null;
		this.#binBuffer?.destroy();
		this.#binBuffer = null;
		this.#planBuffer?.destroy();
		this.#planBuffer = null;
		this.#windowBuffer?.destroy();
		this.#windowBuffer = null;
		this.#controlBuffer?.destroy();
		this.#controlBuffer = null;
		for (const key of ['x', 'y', 'series', 'color'] as const) {
			this.#outputBuffers[key]?.destroy();
			this.#outputBuffers[key] = null;
		}
		this.#dummyBuffer?.destroy();
		this.#dummyBuffer = null;
		this.#renderBindGroupLayout = null;
		this.#renderMarkConstantsBuffer = null;
		this.#configured = false;
	}

	// =========================================================================
	// PRIVATE
	// =========================================================================

	#createConfigBuffer(): void {
		this.#configBuffer = this.#device.createBuffer({
			size: M4_CONFIG_SIZE,
			usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
			label: 'm4-config'
		});
	}

	#createControlBuffers(): void {
		// Extended indirect buffer: 4 drawIndirect args + 1 decision flag = 20 bytes
		// drawIndirect reads only the first 16 bytes.
		this.#controlBuffer = this.#device.createBuffer({
			size: CONTROL_BUFFER_SIZE,
			usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.INDIRECT,
			label: 'm4-control'
		});
		// Pre-write zeros: [vertexCount=0, instanceCount=0, firstVertex=0, firstInstance=0, shouldDecimate=0]
		this.#device.queue.writeBuffer(this.#controlBuffer, 0, new Uint32Array(5));

		this.#controlBindGroup = this.#device.createBindGroup({
			label: 'm4-control-bind-group',
			layout: this.#k.controlLayout,
			entries: [{ binding: 0, resource: { buffer: this.#controlBuffer } }]
		});
	}

	/**
	 * The decimation mode: the config's decimationMode field, written at the
	 * next encode. 'auto' (0, the default): the GPU picks, every frame.
	 * 'decimate' (1) and 'passthrough' (2) force one.
	 */
	setDecimationMode(mode: 'auto' | 'decimate' | 'passthrough'): void {
		const value = mode === 'auto' ? 0 : mode === 'decimate' ? 1 : 2;
		if (this.#configData[7] === value) return; // no-op if unchanged
		this.#configData[7] = value;
		this.#configDirty = true;
		this.#stale = true;
	}

	/**
	 * Whether a passthrough copies and draws only each series' rows around the
	 * view (the default): right for rows sorted along x in their series. A
	 * line drawn in its own order (an explicit `order`, which can loop back in
	 * x) passes every row. The config's windowed field, written at the next
	 * encode.
	 */
	setWindowed(windowed: boolean): void {
		const value = windowed ? 1 : 0;
		if (this.#configData[3] === value) return;
		this.#configData[3] = value;
		this.#configDirty = true;
		this.#stale = true;
	}

	#updateConfig(pointCount: number): void {
		this.#stale = true;
		this.#configData[0] = pointCount;
		this.#configData[1] = this.#numBins;
		this.#configData[2] = this.#numSeries;
		// Index 3 = windowed and index 7 = decimationMode (JS decisions) preserved;
		// 4-6 reserved.
		// Written by `#writeConfig`, once per encode.
		this.#configDirty = true;
	}

	#allocateOutputBuffers(outputCount: number): void {
		this.#stale = true;
		const outputByteSize = Math.max(outputCount * 4, 16);
		this.#outputCapacity = outputCount;

		for (const key of ['x', 'y', 'series', 'color'] as const) {
			// Retired: this runs inside `encode`, where the frame being encoded
			// may already hold the old buffers.
			const old = this.#outputBuffers[key];
			if (old) this.#scales.retire(old);
			this.#outputBuffers[key] = this.#device.createBuffer({
				size: outputByteSize,
				usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
				label: `m4-output-${key}`
			});
		}

		this.#outputBindGroup = this.#device.createBindGroup({
			label: 'm4-output-bind-group',
			layout: this.#k.outputLayout,
			entries: [
				{ binding: 0, resource: { buffer: this.#outputBuffers.x! } },
				{ binding: 1, resource: { buffer: this.#outputBuffers.y! } },
				{ binding: 2, resource: { buffer: this.#outputBuffers.series! } },
				{ binding: 3, resource: { buffer: this.#outputBuffers.color! } }
			]
		});

		// Rebuild render bind group with new output buffers (no-op if not yet created)
		this.#rebuildRenderBindGroup();
		this.#passXYOutputBindGroup = null;
		this.#passSCOutputBindGroup = null;
		this.#passXYInputBindGroup = null;
		this.#passSCInputBindGroup = null;
	}

	/**
	 * Grow output buffers if raw point count exceeds current capacity.
	 * Needed for passthrough mode (raw data → output).
	 */
	#ensureOutputCapacity(pointCount: number): void {
		const needed = Math.max(this.outputSize, pointCount);
		if (needed <= this.#outputCapacity) return;
		this.#allocateOutputBuffers(needed);
		this.#inputBindGroups.clear();
	}

	#ensureInputBindGroups(inputBuffers: M4InputBuffers): void {
		if (
			this.#inputBindGroups.size > 0 &&
			this.#lastInputBuffers?.x === inputBuffers.x &&
			this.#lastInputBuffers?.y === inputBuffers.y &&
			this.#lastInputBuffers?.series === inputBuffers.series &&
			this.#lastInputBuffers?.color === inputBuffers.color
		) {
			return;
		}
		this.#lastInputBuffers = { ...inputBuffers };

		const dummyBuffer =
			this.#dummyBuffer ??
			(this.#dummyBuffer = this.#device.createBuffer({
				size: 16,
				usage: GPUBufferUsage.STORAGE | GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
				label: 'm4-dummy'
			}));

		const makeEntries = (useData: boolean) => [
			{ binding: 0, resource: { buffer: useData ? inputBuffers.x : dummyBuffer } },
			{ binding: 1, resource: { buffer: useData ? inputBuffers.y : dummyBuffer } },
			{ binding: 2, resource: { buffer: useData ? inputBuffers.series : dummyBuffer } },
			{ binding: 3, resource: { buffer: useData ? inputBuffers.color : dummyBuffer } },
			{ binding: 4, resource: { buffer: this.#configBuffer! } },
			{ binding: 5, resource: { buffer: this.#binBuffer! } }
		];

		this.#inputBindGroups.set(
			'initBins',
			this.#device.createBindGroup({
				label: 'm4-input-initBins',
				layout: this.#k.inputLayout,
				entries: makeEntries(false)
			})
		);

		const dataBindGroup = this.#device.createBindGroup({
			label: 'm4-input-data',
			layout: this.#k.inputLayout,
			entries: makeEntries(true)
		});

		this.#inputBindGroups.set('binPoints', dataBindGroup);
		this.#inputBindGroups.set('findMinMax', dataBindGroup);

		this.#inputBindGroups.set(
			'plan',
			this.#device.createBindGroup({
				label: 'm4-input-plan',
				layout: this.#k.planLayout,
				entries: [
					{ binding: 0, resource: { buffer: inputBuffers.x } },
					{ binding: 1, resource: { buffer: inputBuffers.y } },
					{ binding: 2, resource: { buffer: this.#configBuffer! } },
					{ binding: 3, resource: { buffer: this.#binBuffer! } },
					{ binding: 4, resource: { buffer: this.#planBuffer! } }
				]
			})
		);

		this.#inputBindGroups.set(
			'emit',
			this.#device.createBindGroup({
				label: 'm4-input-emit',
				layout: this.#k.emitInputLayout,
				entries: [
					{ binding: 0, resource: { buffer: inputBuffers.x } },
					{ binding: 1, resource: { buffer: inputBuffers.y } },
					{ binding: 2, resource: { buffer: inputBuffers.color } },
					{ binding: 3, resource: { buffer: this.#configBuffer! } },
					{ binding: 4, resource: { buffer: this.#planBuffer! } }
				]
			})
		);

		// Invalidate passthrough bind groups (they reference input buffers)
		this.#passXYInputBindGroup = null;
		this.#passSCInputBindGroup = null;
	}

	#ensurePassthroughBindGroups(inputBuffers: M4InputBuffers): void {
		if (this.#passXYInputBindGroup && this.#passXYOutputBindGroup) return;

		// Pass 6a input: xIn, yIn, config, control, windows
		this.#passXYInputBindGroup = this.#device.createBindGroup({
			label: 'm4-pass-xy-input',
			layout: this.#k.passthroughInputLayout,
			entries: [
				{ binding: 0, resource: { buffer: inputBuffers.x } },
				{ binding: 1, resource: { buffer: inputBuffers.y } },
				{ binding: 2, resource: { buffer: this.#configBuffer! } },
				{ binding: 3, resource: { buffer: this.#controlBuffer! } },
				{ binding: 4, resource: { buffer: this.#windowBuffer! } }
			]
		});

		// Pass 6b input: seriesIn, colorIn, config, control, windows
		this.#passSCInputBindGroup = this.#device.createBindGroup({
			label: 'm4-pass-sc-input',
			layout: this.#k.passthroughInputLayout,
			entries: [
				{ binding: 0, resource: { buffer: inputBuffers.series } },
				{ binding: 1, resource: { buffer: inputBuffers.color } },
				{ binding: 2, resource: { buffer: this.#configBuffer! } },
				{ binding: 3, resource: { buffer: this.#controlBuffer! } },
				{ binding: 4, resource: { buffer: this.#windowBuffer! } }
			]
		});

		// Pass 6a output: xOut, yOut
		this.#passXYOutputBindGroup = this.#device.createBindGroup({
			label: 'm4-pass-xy-output',
			layout: this.#k.halfOutputLayout,
			entries: [
				{ binding: 0, resource: { buffer: this.#outputBuffers.x! } },
				{ binding: 1, resource: { buffer: this.#outputBuffers.y! } }
			]
		});

		// Pass 6b output: seriesOut, colorOut
		this.#passSCOutputBindGroup = this.#device.createBindGroup({
			label: 'm4-pass-sc-output',
			layout: this.#k.halfOutputLayout,
			entries: [
				{ binding: 0, resource: { buffer: this.#outputBuffers.series! } },
				{ binding: 1, resource: { buffer: this.#outputBuffers.color! } }
			]
		});
	}
}
