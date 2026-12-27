import { untrack } from 'svelte';
import { isGpuColumn, type GpuColumn } from '$lib/gpu/gpu-column';
import { edgesForGpu } from '$lib/gpu/bin-edges';
import { UNIFORM_STAND_IN_BYTES } from './uniform-sizes';
import type { GPUCoordinator, DataBindingEntry, LayerRegistrationResult } from '$lib/gpu';
import type { ChartContext } from '$lib/types';
import {
	MorphedChannels,
	type ClockHost,
	type ChannelScale,
	type CopiedFrom,
	type ResolvedColumn
} from '$lib/gpu/MorphedChannels';
import { TransitionClock } from '$lib/animation/TransitionClock';
import { EasedValue } from '$lib/animation/EasedValue';
import { msaaPreference, type MsaaPreference } from '$lib/gpu/layer-msaa';
import {
	cutRows,
	hasSeams,
	parentsFromMap,
	siblingSeams,
	type BinCut,
	type BinGeometry,
	type RebinDecision,
	type RebinSource
} from '$lib/gpu/bin-remap';
import { noteTransition, transitionsObserved } from '$lib/animation/transition-log';
import {
	PLACEMENT_WORKGROUP,
	placementLayoutEntry,
	type PlacementBinding,
	type PlacementConfig
} from '$lib/gpu/placement';
import type { PickSource } from '$lib/gpu/Picks';
import { grownBytes, maxPlacedRows, maxStorageBytes, maxStorageRows } from '$lib/gpu/device-limits';

export interface RendererOptions {
	zIndex?: number;
	/** The layer's place among its chart's (`ChartConfig.orderFor`). */
	order?: number;
	xScaleType?: string;
	yScaleType?: string;
	/** False for a mark whose shader never reads the chart's x and y scales. */
	readsChartScales?: boolean;
	/** Where the layer draws: the plot (default) or the whole cell (axes). */
	space?: 'plot' | 'cell';
	/** A recompile for changed scale types failed (`syncScaleTypes`, which never rejects). */
	onError?: (error: unknown) => void;
	/**
	 * A commit has more rows than this device's buffers hold, and the layer
	 * draws nothing (`refused`): how many, and the most it draws. null: one
	 * after it fits. Once each time it changes.
	 */
	onRefused?: (rows: { readonly rows: number; readonly most: number } | null) => void;
	/** Where this renderer's `layerAlpha` uniform lives, for presence/handoff fades. */
	layerAlpha?: { binding: number; offset: number } | null;
	/**
	 * Where this renderer's colour scale index (a u32 into the colour configs)
	 * lives: a rebin crossfade colours its outgoing rows by a frozen copy of
	 * that config. None: an outgoing set is coloured as the live one.
	 */
	colorScaleIndex?: { binding: number; offset: number } | null;
	/**
	 * Where this renderer's `opacity` uniform lives: a mark's scrubbed constant
	 * opacity, eased (easeOpacityTo), multiplying each row's own alpha. The
	 * mark writes 1 there in its constants; the renderer keeps the value.
	 */
	opacity?: { binding: number; offset: number } | null;
	/**
	 * Optional rest-callback lookup, consulted when a commit has landed on the
	 * GPU. Returning null/undefined when nobody is listening lets morphed commits
	 * bail out without allocating closures or registering a landing callback.
	 */
	getCommitRest?: () => (() => void) | null | undefined;
	/** The mark this renderer draws (its id), for the transition log's records. */
	markId?: string;
	/**
	 * Another renderer whose buffers this one draws (an area's outline draws
	 * its fill's): the origins its positions count from are that one's, read
	 * when asked, whatever this renderer's own commits say. Null while that
	 * one is not up: its own.
	 */
	originsFrom?: () => {
		readonly originsSaid: boolean;
		readonly originX: number;
		readonly originY: number;
	} | null;
	/**
	 * The scale the morphed bindings of the value axis are measured on, where
	 * it is the mark's own and not the chart's: a violin's spread, across the
	 * bands of an axis. Read on every encode. Absent: the chart's scale there.
	 */
	valueScale?: () => ChannelScale | null;
}

export interface InitConfig {
	dataBindingConfig: DataBindingEntry[];
	markShaderCode: string;
	vertexBufferLayout: GPUVertexBufferLayout[];
	rendererDefinition: object;
	/** Placement kernels and the record they write (gpu/placement.ts); absent: none. */
	placement?: PlacementConfig;
	/**
	 * Compute kernels a driver dispatches itself (`kernel(name)`), compiled with
	 * the renderer's scale types like its draw, so they place a row exactly
	 * where it is drawn. Groups 0 and 2 are the chart's, group 1 `bindings`.
	 * Unlike `placement`, nothing runs them: their driver decides when.
	 */
	kernels?: ComputeKernelConfig[];
}

export interface ComputeKernelConfig {
	/** Names the pipeline (`${markType}-${name}`) and `kernel(name)`. */
	name: string;
	/** WGSL with the renderer's placeholders, declaring its group-1 bindings. */
	code: string;
	entryPoint: string;
	bindings: DataBindingEntry[];
	/** Compiled once the mark can draw, which does not wait for it: `kernel(name)` is null until then. */
	later?: boolean;
}

/** A compute kernel, compiled for the renderer's scale types: its pipeline and group-1 layout. */
export interface CompiledKernel {
	pipeline: GPUComputePipeline;
	layout: GPUBindGroupLayout;
}

/** One placement kernel, compiled, and the buffers its bind group was last built from. */
interface KernelState {
	pipeline: GPUComputePipeline;
	layout: GPUBindGroupLayout;
	bindings: PlacementBinding[];
	bindGroup: GPUBindGroup | null;
	bound: (GPUBuffer | null)[];
}

/** A rebin crossfade's outgoing rows (BaseGPURenderer's REBIN CROSSFADE). */
interface OutgoingSet {
	/** Its rows, as drawn when the rebin came. */
	count: number;
	/** Its constants (twin of the layerAlpha slot's buffer): its share of the fade is written there. */
	constants: GPUBuffer | null;
	/** Its frozen colour config's slot, or null: given back when it ends. */
	colorSlot: number | null;
	/** The draw's group 1 over its twins, and each placement kernel's. */
	drawGroup: GPUBindGroup;
	kernelGroups: GPUBindGroup[];
}

/** Warned once per page, not per mark. */
let warnedMorphUnsupported = false;

/**
 * Rebin animation settings, mutable for tuning on device (test pages read
 * `?near=` and `?fade=`).
 *
 * `swapNear`: the share of the ride by which a hold's rows arrive at their
 * parent's value (MorphedChannels' lead). Then the sibling gaps close and the
 * new layout takes over exactly where they are. Waiting for the whole ride
 * kept converged children apart through the tween's long tail; at 0.75
 * (chosen on device) a fast zoom out, whose rebins restart the ride, still
 * reaches the swap. Read at each hold's write.
 */
export const rebinTuning = {
	swapNear: 0.75,
	/**
	 * The seam fade's spring: about 95% in 160 ms, at rest (SEAM_FADE_PRECISION)
	 * in about 200 (chosen on device between 120, which read as a pop, and
	 * 200). `seamFadeStiffnessFor` converts a duration. Read when a renderer
	 * first fades.
	 */
	seamFadeStiffness: 878
};

/**
 * The seam fade's stiffness for `ms` to 95%: a critically damped spring from
 * rest is 95% there at ωt ≈ 4.74, and the stiffness is ω².
 */
export function seamFadeStiffnessFor(ms: number): number {
	const omega = 4.74 / (ms / 1000);
	return omega * omega;
}

/** A seam fade ends within 2% of an inset: well under a pixel. */
const SEAM_FADE_PRECISION = 0.02;

/**
 * A rebin with no map from the rows drawn (RebinDecision `fade`: a heatmap,
 * bins past the padding's row limit) crossfades: the rows drawn stay as an
 * outgoing set under the new ones while they fade in, and fade out last.
 * Mutable for tuning on device. `enabled`: false snaps, as before.
 * `stiffness`: the clock's, about 95% in 150 ms (seamFadeStiffnessFor). Read
 * when a renderer's crossfade clock is made, and again when it changes.
 */
export const crossfadeTuning = {
	enabled: true,
	stiffness: seamFadeStiffnessFor(150)
};

/** The outgoing rows' alpha at the crossfade's `t`: held while the new rows come in, then out. */
export function crossfadeOut(from: number, t: number): number {
	const x = Math.min(1, Math.max(0, (t - 0.5) / 0.5));
	return from * (1 - x * x * (3 - 2 * x));
}

/**
 * Layer presence/handoff fade spring (`BaseGPURenderer.fadeLayerTo`):
 * critically damped, ~92% by 220 ms and settled (< 0.8%) by ~350 ms.
 */
export const layerFadeTuning = {
	stiffness: 360,
	precision: 0.008
};

/** How a binned renderer draws rows over bins (a commit's `binning`). */
export interface BinningOptions {
	geometry: BinGeometry;
	/** The static bindings holding each row's bin edges (lower, upper): a cut writes them. */
	edges?: readonly [number, number] | null;
	/**
	 * A per-instance vertex slot for seam flags (bin-remap's SEAM_* and
	 * SIBLING_*), which the renderer's pipeline reads; no buffer there means
	 * no seams. null: no seams.
	 */
	seams?: number | null;
	/** Where the seam fade's value goes: a uniform binding and byte offset. */
	seamFade?: { binding: number; offset: number } | null;
}

/** A morph's `scaled` when nothing is: no binding folds. */
const NO_SCALED: readonly number[] = [];

/**
 * A merge holding the layout on the GPU while its rows travel to their
 * parents' values (see BaseGPURenderer's REBINS). It keeps the latest commit
 * made during it, by reference: a binned renderer's caller must not refill a
 * commit object it handed over in place (guides reuse theirs: they never
 * bin, so never hold).
 */
interface Hold {
	/** The gather from the current result's bins onto the held ones. */
	map: Uint32Array;
	/** Its rows have arrived since its last gather (#landed). */
	landed: boolean;
	/**
	 * A cut not yet written to the morphed channels: its first morphed write
	 * changes their rows to the pieces (`fromHeld`: their start, from the
	 * held rows on screen).
	 */
	cut: { fromHeld: Uint32Array; rowIds: ArrayLike<number> } | null;
	generation: number;
	/**
	 * The latest commit made during the hold, in the new layout: its morph is
	 * the one gathered onto the held rows, and the swap writes it whole. Its
	 * uniforms are held too, as they can describe the layout (a path's grid:
	 * bins per series, series), which must stay the held rows' until the swap.
	 * A commit replaces the one before: it is the whole data version.
	 */
	commit: RendererCommit | null;
}

/**
 * A morphed write: the band axis, each row's band id, the channels, the
 * bindings that land at once and those measured on the value axis (a
 * commit's `morphed`, as #applyMorphed takes it).
 */
type MorphedWrite = [
	bandAxis: 'x' | 'y',
	bandIds: ArrayLike<number>,
	channels: readonly (readonly [number, AllowSharedBufferSource])[],
	land?: readonly number[] | 'all',
	scaled?: readonly number[]
];

/** A staged range's key is binding × this + byte offset: offsets stay under it. */
const RANGE_OFFSETS = 2 ** 32;

/** The kinds of staged call (BaseGPURenderer's staged writes). */
const OP_COMMIT = 1;
const OP_RELEASE = 2;
const OP_LANDED = 3;
const OP_FADE_REST = 4;

/**
 * What a commit gives a channel: rows to upload into the renderer's own
 * buffer, a column already on the GPU to bind where it is (GpuColumn), or
 * null: neither, and a column bound there is let go of.
 */
export type ColumnData = AllowSharedBufferSource | GpuColumn | null;

/**
 * A column of a commit: a binding and the rows for it, skipped when the GPU
 * holds that array (or that column is the one bound). `version` is for an array refilled in place (a double
 * buffer swapped twice within one frame hands back the array the GPU holds,
 * with other values): the column is then also written when its version is
 * not the one written last. Left out, the array alone decides.
 */
export type CommitColumn = readonly [binding: number, data: ColumnData, version?: number];

/**
 * One data version of a mark, as its renderer draws it: the columns, the
 * layout (how its rows follow rebins, how many there are) and the uniforms,
 * which reach the GPU together (BaseGPURenderer.commit).
 */
export interface RendererCommit {
	/** How the rows follow a binned mark's rebins. null: as it is. */
	binning: { source: RebinSource | null; options: BinningOptions } | null;
	/**
	 * The channels that travel from what is drawn to this version (see
	 * MorphedChannels). null: none does, and every column is replaced.
	 */
	morphed: {
		bandAxis: 'x' | 'y';
		bandIds: ArrayLike<number>;
		// A morph has no version: its channels are written whenever they travel.
		channels: readonly (readonly [binding: number, data: AllowSharedBufferSource])[];
		land?: readonly number[] | 'all';
		scaled?: readonly number[];
	} | null;
	/** The columns that are replaced. One the mark does not use is left out. */
	columns: readonly CommitColumn[];
	/**
	 * Per-instance vertex data, by slot (not in the bind group): a facet index for
	 * a renderer that carries it as a vertex attribute. Left out: none.
	 */
	vertex?: readonly (readonly [slot: number, data: AllowSharedBufferSource])[];
	/** The uniforms, each written whole. */
	uniforms: readonly (readonly [binding: number, data: Uint8Array])[];
	/**
	 * The instances drawn. Left out: as they are, for a layer that draws a count
	 * of its own (an axis, a border) rather than one a row.
	 */
	count?: number;
	/**
	 * What the GPU counts this commit's positions on each axis from, where
	 * they were made less it: a time channel's query origin, or a time
	 * scale's GPU origin for a time bin's exact edges
	 * (MarkLifecycleV2.gpuOrigins). Left out: 0. The layer is drawn, placed,
	 * decimated and morphed through params counted from the same.
	 *
	 * A commit whose origins are not the last one's is the same rows written
	 * again: it lands at once, a held layout with it. What is on the GPU
	 * counts from the old origin, and nothing may travel from it. A rebin's
	 * cut writes its pieces' edges less its band axis's.
	 */
	originX?: number;
	originY?: number;
	/**
	 * What the rows are of, for whoever picks one (gpu/Picks): handed back with
	 * a row's number, so a row of a result still drawn is never read from the
	 * next. Any object; left out: none, and the layer cannot be picked from.
	 */
	rows?: unknown;
	/**
	 * The mark's own transition carries this result's rows from the ones on
	 * screen (a path resampled: PathTransition), so the rows are simply
	 * written: no hold, no remap, whatever the rebin source would decide. The
	 * layout is still committed at the source, so the next result is compared
	 * with these rows.
	 */
	resampled?: boolean;
}

/** Whether two byte arrays hold the same bytes. */
function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
	return true;
}

/**
 * One staged call: its kind, a number (a binding, a generation) and a
 * commit. One shape for every kind, so the records are reused from flush to
 * flush.
 */
interface StagedOp {
	kind: number;
	n: number;
	commit: RendererCommit | null;
}

/** A staged partial write (writeBufferAt); `live` while it waits for a flush. */
interface StagedRange {
	live: boolean;
	binding: number;
	offset: number;
	data: AllowSharedBufferSource | null;
	dataOffset: number;
	size: number | undefined;
}

export class BaseGPURenderer {
	// Core properties
	#markType: string;
	#webGPUContext: { getDevice(): GPUDevice };
	#gpuCoordinator: GPUCoordinator;
	#chartContext: ChartContext;

	// Identity & Async Control
	#rendererId: string;
	/** The mark this renderer draws (RendererOptions.markId), for the transition log. */
	#markId: string | undefined;
	#initGeneration = 0;
	#isDestroyed = false;

	// Resource tracking (Exclusive resources only)
	#ownedResources: {
		buffers: Map<number, GPUBuffer>;
		layerControl: LayerRegistrationResult | null;
	} = {
		buffers: new Map(),
		layerControl: null
	};

	// Vertex buffers (separate from bind group storage buffers)
	#vertexBuffers = new Map<number, GPUBuffer>();

	/** Channels that morph between data updates; created on first use. */
	#morphed: MorphedChannels | null = null;
	/** The band axis of the last morphed write — whose scale's clock they adopt. */
	#morphAxis: 'x' | 'y' | null = null;
	/**
	 * A column switch's bindings (holdColumns), each measured on its own axis:
	 * the rows are aligned by index, and there is no band axis.
	 */
	#alignedAxes = new Map<number, 'x' | 'y'>();
	/** The morphed bindings measured on the value axis (a morph's `scaled`). */
	#scaledBindings: readonly number[] = NO_SCALED;

	/** A binned mark's rebin source and this renderer's geometry over bins (a commit's `binning`). */
	#binning: {
		source: RebinSource;
		geometry: BinGeometry;
		edges: readonly [number, number] | null;
		seams: number | null;
		seamFade: { binding: number; offset: number } | null;
	} | null = null;
	/** The origins the last commit applied was made for (RendererCommit.originX, originY): what a new one is compared with. */
	#committedX = 0;
	#committedY = 0;
	/**
	 * The origins of the positions on the GPU: the last written commit's
	 * (#writeRest). A held layout (a rebin's) keeps the ones it was written
	 * at until its swap, and is drawn and placed through them. Its morphed
	 * channels, gathered onto it meanwhile, are on the value axis, which a
	 * hold does not re-base.
	 */
	#originX = 0;
	#originY = 0;
	/** Whether the last written commit said them (a mark's does; a guide's does not). */
	#originsSaid = false;
	/** Its band axis's: what a rebin's cut makes its pieces' edges less (the held layout's). */
	#bandOrigin = 0;
	/** Whether the seams slot holds seams (dropped with their layout). */
	#seamsWritten = false;
	/** The seam fade's clock (created on first use), direction and current value. */
	#fadeClock: TransitionClock | null = null;
	#fadeDir: 'open' | 'close' | null = null;
	#fadeNow = 1;
	/** Numbers fades, so a rest from an earlier one does nothing (#onFadeRest). */
	#fadeGeneration = 0;
	#fadeScratch = new Float32Array(1);
	/** Declared `layerAlpha` uniform slot and its renderer-owned fade clock. */
	#layerAlphaSlot: { binding: number; offset: number } | null = null;
	/** Declared colour scale index slot (options.colorScaleIndex). */
	#colorIndexSlot: { binding: number; offset: number } | null = null;
	/**
	 * A rebin crossfade (#startCrossfade): the rows drawn before the rebin, as
	 * an outgoing set drawn under the live one, fading out after the live one
	 * has faded in. One clock drives both (`t`): the live set's share is `t`,
	 * the outgoing set's crossfadeOut(#fromOut, t). Both are written through
	 * `layerAlpha` (#syncLayerAlphas), times the presence alpha.
	 */
	#outgoing: OutgoingSet | null = null;
	#crossfadeClock: TransitionClock | null = null;
	#crossfadeStiffness = 0;
	#liveFade = 1;
	#outFade = 0;
	#fromOut = 1;
	/** While the layer's draw draws the outgoing set: what instanceCount says. */
	#drawingOutgoing = false;
	/** Whether the commit being applied is at other origins than the last (#applyCommit). */
	#originMovedNow = false;
	/** Buffers an outgoing set copies into, by what they twin: kept for the next crossfade. */
	#twins = new Map<string, GPUBuffer>();
	#alphaScratch = new Float32Array(1);
	/** The layer's presence alpha, eased (fadeLayerTo), written at its slot. */
	#layerAlpha: EasedValue;
	/** The declared `opacity` uniform slot, and its value, eased (easeOpacityTo). */
	#opacitySlot: { binding: number; offset: number } | null = null;
	#opacity: EasedValue;
	/** Whether the mark has given its opacity yet: the first is set, not eased from 1. */
	#opacityGiven = false;
	/** For #writeSlot: one f32, written from, never kept. */
	#slotScratch = new Float32Array(1);
	/** The data version the rebin decision was taken for: one per version. */
	#rebinVersion = -1;
	/** The decision's forward map, for this version's first morphed write. */
	#pendingRemap: Uint32Array | null = null;
	/**
	 * The version's rows are a path's that MOVED (`RebinDecision`'s `moved`):
	 * its first morphed write lands every row. Its store has usually said so
	 * already (a resampled commit goes through `#writeThrough`); this is for a
	 * commit that is not resampled.
	 */
	#landMoved = false;
	/**
	 * What each static slot last uploaded, by reference (the result's own
	 * arrays): the layout on the GPU, which a cut copies into its pieces.
	 */
	#lastStatic = new Map<number, AllowSharedBufferSource>();
	/** A versioned column's version as last written (CommitColumn): a column without one has none. */
	#columnVersion = new Map<number, number>();
	#lastVertex = new Map<number, AllowSharedBufferSource>();
	/** A merge holding the drawn layout (#beginWrite), or null. */
	#hold: Hold | null = null;
	/** Numbers holds, so a landing callback from an earlier one does nothing. */
	#holdGeneration = 0;

	// ===== STAGED WRITES =====
	//
	// A commit is made from the component's effects and reaches the GPU in the
	// frame: `commit` STAGES it (below), and the coordinator calls `flush` at
	// the start of a frame one of this renderer's charts draws. Until then
	// every buffer holds what the last frame drew.
	//
	// What is staged is the calls themselves (commits, releases, a hold's
	// landing, a fade's rest), in the order they were made, and a flush
	// replays them through the `#apply…` methods: the rebin decision, the
	// hold, the writes. Nothing replayed stages again: inside a flush a call
	// applies at once (`#stage` says so).

	/** The staged calls, as records reused from frame to frame (no allocation once warm). */
	#ops: StagedOp[] = [];
	#opCount = 0;
	/**
	 * Staged partial writes (`writeBufferAt`), by binding and offset, applied
	 * after the calls above: a range written beside a whole write of its
	 * buffer survives it. The latest for a place replaces the one before.
	 */
	#ranges = new Map<number, StagedRange>();
	#rangeCount = 0;
	/** Whether the coordinator has been told there is something to flush. */
	#flushRequested = false;
	#flushing = false;
	/** A buffer the bind group binds was replaced: rebuilt at the end of the flush. */
	#bindGroupStale = false;

	// ===== COMMITS =====
	//
	// A mark hands its renderer one commit per data version (`commit`): what
	// belongs together arrives together. A commit skips what the GPU already
	// holds, so it can be made again whole when one prop changes. What the
	// GPU holds is recorded where a write reaches it, never where one is
	// staged or held: a commit replaced before its frame uploaded nothing.

	/** The morphed write last applied to the channels by a commit, or null. */
	#morphOnGpu: NonNullable<RendererCommit['morphed']> | null = null;
	/** The bytes last written to each uniform: copies, so a reused array is never compared with itself. */
	#uniformOnGpu = new Map<number, Uint8Array>();
	/**
	 * Uniforms a partial write has changed since their bytes were kept (a
	 * rung's radius): the copy is then not what the GPU holds, and a commit
	 * writes the uniform whole again, as the mark's own value for those bytes.
	 */
	#uniformPatched = new Set<number>();

	// State management
	#resourcesCreated = $state(false);
	#instanceCount = $state(0);

	// GPU Objects
	#device: GPUDevice | null = null;
	#pipeline: GPURenderPipeline | null = null;
	/** Whether the mark wants multisampling, and the sample count `#pipeline` is for. */
	#msaa: MsaaPreference;
	#sampleCount: number;
	/** Pipelines for other sample counts, made when a chart first needs one. */
	#otherPipelines = new Map<number, GPURenderPipeline>();
	#otherPending = new Set<number>();
	#perDataBindGroup: GPUBindGroup | null = $state(null);
	#perDataLayout: GPUBindGroupLayout | null = null;
	#dataBindingConfig: DataBindingEntry[] | null = null;

	#dummyBuffer: GPUBuffer | null = null;

	#zIndex: number;
	#order: number | undefined;
	#readsChartScales: boolean;
	#space: 'plot' | 'cell';
	#xScaleType: string;
	#yScaleType: string;
	/** The last config passed to `initialize`, so it can be re-run. */
	#initConfig: InitConfig | null = null;
	/**
	 * The scale types the current pipeline was COMPILED against.
	 *
	 * The shader is specialised per scale type — `scaleBand` resolves an id
	 * through the slot table, `scaleLinear` does not — so the pipeline depends
	 * on a value that is not known when a chart starts. A mark whose axis type
	 * is inferred from the table schema registers nothing until that arrives,
	 * and a renderer built inside that window compiled against the `linear`
	 * fallback and stayed there: every row drawn, none discarded, positions
	 * read as numbers instead of resolved as identities. Recorded so it can be
	 * compared and rebuilt rather than assumed to have been right.
	 */
	#builtScaleTypes: { x: string; y: string } | null = null;
	/**
	 * The types the latest compile started with: what `syncScaleTypes`
	 * compares against. `#builtScaleTypes` is only set when a compile finishes,
	 * so while one runs it names the previous pipeline, and a change during the
	 * compile that returns to those types looked like no change: the compile
	 * then finished with the types it read at its start, wrong, and nothing
	 * re-checked.
	 */
	#compilingScaleTypes: { x: string; y: string } | null = null;
	/**
	 * The latest compile failed (initialize threw): the pipeline is the one
	 * before, for other types, and stays until a compile succeeds. Not stale
	 * then (scaleTypesStale), or its chart would wait for a pipeline that is
	 * not coming.
	 */
	#compileFailed = false;

	/**
	 * Bindings whose buffer belongs to another renderer (a label reads its
	 * host's record), each looked up through `get` when this renderer binds,
	 * with what it was last bound to. An array, walked by index at every draw.
	 * `derived`: the buffer is made from what the layer draws, for each draw (a
	 * culled scatter's list of kept rows, which grows with the area drawn): a
	 * new one is bound, and is not new content (a pan image of the layer holds).
	 */
	#external: {
		binding: number;
		get: () => GPUBuffer | undefined;
		bound: GPUBuffer | null;
		derived: boolean;
	}[] = [];

	/**
	 * The channels a commit gave as columns already on the GPU (GpuColumn),
	 * each held while it is here, with the buffer it was last bound as. An
	 * array, walked by index at every draw.
	 */
	#gpuColumns: { binding: number; column: GpuColumn; bound: GPUBuffer | null }[] = [];

	// Placement (gpu/placement.ts): kernels writing the record the draw reads.
	#placement: PlacementConfig | null = null;
	#kernels: KernelState[] = [];
	/** InitConfig.kernels as compiled for the types last built: replaced whole by a recompile. */
	#computeKernels = new Map<string, CompiledKernel>();
	#record: GPUBuffer | null = null;
	/** What the drawn rows are of (RendererCommit.rows), and which of them each is, where a cut made more. */
	#drawnRows: unknown = null;
	#drawnIndex: Uint32Array | null = null;
	/** pickSource's answer, filled in again each time. */
	#pickSource: PickSource | null = null;
	/** The placement registrations, one per chart the renderer draws in. */
	#placementKeys: string[] = [];

	// Facet support: one renderer registered across multiple facet cell charts
	#facetLayerControls: { chartId: string; control: LayerRegistrationResult }[] = [];
	#facetChartIds: string[] = [];
	/**
	 * The redraw list for a mark that is not faceted: just its own chart.
	 *
	 * Held and rewritten in place rather than built per call. The clock asks for
	 * this on every frame it drives, so returning a fresh array made one
	 * allocation per frame per morphing mark — on the animation path, which the
	 * coordinator is otherwise built to keep free of garbage.
	 */
	#ownChartIds: string[] = [''];

	constructor(
		markType: string,
		webGPUContext: { getDevice(): GPUDevice },
		gpuCoordinator: GPUCoordinator,
		chartContext: ChartContext,
		options: RendererOptions = {}
	) {
		this.#markType = markType;
		this.#webGPUContext = webGPUContext;
		this.#gpuCoordinator = gpuCoordinator;
		this.#chartContext = chartContext;
		this.#rendererId = `${markType}-${crypto.randomUUID()}`;
		// A mark that avoids multisampling is compiled for a pass without it;
		// every other for the coordinator's count, as before.
		this.#msaa = msaaPreference(markType);
		const samples = gpuCoordinator.msaaSampleCount ?? 4;
		this.#sampleCount = this.#msaa === 'avoid' ? 1 : samples;
		this.#zIndex = options.zIndex || 0;
		this.#order = options.order;
		this.#readsChartScales = options.readsChartScales ?? true;
		this.#space = options.space ?? 'plot';
		this.#xScaleType = options.xScaleType || 'linear';
		this.#yScaleType = options.yScaleType || 'linear';
		this.#onError = options.onError ?? null;
		this.#onRefused = options.onRefused ?? null;
		this.#layerAlphaSlot = options.layerAlpha ?? null;
		this.#colorIndexSlot = options.colorScaleIndex ?? null;
		this.#opacitySlot = options.opacity ?? null;
		this.#getCommitRest = options.getCommitRest ?? null;
		this.#originsFrom = options.originsFrom ?? null;
		this.#valueScale = options.valueScale ?? null;
		this.#markId = options.markId;
		const eased = {
			loop: gpuCoordinator,
			stiffness: layerFadeTuning.stiffness,
			precision: layerFadeTuning.precision,
			charts: () => this.#chartsToRedraw()
		};
		this.#layerAlpha = new EasedValue(1, {
			...eased,
			// Through the crossfade's share (#syncLayerAlphas): `now` is set.
			write: (_value, settled) => this.#syncLayerAlphas(settled)
		});
		this.#opacity = new EasedValue(1, {
			...eased,
			// A step of a scrubbed value eases however small it is.
			snap: 0,
			write: (value, settled) => this.#writeSlot(this.#opacitySlot, value, settled)
		});
	}

	/**
	 * Moves on anything that changes what the layer draws: a flush of staged
	 * writes, an invalidation, an eased slot's write, a seam fade, an external
	 * buffer swapped at bind time. A pan image of the layer is valid while it
	 * holds (GPUCoordinator, pan-image.ts).
	 */
	#content = 0;
	get contentVersion(): number {
		return this.#content;
	}

	/**
	 * What the positions on the GPU are counted from on each axis, as the
	 * last applied commit said (RendererCommit.originX, originY): the
	 * coordinator draws and places the layer through its scales' params
	 * counted from the same origins. Not said (a guide): its chart's params
	 * as they are. Drawing another renderer's buffers (`originsFrom`): that
	 * one's.
	 */
	get originsSaid(): boolean {
		return this.#originsFrom?.()?.originsSaid ?? this.#originsSaid;
	}
	get originX(): number {
		return this.#originsFrom?.()?.originX ?? this.#originX;
	}
	get originY(): number {
		return this.#originsFrom?.()?.originY ?? this.#originY;
	}

	/** What the layer draws changed; why, counted for a layer that may be shown as an image (a saved log says what made its image stale). */
	#moved(why: string): void {
		this.#content++;
		if (this.imageable) this.#gpuCoordinator?.notePanImage?.(why);
	}

	/**
	 * Whether, while its chart pans, the layer may be shown as an image of
	 * itself moved with the scales (pan-image.ts): the mark says, when its draw
	 * is heavy and depends on the scales only through where things are (dots,
	 * when culled).
	 */
	imageable = false;
	/**
	 * The slices its image may be drawn in across frames, and the draw of one
	 * (whether it drew): 0 and null for a layer drawn into its image whole.
	 */
	imageSlices = 0;
	drawImageSlice: ((pass: GPURenderPassEncoder, slice: number) => boolean) | null = null;

	#onError: ((error: unknown) => void) | null;
	#onRefused: RendererOptions['onRefused'] | null;
	#refused = false;
	/**
	 * Whether the last commit had more rows than a buffer holds: none of it is
	 * on the GPU, and the layer neither draws nor is placed. What reads its
	 * buffers in the frame (a decimator) must not either.
	 */
	get refused(): boolean {
		return this.#refused;
	}
	#getCommitRest: (() => (() => void) | null | undefined) | null;
	#valueScale: (() => ChannelScale | null) | null;
	#originsFrom:
		| (() => {
				readonly originsSaid: boolean;
				readonly originX: number;
				readonly originY: number;
		  } | null)
		| null;

	// ... Getters (resourcesCreated, etc.) ...
	get resourcesCreated(): boolean {
		return this.#resourcesCreated;
	}
	get instanceCount(): number {
		if (this.#drawingOutgoing) return this.#outgoing?.count ?? 0;
		return this.#instanceCount;
	}
	get pipeline(): GPURenderPipeline | null {
		return this.#pipeline;
	}

	/**
	 * This renderer's pipeline for a pass of `sampleCount` samples, as the
	 * coordinator's render plan asks for it. The one made at `initialize` is
	 * for the count the mark wants (#sampleCount); another is made when a
	 * chart first draws the layer at another count, and null is answered
	 * meanwhile: the layer waits, and the plan is rebuilt when it is there.
	 */
	pipelineFor(sampleCount: number): GPURenderPipeline | null {
		if (sampleCount === this.#sampleCount) return this.#pipeline;
		const other = this.#otherPipelines.get(sampleCount);
		if (other) return other;
		void this.#acquireOther(sampleCount);
		return null;
	}

	async #acquireOther(sampleCount: number): Promise<void> {
		const config = this.#initConfig;
		const scaleTypes = this.#builtScaleTypes;
		// Before the first compile there is nothing to make another of: the plan
		// is rebuilt when that one finishes, and asks again.
		if (!config || !scaleTypes || this.#otherPending.has(sampleCount)) return;
		this.#otherPending.add(sampleCount);
		try {
			const result = await this.#gpuCoordinator.acquirePipeline(
				this.#markType,
				scaleTypes,
				config.markShaderCode,
				config.vertexBufferLayout,
				config.dataBindingConfig,
				config.rendererDefinition,
				sampleCount
			);
			if (this.#isDestroyed) return;
			// Compiled again for other scale types meanwhile: the plan asks again
			// for the new.
			if (this.#builtScaleTypes !== scaleTypes) return;
			this.#otherPipelines.set(sampleCount, result.pipeline);
			for (const chartId of this.#chartsToRedraw()) this.#gpuCoordinator.rebuildRenderPlan(chartId);
		} catch (error) {
			this.#onError?.(error);
		} finally {
			this.#otherPending.delete(sampleCount);
		}
	}
	/**
	 * The layout of group(1), the mark's own bindings: for a bind group made
	 * elsewhere to be drawn through this renderer's pipeline (a decimator's
	 * output). The one object for the pipeline's life: `getBindGroupLayout`
	 * on the pipeline would make a new one at every call.
	 */
	get perDataLayout(): GPUBindGroupLayout | null {
		return this.#perDataLayout;
	}
	get perDataBindGroup(): GPUBindGroup | null {
		return this.#perDataBindGroup;
	}

	async initialize(config: InitConfig): Promise<void> {
		if (this.#isDestroyed) return;
		const currentGen = ++this.#initGeneration;

		this.#resourcesCreated = false;

		try {
			const { dataBindingConfig, markShaderCode, vertexBufferLayout, rendererDefinition } = config;

			// 1. Store config for later use in the writes and #rebuildBindGroup
			this.#dataBindingConfig = dataBindingConfig;

			this.#device = this.#webGPUContext.getDevice();
			if (!this.#device) throw new Error('No WebGPU device available');

			const scaleTypes = this.#scaleTypes();
			this.#compilingScaleTypes = scaleTypes;
			const result = await this.#gpuCoordinator.acquirePipeline(
				this.#markType,
				scaleTypes,
				markShaderCode,
				vertexBufferLayout,
				dataBindingConfig,
				rendererDefinition,
				this.#sampleCount
			);

			if (this.#isDestroyed || this.#initGeneration !== currentGen) return;

			const kernels: KernelState[] = [];
			if (config.placement) {
				for (const kernel of config.placement.kernels) {
					const compiled = await this.#gpuCoordinator.acquireComputePipeline(
						`${this.#markType}-place-${kernel.name}`,
						scaleTypes,
						kernel.code,
						kernel.bindings.map(placementLayoutEntry),
						rendererDefinition as never
					);
					kernels.push({
						pipeline: compiled.pipeline,
						layout: compiled.dataLayout,
						bindings: kernel.bindings,
						bindGroup: null,
						bound: kernel.bindings.map(() => null)
					});
				}
				if (this.#isDestroyed || this.#initGeneration !== currentGen) return;
			}
			const computeKernels = new Map<string, CompiledKernel>();
			const compile = (kernel: ComputeKernelConfig) =>
				this.#gpuCoordinator.acquireComputePipeline(
					`${this.#markType}-${kernel.name}`,
					scaleTypes,
					kernel.code,
					kernel.bindings,
					rendererDefinition as never,
					kernel.entryPoint
				);
			for (const kernel of config.kernels ?? []) {
				if (kernel.later) continue;
				const compiled = await compile(kernel);
				computeKernels.set(kernel.name, {
					pipeline: compiled.pipeline,
					layout: compiled.dataLayout
				});
				if (this.#isDestroyed || this.#initGeneration !== currentGen) return;
			}

			this.#pipeline = result.pipeline;
			this.#computeKernels = computeKernels;
			this.#failedKernels.clear();
			// Those for other sample counts were of the scale types before.
			this.#otherPipelines.clear();
			this.#perDataLayout = result.dataLayout;
			this.#initConfig = config;
			this.#builtScaleTypes = scaleTypes;
			this.#compileFailed = false;
			this.#placement = config.placement ?? null;
			this.#kernels = kernels;
			if (this.#placement) this.#ensureRecord(this.#instanceCount);
			this.#resourcesCreated = true;

			// Initial empty bind group
			this.#rebuildBindGroup();

			// Into this compile's map: one for other scale types has a map of its own.
			for (const kernel of config.kernels ?? []) {
				if (!kernel.later) continue;
				compile(kernel).then(
					({ pipeline, dataLayout }) =>
						computeKernels.set(kernel.name, { pipeline, layout: dataLayout }),
					(error) => {
						if (this.#isDestroyed) return;
						if (this.#computeKernels === computeKernels) this.#failedKernels.add(kernel.name);
						console.error(`[fjader] ${kernel.name} did not compile:`, error);
					}
				);
			}

			// The types were read when this compile started; if the chart's moved
			// while it ran, the change that announced them was compared against
			// this compile's types or found no compile to compare against (the
			// first, at mount). Catch up once; syncScaleTypes never rejects.
			const now = this.#scaleTypes();
			if (now.x !== scaleTypes.x || now.y !== scaleTypes.y) void this.syncScaleTypes();
		} catch (error) {
			if (!this.#isDestroyed && this.#initGeneration === currentGen) {
				// Nothing was built for the types this compile read: compare against
				// what was, or a sync back to these types would skip the retry.
				this.#compilingScaleTypes = this.#builtScaleTypes;
				this.#compileFailed = true;
				console.error(`${this.#markType} initialization failed:`, error);
				throw error;
			}
		}
	}

	/**
	 * The specialisation this mark's shader should be compiled for.
	 *
	 * The chart's types win; the constructor's are the fallback for an axis the
	 * chart names none for, which is how ParallelLines pins its own y. Both fall
	 * back to `linear`, and that last step is a GUESS — see #builtScaleTypes for
	 * what it costs — which is why `syncScaleTypes` exists to correct it rather
	 * than the guess being made once and trusted.
	 */
	#scaleTypes(): { x: string; y: string } {
		return {
			x: this.#chartContext.scaleTypes?.x || this.#xScaleType,
			y: this.#chartContext.scaleTypes?.y || this.#yScaleType
		};
	}

	/** The types compiled for, compiling for, and wanted now, and the flags the check reads: for debugCharts. */
	debugScaleTypes(): Record<string, unknown> {
		return {
			built: this.#builtScaleTypes,
			compiling: this.#compilingScaleTypes,
			want: this.#scaleTypes(),
			readsChartScales: this.#readsChartScales,
			compileFailed: this.#compileFailed,
			destroyed: this.#isDestroyed
		};
	}

	/**
	 * Whether the pipeline was compiled for other scale types than the chart's
	 * now: a change of type (the command palette's x scale, linear to log) that
	 * this renderer has not rebuilt for yet. Drawn meanwhile, it would place the
	 * new scale's params by the old type's logic: the coordinator does not draw
	 * the chart while any of its layers says so, and the canvas keeps its last
	 * frame until every one has rebuilt (GPUCoordinator, #gatherCharts).
	 *
	 * Synchronous and stateless: true from the moment the chart's types move,
	 * before `syncScaleTypes` runs, and false once the compile lands. False
	 * with nothing compiled yet (the layer draws nothing anyway), for a layer
	 * that does not read the chart's scales, after a failed compile (no
	 * pipeline is coming: what was built draws, as before), and once
	 * destroyed.
	 *
	 * Reads the chart's types through its context, a reactive read: for
	 * debugCharts and a chart with no scales mapped yet. The frame asks
	 * `scaleTypesStaleFor` with the types it already holds.
	 */
	get scaleTypesStale(): boolean {
		const types = this.#chartContext.scaleTypes;
		return this.scaleTypesStaleFor(types?.x, types?.y);
	}

	/**
	 * `scaleTypesStale` against types the caller names: the coordinator's, read
	 * once per chart from the scales the chart's frame is written from (plain
	 * fields), so each frame's check for each layer is two string compares with
	 * no signal read and no allocation (not #scaleTypes()). An axis with no
	 * type named falls back as the compile does.
	 */
	scaleTypesStaleFor(xType: string | undefined, yType: string | undefined): boolean {
		const built = this.#builtScaleTypes;
		if (!built || !this.#readsChartScales || this.#compileFailed || this.#isDestroyed) return false;
		return built.x !== (xType || this.#xScaleType) || built.y !== (yType || this.#yScaleType);
	}

	/**
	 * Rebuild the pipeline if the chart's scale types have moved away from the
	 * ones it was compiled against. A no-op otherwise, and cheap: two string
	 * comparisons.
	 *
	 * Called whenever the chart's types change. Cases that reach it: an axis
	 * whose type resolved after this renderer was built (a mark that infers its
	 * scale from the table schema; how every guide on a time or band axis
	 * starts), a type changed on purpose (the command palette's x scale), and a
	 * mark joining the chart that MANDATEs a different type. None is drawn
	 * wrong: until the compile lands the chart is not drawn (scaleTypesStale).
	 *
	 * The data survives: `initialize` releases the coordinator's pipeline and
	 * shader references but not the buffers this renderer owns, and rebuilds the
	 * bind group from them. `#resourcesCreated` goes false and back to true,
	 * which re-runs every component effect gated on it, so anything that did
	 * need rewriting is rewritten.
	 *
	 * The chart's render plan caches a pipeline per layer, so it has to be
	 * rebuilt too — otherwise the swap is invisible and the chart keeps drawing
	 * through the old one.
	 *
	 * Never rejects: a failed recompile goes to the `onError` option (the host
	 * records it as it does a failed mount), so a caller may drop the promise.
	 */
	async syncScaleTypes(): Promise<void> {
		const config = this.#initConfig;
		const built = this.#builtScaleTypes;
		const target = this.#compilingScaleTypes ?? built;
		if (!config || !built || !target || this.#isDestroyed) return;

		const want = this.#scaleTypes();
		if (want.x === target.x && want.y === target.y) return;

		try {
			await this.initialize(config);
		} catch (error) {
			this.#onError?.(error);
			return;
		}
		this.#gpuCoordinator.rebuildRenderPlan(this.#chartContext.chartId);
		for (const { chartId } of this.#facetLayerControls) {
			this.#gpuCoordinator.rebuildRenderPlan(chartId);
		}
	}

	// ===== HIGH-LEVEL DATA API =====

	/**
	 * Drop `binding`'s buffer: a channel nothing reads any more (a label layer
	 * that unmounted). Its readers stop drawing when `bufferFor` finds nothing.
	 */
	releaseAttribute(binding: number): void {
		if (!this.#device) return;
		if (this.#stage(OP_RELEASE, binding)) return;
		this.#applyRelease(binding);
	}

	#applyRelease(binding: number): void {
		// Out of a held commit too, or the swap would make the buffer again.
		const hold = this.#hold;
		if (hold?.commit && hold.commit.columns.some((c) => c[0] === binding)) {
			hold.commit = {
				...hold.commit,
				columns: hold.commit.columns.filter((c) => c[0] !== binding)
			};
		}
		this.#lastStatic.delete(binding);
		this.#columnVersion.delete(binding);
		this.#uniformOnGpu.delete(binding);
		this.#uniformPatched.delete(binding);
		if (this.#morphed?.drop(binding)) this.#morphOnGpu = null;
		const buffer = this.#ownedResources.buffers.get(binding);
		if (!buffer) return;
		this.#ownedResources.buffers.delete(binding);
		this.#gpuCoordinator.retire(buffer);
		this.#bindGroupStale = true;
	}

	// ===== STAGING AND THE FLUSH =====

	/**
	 * Keep a call for the flush. False inside a flush: the caller applies it
	 * at once, so nothing a flush replays is put back for the next one.
	 */
	#stage(kind: number, n: number, commit: RendererCommit | null = null): boolean {
		if (this.#flushing) return false;
		this.#push(kind, n, commit);
		this.#requestFlush();
		return true;
	}

	/** Add a call to the staged list, in a record it already has when it can. */
	#push(kind: number, n: number, commit: RendererCommit | null): void {
		let op = this.#ops[this.#opCount];
		if (!op) {
			op = { kind: 0, n: 0, commit: null };
			this.#ops[this.#opCount] = op;
		}
		this.#opCount++;
		op.kind = kind;
		op.n = n;
		op.commit = commit;
	}

	/** Tell the coordinator, once, and wake its loop for this renderer's charts. */
	#requestFlush(): void {
		if (this.#flushRequested) return;
		this.#flushRequested = true;
		this.invalidateLayer();
		this.#gpuCoordinator.stageWrites(this);
	}

	/** The charts whose frame applies this renderer's staged writes: a held array. */
	flushCharts(): readonly string[] {
		return this.#chartsToRedraw();
	}

	/**
	 * Apply what was staged, in the order it was staged, then the partial
	 * writes, then rebuild the bind group if a buffer it binds was replaced: at
	 * once, so the frame that follows draws through it. Called by the
	 * coordinator in a frame, before anything reads this renderer's buffers.
	 */
	flush(): void {
		this.#flushRequested = false;
		if (this.#isDestroyed || !this.#device) {
			this.#clearStaged();
			return;
		}
		this.#flushing = true;
		// Staged writes change what the layer draws (a commit, a release, a landing).
		this.#moved('content:flush');
		try {
			// By index, to the count as it stands at each step: a call applied
			// here never stages a write, but a landing may add its fade's rest
			// (#stageFadeRest), which then runs at the end of this same flush.
			for (let i = 0; i < this.#opCount; i++) {
				const op = this.#ops[i];
				switch (op.kind) {
					case OP_RELEASE:
						this.#applyRelease(op.n);
						break;
					case OP_LANDED:
						this.#landed(op.n);
						break;
					case OP_FADE_REST:
						this.#onFadeRest(op.n);
						break;
					case OP_COMMIT:
						this.#applyCommit(op.commit!);
						break;
				}
			}
			for (const range of this.#ranges.values()) {
				if (!range.live) continue;
				range.live = false;
				const buffer = this.#ownedResources.buffers.get(range.binding);
				if (buffer) {
					this.#device.queue.writeBuffer(
						buffer,
						range.offset,
						range.data as ArrayBufferView<ArrayBuffer>,
						range.dataOffset,
						range.size
					);
					if (this.#uniformOnGpu.has(range.binding)) this.#uniformPatched.add(range.binding);
				}
				range.data = null;
			}
		} finally {
			this.#clearStaged();
			this.#flushing = false;
		}
		if (this.#bindGroupStale) {
			this.#bindGroupStale = false;
			this.#rebuildBindGroup();
		}
	}

	/** Forget the staged calls, and let go of the arrays they held. */
	#clearStaged(): void {
		for (let i = 0; i < this.#opCount; i++) {
			const op = this.#ops[i];
			op.commit = null;
		}
		this.#opCount = 0;
		if (this.#rangeCount > 0) {
			for (const range of this.#ranges.values()) {
				range.live = false;
				range.data = null;
			}
			this.#rangeCount = 0;
		}
	}

	/** Whether a staged commit will make `binding`'s buffer: a whole write of it is waiting. */
	#wholeWriteStaged(binding: number): boolean {
		for (let i = 0; i < this.#opCount; i++) {
			const op = this.#ops[i];
			if (op.kind !== OP_COMMIT) continue;
			const commit = op.commit!;
			for (const [b] of commit.uniforms) if (b === binding) return true;
			for (const [b] of commit.columns) if (b === binding) return true;
		}
		return false;
	}

	// ===== THE COMMIT =====

	/**
	 * One data version, whole: staged as a unit and applied in the frame's
	 * flush in one order (the binning, the channels that travel, the columns,
	 * the uniforms, the count). A commit made before the last one reached a
	 * frame takes its place.
	 *
	 * A column, a morphed write or a uniform the GPU already holds is skipped
	 * (by the arrays' identity; a uniform by its bytes), so the caller hands
	 * over everything each time and only what changed is uploaded.
	 *
	 * The commit is kept by reference until its flush, and a binned renderer's
	 * through a rebin hold: such a caller hands over a new commit object each
	 * time rather than refilling one in place. A guide that never bins may
	 * reuse one (its new arrays and its uniforms' bytes are what is compared).
	 */
	commit(commit: RendererCommit): void {
		if (!this.#device) return;
		if (this.#flushing) {
			this.#applyCommit(commit);
			return;
		}
		for (let i = 0; i < this.#opCount; i++) {
			const op = this.#ops[i];
			if (op.kind !== OP_COMMIT) continue;
			// The one it replaces never reached the GPU. If its rows were to
			// land at once (a catch-up result), so are these: the caller says
			// so once per data version, and has said it.
			const before = op.commit!.morphed;
			if (before?.land === 'all' && commit.morphed && commit.morphed.land === undefined) {
				commit = { ...commit, morphed: { ...commit.morphed, land: 'all' } };
			}
			op.commit = commit;
			this.#requestFlush();
			return;
		}
		this.#stage(OP_COMMIT, 0, commit);
	}

	/**
	 * The transition log's record of a commit applied at other origins than
	 * the last one (`origin`): when a mark's result counted from a new origin
	 * reaches the screen, landing at once. `detail` names each axis that moved
	 * (`x 0→4096`) and `forced` when a travelling morph was made to land. A
	 * path's store ends its own transition on a new origin and commits here,
	 * so paths are recorded too. The first commit at an origin other than 0
	 * is recorded as from 0. Only while the log is observed.
	 */
	#noteOrigin(originX: number, originY: number, forced: boolean): void {
		const moved: string[] = [];
		if (originX !== this.#committedX) moved.push(`x ${this.#committedX}→${originX}`);
		if (originY !== this.#committedY) moved.push(`y ${this.#committedY}→${originY}`);
		if (forced) moved.push('forced');
		noteTransition(
			'origin',
			true,
			() => this.#chartsToRedraw(),
			this.#rendererId,
			moved.join(' '),
			this.#markId
		);
	}

	#applyCommit(commit: RendererCommit): void {
		const tooMany = this.#tooMany(commit);
		if (tooMany) {
			this.#refuse(tooMany);
			return;
		}
		const wasRefused = this.#refused;
		if (wasRefused) {
			this.#refused = false;
			this.#onRefused?.(null);
		}
		// Positions counted from another origin than the last commit's land at
		// once. Keep it: a plain (unscaled) resolve mixes values, which would
		// then mix offsets from two origins; only a value-axis channel resolved
		// through each side's own params (fromP, toP) could travel across one.
		const originX = commit.originX ?? 0;
		const originY = commit.originY ?? 0;
		const originMoved = originX !== this.#committedX || originY !== this.#committedY;
		// After a commit that was refused, too: what is on the GPU is older than
		// it, and nothing may travel from there.
		this.#originMovedNow = originMoved || wasRefused;
		// An outgoing set counts from the old origins, which this frame's
		// immediates no longer say: it ends.
		if (this.#originMovedNow && this.#outgoing) this.#endCrossfade();
		if (this.#originMovedNow) {
			const forced = !!commit.morphed && commit.morphed.land !== 'all';
			if (originMoved && transitionsObserved()) this.#noteOrigin(originX, originY, forced);
			this.#committedX = originX;
			this.#committedY = originY;
			if (forced) commit = { ...commit, morphed: { ...commit.morphed!, land: 'all' } };
		}
		if (commit.binning) this.#applyBinning(commit.binning.source, commit.binning.options);
		// The rebin decision, once for the commit: a hold starts, goes on or ends.
		if (commit.resampled) this.#writeThrough();
		else this.#beginWrite();
		this.#originMovedNow = false;

		const morphed = commit.morphed;
		if (!morphed) {
			// Nothing to gather onto the held rows: the hold ends, and this commit
			// is the new state.
			if (this.#hold) this.#endHoldNow();
			this.#morphOnGpu = null;
		} else if (this.#hold ? !this.#holdsMorph(morphed) : !this.#isMorphOnGpu(morphed)) {
			this.#applyMorphed(
				morphed.bandAxis,
				morphed.bandIds,
				morphed.channels,
				morphed.land,
				morphed.scaled ?? NO_SCALED
			);
			// Held (gathered onto the layout drawn), it is not what the GPU has.
			this.#morphOnGpu = this.#hold ? null : morphed;
		}
		// Holding: the rest waits for the swap, and the GPU keeps the held
		// layout, which is what the records below say it has.
		if (this.#hold) {
			this.#hold.commit = commit;
			return;
		}
		this.#writeRest(commit);
		this.#notifyCommitRest(Boolean(morphed));
	}

	/** How many rows `commit` has and the most this layer can draw, where it has more; else null. */
	#tooMany(commit: RendererCommit): { rows: number; most: number } | null {
		const device = this.#device;
		if (!device) return null;
		let bytes = 0;
		for (const [, given] of commit.columns) {
			if (given !== null && !isGpuColumn(given)) bytes = Math.max(bytes, given.byteLength);
		}
		for (const [, data] of commit.morphed?.channels ?? []) bytes = Math.max(bytes, data.byteLength);
		for (const [, data] of commit.vertex ?? []) bytes = Math.max(bytes, data.byteLength);
		const rows = commit.count ?? bytes / 4;
		if (rows === 0) return null;
		let most = maxStorageRows(device);
		if (bytes > maxStorageBytes(device))
			most = Math.min(most, maxStorageRows(device, bytes / rows));
		const placement = this.#placement;
		if (placement) {
			most = Math.min(most, maxPlacedRows(device, placement.recordStride, PLACEMENT_WORKGROUP));
		}
		return rows > most ? { rows, most } : null;
	}

	/** Draw nothing, and say so: never the first rows that fit, which would look like all of them. */
	#refuse(tooMany: { rows: number; most: number }): void {
		if (this.#hold) this.#releaseHold();
		if (this.#outgoing) this.#endCrossfade();
		this.#morphOnGpu = null;
		this.#drawnRows = null;
		this.#refused = true;
		if (this.#instanceCount !== 0) this.#setCountNow(0);
		this.invalidateLayer();
		this.#onRefused?.(tooMany);
	}

	/**
	 * Signal commit rest once the commit is on the GPU and no morph is still
	 * travelling. When a morph is active on a band axis (and no rebin hold owns
	 * `whenLanding`), defer until the morphed channels land.
	 */
	#notifyCommitRest(hasMorphed: boolean): void {
		if (!this.#getCommitRest || this.#isDestroyed || this.#hold) return;
		const callback = untrack(this.#getCommitRest);
		if (!callback) return;
		if (hasMorphed && this.#morphed) {
			this.#morphed.whenLanding(() => {
				if (this.#isDestroyed || this.#hold) return;
				queueMicrotask(() => {
					if (!this.#isDestroyed && this.#getCommitRest) {
						untrack(this.#getCommitRest)?.();
					}
				});
			});
			return;
		}
		callback();
	}

	/**
	 * A commit's columns, vertex data, uniforms and count, each skipped when
	 * the GPU holds it already (a column by its array and version, a uniform by
	 * its bytes, a vertex slot by its array).
	 */
	#writeRest(commit: RendererCommit): void {
		// Its positions are what the GPU draws from now: their origins with them.
		this.#originX = commit.originX ?? 0;
		this.#originY = commit.originY ?? 0;
		this.#originsSaid = commit.originX !== undefined || commit.originY !== undefined;
		this.#drawnRows = commit.rows ?? null;
		this.#drawnIndex = null;
		this.#bandOrigin = commit.morphed?.bandAxis === 'y' ? this.#originY : this.#originX;
		for (const column of commit.columns) {
			const binding = column[0];
			const given = column[1];
			const version = column[2];
			if (given === null) {
				this.#bindColumn(binding, null);
				continue;
			}
			if (isGpuColumn(given)) {
				this.#bindColumn(binding, given);
				continue;
			}
			const data: AllowSharedBufferSource = given;
			// An array again where a column was bound: the binding is the
			// renderer's own buffer, which holds what was last written to it.
			this.#bindColumn(binding, null);
			if (
				this.#lastStatic.get(binding) !== data ||
				(version !== undefined && this.#columnVersion.get(binding) !== version)
			) {
				this.#writeAttributeNow(binding, data);
			}
			if (version === undefined) this.#columnVersion.delete(binding);
			else this.#columnVersion.set(binding, version);
		}
		// By the array, as a column: a commit for another style does not upload
		// the facet index again.
		if (commit.vertex) {
			for (const [slot, data] of commit.vertex) {
				if (this.#lastVertex.get(slot) !== data) this.#writeVertexNow(slot, data);
			}
		}
		for (const [binding, data] of commit.uniforms) {
			const onGpu = this.#uniformOnGpu.get(binding);
			if (!onGpu || this.#uniformPatched.has(binding) || !sameBytes(onGpu, data)) {
				this.#applyUniform(binding, data);
			}
		}
		const count = commit.count;
		if (count !== undefined && count !== this.#instanceCount) this.#setCountNow(count);
	}

	/**
	 * `binding` is `column`, bound where it is and held from now on; the one
	 * bound there before is let go of. null: none is, and the binding is the
	 * renderer's own buffer again. A column its store has let go of cannot be
	 * held: what is bound stays.
	 */
	#bindColumn(binding: number, column: GpuColumn | null): void {
		const columns = this.#gpuColumns;
		let at = -1;
		for (let i = 0; i < columns.length; i++) if (columns[i].binding === binding) at = i;
		const before = at >= 0 ? columns[at].column : null;
		if (before === column) return;
		if (column && !column.hold()) return;
		if (column) {
			if (at >= 0) {
				columns[at].column = column;
				columns[at].bound = null;
			} else columns.push({ binding, column, bound: null });
			// A channel that morphed and is a column now gives its buffers back.
			if (this.#morphed?.drop(binding)) this.#morphOnGpu = null;
		} else columns.splice(at, 1);
		before?.release();
		// What reads the channel (a decimator) reads other rows now.
		this.#attributeVersion++;
		this.#bindGroupStale = true;
		this.#moved('content:column');
	}

	/**
	 * Bind `binding` to `column` (or to the renderer's own buffer: null)
	 * outside a commit, as a commit's column would: for what changes a
	 * channel's column with no new data version (a column switch landing on
	 * the column it travelled to).
	 */
	bindColumn(binding: number, column: GpuColumn | null): void {
		if (!this.#device || this.#isDestroyed) return;
		this.#bindColumn(binding, column);
		this.#requestFlush();
	}

	/** The column a commit bound to `binding`, or null: the renderer's own buffer is. */
	gpuColumn(binding: number): GpuColumn | null {
		const columns = this.#gpuColumns;
		for (let i = 0; i < columns.length; i++) {
			if (columns[i].binding === binding) return columns[i].column;
		}
		return null;
	}

	/**
	 * Whether a binding's buffer is not this renderer's to keep in step (a
	 * column on the GPU, another renderer's buffer): its draw then asks
	 * `syncExternal` first.
	 */
	get bindsElsewhere(): boolean {
		return this.#gpuColumns.length > 0 || this.#external.length > 0;
	}

	/**
	 * Moves when the rows of a column bound here change under its buffer:
	 * with `attributeVersion`, what a reader that
	 * caches what it derived from the channels goes by. A sum, read in the frame.
	 */
	get columnContentVersion(): number {
		let sum = 0;
		const columns = this.#gpuColumns;
		for (let i = 0; i < columns.length; i++) sum += columns[i].column.contentVersion ?? 0;
		return sum;
	}

	/**
	 * A resampled commit's place in the rebin bookkeeping: this version is
	 * decided (nothing is to ask), any hold ends, no map waits for the morphed
	 * write, and the source is told these rows are the ones committed. The
	 * source is asked first, without holding, since asking is what makes it
	 * read the result's side that `commitLayout` then commits.
	 */
	#writeThrough(): void {
		const binning = this.#binning;
		if (!binning) return;
		this.#rebinVersion = untrack(this.#readVersion);
		if (this.#hold) this.#releaseHold();
		this.#take(false);
		this.#pendingRemap = null;
		// The commit says how its rows land.
		this.#landMoved = false;
		this.#commit();
	}

	/**
	 * Apply a commit now, as a flush would: for a mark's store, which decides
	 * in its own flush when its renderer's rows are written (a transition's
	 * old side is read the frame before); and for a renderer's `ready`, whose
	 * buffers another writer then fills in place (a scale block, ticks patched
	 * with writeBufferAt): staged, a later commit would replace it before it
	 * reached the GPU. From a frame's flush or outside a frame, never while one
	 * is encoded; anything this renderer has staged is applied first, in order.
	 */
	applyCommit(commit: RendererCommit): void {
		if (!this.#device || this.#isDestroyed) return;
		// Pushed, not staged: the coordinator is not asked for a flush this
		// call is about to do itself.
		this.#push(OP_COMMIT, 0, commit);
		this.flush();
	}

	/**
	 * Whether `morphed` is the write the channels last took: the same arrays,
	 * on the same bindings and axis. A binding written plain since (a column,
	 * a hold's release) is not in `#morphOnGpu` any more.
	 */
	#isMorphOnGpu(morphed: NonNullable<RendererCommit['morphed']>): boolean {
		const on = this.#morphOnGpu;
		if (!on || on.bandAxis !== morphed.bandAxis || on.bandIds !== morphed.bandIds) return false;
		if (on.channels.length !== morphed.channels.length) return false;
		for (let i = 0; i < on.channels.length; i++) {
			if (on.channels[i][0] !== morphed.channels[i][0]) return false;
			if (on.channels[i][1] !== morphed.channels[i][1]) return false;
		}
		return true;
	}

	/**
	 * Whether a hold already has this morph: the band axis, the band ids and
	 * every channel's array the same as the write it gathered. A commit of the
	 * same data version again (its labels painted a frame later, a style) is
	 * then not gathered again, which would reset the hold's landing and start
	 * its ride over; the commit is still kept for the swap.
	 */
	#holdsMorph(morphed: NonNullable<RendererCommit['morphed']>): boolean {
		const held = this.#hold?.commit?.morphed;
		if (!held || held.bandAxis !== morphed.bandAxis || held.bandIds !== morphed.bandIds) {
			return false;
		}
		const channels = held.channels;
		if (channels.length !== morphed.channels.length) return false;
		for (let i = 0; i < channels.length; i++) {
			if (channels[i][0] !== morphed.channels[i][0]) return false;
			if (channels[i][1] !== morphed.channels[i][1]) return false;
		}
		return true;
	}

	/** Keep a copy of what a uniform now holds: a commit compares its bytes with it. */
	#rememberUniform(binding: number, data: AllowSharedBufferSource): void {
		const bytes = ArrayBuffer.isView(data)
			? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
			: new Uint8Array(data);
		let kept = this.#uniformOnGpu.get(binding);
		if (!kept || kept.length !== bytes.length) {
			kept = new Uint8Array(bytes.length);
			this.#uniformOnGpu.set(binding, kept);
		}
		kept.set(bytes);
		this.#uniformPatched.delete(binding);
	}

	#attributeVersion = 0;

	/**
	 * Changes whenever an attribute's contents on the GPU do. A buffer is
	 * overwritten in place when the new rows fit, so a reader that caches what
	 * it derived from the buffers (the M4 decimator) cannot go by their
	 * identity. Counts static attributes only: with a morphing channel a
	 * buffer changes every frame it resolves, with no write (`morphs`).
	 */
	get attributeVersion(): number {
		return this.#attributeVersion;
	}

	/** Whether any channel is resolved on the GPU: its buffer changes without a write. */
	get morphs(): boolean {
		return this.#morphed !== null;
	}

	/** A column's upload, whatever a hold defers: what the GPU holds for `binding`. */
	#writeAttributeNow(binding: number, data: AllowSharedBufferSource): void {
		if (!this.#device) return;
		this.#lastStatic.set(binding, data);
		this.#attributeVersion++;

		// A channel that morphed and does not any more gives its buffers back, and
		// the binding needs rebinding to the static buffer allocated below.
		if (this.#morphed?.drop(binding)) {
			this.#bindGroupStale = true;
			this.#morphOnGpu = null;
		}

		let buffer = this.#ownedResources.buffers.get(binding);
		const requiredSize = data.byteLength;

		// 1. Create or Resize if needed
		if (!buffer || buffer.size < requiredSize) {
			// Retired, not destroyed: until this frame is submitted, something
			// that binds it may still read the rows the last frame drew.
			if (buffer) this.#gpuCoordinator.retire(buffer);

			buffer = this.#device.createBuffer({
				size: grownBytes(requiredSize, this.#device),
				// COPY_SRC: a rebin crossfade copies the rows drawn (#takeOutgoing).
				usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
				label: `${this.#markType}-binding-${binding}`
			});

			this.#ownedResources.buffers.set(binding, buffer);

			// Buffer reference changed -> Rebuild BindGroup
			this.#bindGroupStale = true;
		}

		// 2. Write Data (Fine-grained: only touches this buffer)
		this.#device.queue.writeBuffer(buffer, 0, data as ArrayBufferView<ArrayBuffer>);

		// 3. Trigger Render
		this.invalidateLayer();
	}

	/**
	 * Charts to redraw while this mark's own clock runs.
	 *
	 * Asked per frame rather than captured, because the answer changes: a facet
	 * grid registers its cells after the mark's first data has landed. Both
	 * branches return a held array, so asking costs one comparison and no
	 * allocation.
	 */
	#chartsToRedraw(): string[] {
		if (this.#facetChartIds.length > 0) return this.#facetChartIds;
		const chartId = this.#chartContext.chartId;
		if (this.#ownChartIds[0] !== chartId) this.#ownChartIds[0] = chartId;
		return this.#ownChartIds;
	}

	/**
	 * Write one data update's morphing channels together.
	 *
	 * `bandIds` are the category of each row, on `bandAxis`: they are how a
	 * row set that is not the one being animated gets noticed and snapped, and
	 * the band axis's scale is whose clock these channels adopt. `land`: the
	 * bindings that land at once rather than travel (see MorphedChannels.write).
	 * `scaled`: the bindings whose values are measured on the value axis (the
	 * one that is not `bandAxis`): they resolve in pixel space under that
	 * scale, so they glide linearly on screen even while the scale moves. Not a
	 * band id or an Other share. See MorphedChannels for the fold, the snap
	 * and the clock.
	 */
	#applyMorphed(
		bandAxis: 'x' | 'y',
		bandIds: ArrayLike<number>,
		channels: readonly (readonly [number, AllowSharedBufferSource])[],
		land: readonly number[] | 'all' | undefined,
		scaled: readonly number[]
	): void {
		if (!this.#device) return;
		if (this.#hold) {
			if (this.#gatherInto(bandAxis, bandIds, channels, land, scaled)) return;
			// A channel the held rows do not have: the new layout goes up now,
			// from the commit being applied.
			this.#endHoldNow();
		}
		// A rebin's map from the rows on screen to these (MorphedChannels.write):
		// the first morphed write of the version takes it, later ones are aligned.
		const remap = this.#pendingRemap;
		this.#pendingRemap = null;
		// A path's moved rows: the version's first morphed write lands them all.
		if (this.#landMoved) {
			this.#landMoved = false;
			land = 'all';
		}

		if (!MorphedChannels.supported) {
			if (!warnedMorphUnsupported) {
				warnedMorphUnsupported = true;
				console.warn(
					'[Fjader] WGSL immediates are not available, so values will not animate between updates.'
				);
			}
			for (const [binding, data] of channels) this.#writeAttributeNow(binding, data);
			return;
		}

		this.#ensureMorphed();
		this.#scaledBindings = scaled;

		// A binding that was static until now gives up its buffer; the morphed
		// channel's resolved buffer takes its place in the bind group.
		let rebind = false;
		for (const [binding] of channels) {
			this.#lastStatic.delete(binding);
			const stale = this.#ownedResources.buffers.get(binding);
			if (stale) {
				this.#gpuCoordinator.retire(stale);
				this.#ownedResources.buffers.delete(binding);
				rebind = true;
			}
		}

		this.#morphAxis = bandAxis;
		if (this.#morphed.write(bandIds, channels, land, remap) || rebind) this.#bindGroupStale = true;
		this.invalidateLayer();
	}

	/** The morph, made on its first use. */
	#ensureMorphed(): MorphedChannels {
		return (this.#morphed ??= new MorphedChannels({
			device: this.#device!,
			host: this.#gpuCoordinator,
			label: this.#rendererId,
			// Runs on every frame a mark encodes, so no template strings. A
			// column switch (no band axis) runs on the clock it was given
			// (columnClock), else on the morph's own.
			clockHost: () => {
				const axis = this.#morphAxis;
				if (axis === null) return this.#columnClock;
				const scale =
					axis === 'x'
						? this.#chartContext.xScaleState
						: axis === 'y'
							? this.#chartContext.yScaleState
							: null;
				const slots = (scale as { slots?: Partial<ClockHost> } | null)?.slots;
				return slots?.clock && slots.startTransition ? (slots as ClockHost) : null;
			},
			affectedCharts: () => this.#chartsToRedraw(),
			// The value axis's scale, for the bindings measured on it; a column
			// switch's, each binding's own axis. Runs on every encode: an array
			// scan of two, no allocation.
			scaleFor: (binding) => {
				const axis = this.#measuredAxis(binding);
				if (this.#valueScale && axis !== null && !this.#alignedAxes.get(binding)) {
					return this.#valueScale();
				}
				const scale =
					axis === 'x'
						? this.#chartContext.xScaleState
						: axis === 'y'
							? this.#chartContext.yScaleState
							: null;
				return (scale as ChannelScale | null) ?? null;
			},
			// What the binding's values are counted from: its axis's commit origin.
			originOf: (binding) => {
				if (!this.originsSaid) {
					const axis = this.#measuredAxis(binding);
					const scale =
						axis === 'x'
							? this.#chartContext.xScaleState
							: axis === 'y'
								? this.#chartContext.yScaleState
								: null;
					return (scale as ChannelScale | null)?.gpuOriginNow ?? 0;
				}
				return this.#measuredAxis(binding) === 'y' ? this.originY : this.originX;
			}
		}));
	}

	/**
	 * The axis a morphed binding's values are measured on: a column switch's
	 * own axis, else the value axis (the one across the band axis) for the
	 * bindings measured on it. Null: not measured on a scale. Runs on every
	 * encode: an array scan of two, no allocation.
	 */
	#measuredAxis(binding: number): 'x' | 'y' | null {
		const own = this.#alignedAxes.get(binding);
		if (own) return own;
		if (!this.#scaledBindings.includes(binding)) return null;
		const axis = this.#morphAxis;
		return axis === 'x' ? 'y' : axis === 'y' ? 'x' : null;
	}

	/**
	 * A column switch begins: a binding drawn from a table's column (a
	 * scatter's x or y) switches to another column of the same table, the rows
	 * aligned by index. Each binding's rows start where they are drawn and are
	 * held there (MorphedChannels.holdCopied) until `releaseColumns`; each is
	 * measured on its own axis, on the morph's own clock. While they morph the
	 * bindings bind the morph's resolved buffers: a shared column bound to them
	 * (setExternalBinding) is the caller's to clear. False, and nothing held,
	 * where morphing is unsupported.
	 */
	holdColumns(count: number, entries: readonly (CopiedFrom & { axis?: 'x' | 'y' })[]): boolean {
		if (!this.#device || !MorphedChannels.supported) return false;
		const morphed = this.#ensureMorphed();
		this.#morphAxis = null;
		for (let i = 0; i < entries.length; i++) {
			const binding = entries[i].binding;
			const axis = entries[i].axis;
			// None: a plain mix (a radius, an alpha), on no scale.
			if (axis) this.#alignedAxes.set(binding, axis);
			else this.#alignedAxes.delete(binding);
			this.#lastStatic.delete(binding);
			const stale = this.#ownedResources.buffers.get(binding);
			if (stale) {
				this.#gpuCoordinator.retire(stale);
				this.#ownedResources.buffers.delete(binding);
			}
		}
		morphed.holdCopied(count, entries);
		// Bound to the resolved buffers from now: rebuilt in the frame.
		this.#bindGroupStale = true;
		this.#requestFlush();
		this.invalidateLayer();
		return true;
	}

	/** The clock a column morph adopts (columnClock); null: its own. */
	#columnClock: ClockHost | null = null;

	/**
	 * The clock the next column morph (holdColumns) runs on: an entity clock
	 * shared by the marks of the chart drawn by the same entities, so they
	 * travel and land together. null: the morph's own. Read on every encode.
	 */
	columnClock(host: ClockHost | null): void {
		this.#columnClock = host;
	}

	/** The new columns are on the GPU: the held rows travel to them (MorphedChannels.releaseCopied). */
	releaseColumns(entries: readonly (readonly [binding: number, to: GPUBuffer])[]): void {
		if (!this.#morphed) return;
		this.#morphed.releaseCopied(entries);
		this.invalidateLayer();
	}

	/** Called once, from a frame's encode, when the morph has landed (MorphedChannels.whenLanding). */
	whenMorphLands(fn: (() => void) | null): void {
		this.#morphed?.whenLanding(fn);
	}

	/**
	 * A column switch's binding stops morphing (it landed): its buffers are
	 * retired, and the binding binds what the caller binds to it next.
	 */
	dropColumnMorph(binding: number): void {
		this.#alignedAxes.delete(binding);
		if (this.#morphed?.drop(binding)) {
			this.#bindGroupStale = true;
			this.#requestFlush();
			this.invalidateLayer();
		}
	}

	/** A morphing binding's resolved buffer as a column to bind and watch, or null (MorphedChannels.resolvedColumn). */
	resolvedColumn(binding: number): ResolvedColumn | null {
		return this.#morphed?.resolvedColumn(binding) ?? null;
	}

	/** A uniform's write, whole. */
	#applyUniform(binding: number, data: AllowSharedBufferSource): void {
		if (!this.#device) return;

		let buffer = this.#ownedResources.buffers.get(binding);

		// Uniforms rarely resize, but logic is same for consistency
		if (!buffer || buffer.size < data.byteLength) {
			if (buffer) this.#gpuCoordinator.retire(buffer);

			buffer = this.#device.createBuffer({
				size: data.byteLength,
				usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
				label: `${this.#markType}-uniform-${binding}`
			});
			this.#ownedResources.buffers.set(binding, buffer);
			this.#bindGroupStale = true;
		}

		this.#device.queue.writeBuffer(buffer, 0, data as ArrayBufferView<ArrayBuffer>);
		this.#rememberUniform(binding, data);
		// The mark rewrote its uniform whole: a seam fade's value goes back on top.
		if (this.#seamsWritten && this.#binning?.seamFade?.binding === binding) {
			this.#setFade(this.#fadeNow);
		}
		// Same for an active layer presence/handoff alpha, and an opacity, below 1.
		// The value drawn is presence times a crossfade's share: either below 1.
		if (this.#layerAlphaSlot?.binding === binding && this.#layerAlpha.now * this.#liveFade !== 1) {
			this.#syncLayerAlphas(false);
		}
		if (this.#opacitySlot?.binding === binding && this.#opacity.now !== 1) {
			this.#writeSlot(this.#opacitySlot, this.#opacity.now, false);
		}

		this.invalidateLayer();
	}

	/**
	 * Write `data` into part of `binding`'s buffer, from byte `offset`: one
	 * field of a uniform (a radius an LOD rung animates), one axis's region of
	 * a table. For a writer other than the component that writes the whole
	 * buffer, so that it does not hold the buffer itself: a buffer is replaced
	 * when its contents outgrow it, and a held one would then be the old one.
	 *
	 * `dataOffset` and `size` are in elements of `data` when it is a typed
	 * array, as for `queue.writeBuffer`. A write of that moment: a later whole
	 * write of the binding carries its own value for those bytes.
	 *
	 * Staged like every write, and applied after the whole writes of the same
	 * flush, so it survives one staged beside it. `data` is kept by reference
	 * until then: a caller that reuses one array for a place writes its latest
	 * value, which is what the latest call for that place means anyway. False,
	 * and nothing kept, when the binding has no buffer and no whole write of it
	 * is waiting: the whole write that makes it will bring the bytes.
	 */
	writeBufferAt(
		binding: number,
		offset: number,
		data: AllowSharedBufferSource,
		dataOffset = 0,
		size?: number
	): boolean {
		if (!this.#device) return false;
		if (!this.#ownedResources.buffers.has(binding) && !this.#wholeWriteStaged(binding))
			return false;
		// One record per place, found by a number: nothing allocated per call
		// for a writer that writes every frame (a rung's radius).
		const key = binding * RANGE_OFFSETS + offset;
		let range = this.#ranges.get(key);
		if (!range) {
			range = { live: false, binding, offset, data: null, dataOffset: 0, size: undefined };
			this.#ranges.set(key, range);
		}
		if (!range.live) this.#rangeCount++;
		range.live = true;
		range.data = data;
		range.dataOffset = dataOffset;
		range.size = size;
		this.#requestFlush();
		return true;
	}

	/**
	 * A vertex buffer slot's upload (not part of the bind group): per-instance
	 * data like facet indices, read with stepMode 'instance' rather than from
	 * a storage buffer.
	 */
	#writeVertexNow(slot: number, data: AllowSharedBufferSource): void {
		if (!this.#device) return;
		// A cut's seams are its own, not data a later cut copies.
		if (slot !== this.#binning?.seams) this.#lastVertex.set(slot, data);

		let buffer = this.#vertexBuffers.get(slot);
		const requiredSize = data.byteLength;

		if (!buffer || buffer.size < requiredSize) {
			if (buffer) this.#gpuCoordinator.retire(buffer);

			buffer = this.#device.createBuffer({
				size: grownBytes(requiredSize, this.#device),
				// STORAGE too: a placement kernel reads seams and facet indices as
				// storage, having no vertex input.
				usage:
					GPUBufferUsage.VERTEX |
					GPUBufferUsage.STORAGE |
					GPUBufferUsage.COPY_DST |
					GPUBufferUsage.COPY_SRC,
				label: `${this.#markType}-vertex-slot-${slot}`
			});

			this.#vertexBuffers.set(slot, buffer);
		}

		this.#device.queue.writeBuffer(buffer, 0, data as ArrayBufferView<ArrayBuffer>);
		this.invalidateLayer();
	}

	/**
	 * For debugging (GPUCoordinator.debugCharts): per vertex slot, the rows last
	 * uploaded and their distinct values, the first twelve (a facet index's
	 * ids, which a cell's draw compares with its frame uniform).
	 */
	debugVertexSlots(): Array<{ slot: number; rows: number; values: number[] }> {
		const out: Array<{ slot: number; rows: number; values: number[] }> = [];
		for (const [slot, data] of this.#lastVertex) {
			const view = ArrayBuffer.isView(data)
				? new Float32Array(data.buffer, data.byteOffset, data.byteLength >> 2)
				: new Float32Array(data as ArrayBuffer);
			const values = new Set<number>();
			for (let i = 0; i < view.length && values.size < 12; i++) values.add(view[i]);
			out.push({ slot, rows: view.length, values: [...values] });
		}
		return out;
	}

	/**
	 * Get a vertex buffer by slot index (for use in draw callbacks).
	 */
	getVertexBuffer(slot: number): GPUBuffer | undefined {
		return this.#vertexBuffers.get(slot);
	}

	/**
	 * Get a storage/uniform buffer by binding index.
	 * Used by compute passes (e.g. M4 decimation) to read from
	 * renderer data buffers or include markConstants in alternate bind groups.
	 */
	getBuffer(binding: number): GPUBuffer | undefined {
		// In this order: a morph's resolved buffer while one runs, a column a
		// commit bound, the renderer's own. (A running transition's samples
		// are bound over all three by its store: setExternalBinding.)
		const morphed = this.#morphed?.resolved(binding);
		if (morphed) return morphed;
		const columns = this.#gpuColumns;
		for (let i = 0; i < columns.length; i++) {
			if (columns[i].binding === binding) return columns[i].column.buffer ?? undefined;
		}
		return this.#ownedResources.buffers.get(binding);
	}

	/**
	 * The buffer `binding` reads right now: what anything binding this
	 * renderer's data should bind (the record, for a label), looked up when it
	 * binds rather than kept. "Right now", not "owned": the morph's resolved
	 * buffer while one runs, and later perhaps a buffer shared across marks.
	 * A consumer compares it with the one it last bound and rebinds when it
	 * differs, at the moment it is about to draw or dispatch, so it never binds
	 * a buffer that has been reallocated or destroyed.
	 */
	bufferFor(binding: number): GPUBuffer | undefined {
		return this.getBuffer(binding);
	}

	/**
	 * Bind `binding` to another renderer's buffer, looked up through `get`
	 * (that renderer's `bufferFor`). See `syncExternal`.
	 */
	setExternalBinding(binding: number, get: () => GPUBuffer | undefined, derived = false): void {
		this.#external = this.#external.filter((e) => e.binding !== binding);
		this.#external.push({ binding, get, bound: null, derived });
		// Rebuilt in the frame, as after any write that replaces a buffer.
		this.#bindGroupStale = true;
		this.#requestFlush();
	}

	/**
	 * `binding` is this renderer's own buffer again: what was bound from
	 * elsewhere (setExternalBinding) is let go. Nothing if there was none.
	 */
	clearExternalBinding(binding: number): void {
		const kept = this.#external.filter((e) => e.binding !== binding);
		if (kept.length === this.#external.length) return;
		this.#external = kept;
		this.#bindGroupStale = true;
		this.#requestFlush();
	}

	/**
	 * Before drawing with external bindings or columns on the GPU
	 * (`bindsElsewhere`): whether every one has a buffer,
	 * after rebinding to whatever each reads now. Rebuilt at once, here, when
	 * one changed: the owner may have grown or replaced it this frame, and a
	 * bind group holding the old one would bind a destroyed buffer, which fails
	 * the whole submit, every chart's frame with it. A few reads per draw, no
	 * allocation. The caller sets the bind group again after a true return.
	 */
	syncExternal(): boolean {
		let changed = false;
		let content = false;
		for (let i = 0; i < this.#external.length; i++) {
			const ext = this.#external[i];
			const buffer = ext.get();
			if (!buffer) return false;
			if (buffer !== ext.bound) {
				changed = true;
				if (!ext.derived) content = true;
			}
		}
		const columns = this.#gpuColumns;
		for (let i = 0; i < columns.length; i++) {
			const buffer = columns[i].column.buffer;
			if (!buffer) return false;
			if (buffer !== columns[i].bound && !this.#coveredColumn(columns[i].binding)) {
				changed = true;
				content = true;
			}
		}
		if (changed) {
			if (content) this.#moved('content:external');
			this.#rebuildBindGroup();
		}
		return this.#perDataBindGroup !== null;
	}

	/**
	 * A kernel of `InitConfig.kernels`, compiled for the scale types this
	 * renderer draws with now, or null before its first compile. Read at each
	 * dispatch: a recompile for new types replaces it, and a bind group made
	 * from an earlier one's layout is to be made again (compare `layout`).
	 */
	kernel(name: string): CompiledKernel | null {
		return this.#computeKernels.get(name) ?? null;
	}

	/** Whether that kernel did not compile for these types: `kernel` is null, and will stay so. */
	kernelFailed(name: string): boolean {
		return this.#failedKernels.has(name);
	}
	#failedKernels = new Set<string>();

	// ===== PLACEMENT =====

	/** Whether this renderer places its rows in kernels (its draw reads the record). */
	get placed(): boolean {
		return this.#placement !== null;
	}

	/**
	 * A record buffer for at least `count` rows. Sized to the DRAWN count, which
	 * a rebin hold keeps while new data waits (#setCountNow), so a held layout
	 * is placed as drawn. A new buffer rebuilds the draw's bind group at once:
	 * the draw binds the record, and a frame can run before a microtask.
	 */
	#ensureRecord(count: number): void {
		const placement = this.#placement;
		if (!placement || !this.#device) return;
		const needed = Math.max(1, count) * placement.recordStride;
		if (this.#record && this.#record.size >= needed) return;
		const size = grownBytes(needed, this.#device);
		if (this.#record) this.#gpuCoordinator.retire(this.#record);
		this.#record = this.#device.createBuffer({
			size,
			usage: GPUBufferUsage.STORAGE,
			label: `${this.#markType}-record`
		});
		this.#ownedResources.buffers.set(placement.recordBinding, this.#record);
		this.#rebuildBindGroup();
	}

	/**
	 * A kernel's bind group, from each binding's buffer as it is now. Looked up
	 * at every dispatch and rebuilt only when one changed: a few map reads per
	 * kernel per frame, no allocation. Built from the same lookup the draw's
	 * bind group uses (getBuffer: the morph's resolved buffer while one runs),
	 * so a kernel never reads raw values mid-morph, and never binds a buffer
	 * freed elsewhere (seams are dropped with their layout, buffers grow).
	 */
	#kernelBindGroup(kernel: KernelState, count: number): GPUBindGroup | null {
		const device = this.#device;
		if (!device) return null;
		let changed = kernel.bindGroup === null;
		const { bindings, bound } = kernel;
		for (let i = 0; i < bindings.length; i++) {
			const buffer = this.#placementSource(bindings[i], count);
			if (!buffer) return null;
			if (bound[i] !== buffer) {
				bound[i] = buffer;
				changed = true;
			}
		}
		if (changed) {
			kernel.bindGroup = device.createBindGroup({
				label: `${this.#markType}-placement`,
				layout: kernel.layout,
				entries: bindings.map((b, i) => ({ binding: b.binding, resource: { buffer: bound[i]! } }))
			});
		}
		return kernel.bindGroup;
	}

	#placementSource(b: PlacementBinding, count: number): GPUBuffer | null {
		switch (b.source) {
			case 'channel':
			case 'uniform':
				return this.getBuffer(b.channel) ?? this.#sharedDummyBuffer;
			case 'vertex': {
				const buffer = this.#vertexBuffers.get(b.slot);
				// Whole or nothing: a buffer short of the drawn rows was written for
				// another layout (see PlacementBinding).
				if (!buffer || (b.rowBytes && buffer.size < count * b.rowBytes)) {
					return this.#sharedDummyBuffer;
				}
				return buffer;
			}
			case 'record':
				return this.#record;
		}
	}

	/**
	 * This renderer's placement for one chart: its kernels over the drawn rows,
	 * in the coordinator's placement pass (groups 0 and 2 already set). The
	 * row count is read here, at encode time, as the draw reads it.
	 */
	#place = (
		open: () => GPUComputePassEncoder,
		immediates: Float32Array<ArrayBuffer>,
		rows: Uint32Array<ArrayBuffer>
	): void => {
		this.#placeOutgoing(open, immediates, rows);
		const count = this.#instanceCount;
		const record = this.#record;
		const placement = this.#placement;
		if (count === 0 || !record || !placement || record.size < count * placement.recordStride)
			return;
		// Every kernel's bind group before any dispatch: all of them run or none
		// does. One running alone writes half a record: after the record grows,
		// a box with zeroed opacity, every bar invisible for a frame.
		const kernels = this.#kernels;
		for (let i = 0; i < kernels.length; i++) {
			if (!this.#kernelBindGroup(kernels[i], count)) return;
		}
		rows[12] = count;
		rows[13] = 0;
		const pass = open();
		const groups = Math.ceil(count / PLACEMENT_WORKGROUP);
		for (let i = 0; i < kernels.length; i++) {
			const kernel = kernels[i];
			pass.setPipeline(kernel.pipeline);
			pass.setBindGroup(1, kernel.bindGroup!);
			pass.setImmediates(0, immediates);
			pass.dispatchWorkgroups(groups);
		}
	};

	/**
	 * What is on screen, to pick a row from by `search`: the rows the last
	 * commit written said (RendererCommit.rows). null: none did. One object,
	 * filled in again. `version` moves with which of them are drawn, `flags` are
	 * the search's own.
	 */
	pickSource(search: PickSource['search'], version = 0, flags = 0): PickSource | null {
		if (this.#drawnRows === null || this.#isDestroyed) return null;
		const source = (this.#pickSource ??= {
			search,
			flags,
			count: 0,
			rows: null,
			version,
			index: null,
			settled: false
		});
		source.search = search;
		source.flags = flags;
		source.version = version;
		source.count = this.#instanceCount;
		source.rows = this.#drawnRows;
		source.index = this.#drawnIndex;
		source.settled = !this.#hold && !this.#outgoing && this.#opCount === 0;
		return source;
	}

	/** Register #place for `chartIds` (replacing earlier registrations). */
	#registerPlacement(chartIds: readonly string[]): void {
		for (const key of this.#placementKeys) this.#gpuCoordinator.removePlacement(key);
		this.#placementKeys = [];
		if (!this.#placement) return;
		for (const chartId of chartIds) {
			const key = `${this.#rendererId}@${chartId}`;
			this.#gpuCoordinator.registerPlacement(key, chartId, this.#place, this);
			this.#placementKeys.push(key);
		}
	}

	// ===== REBINS =====
	//
	// A binned mark's results follow its rebins (RebinSource, the lifecycle):
	// - A split, or a merge that cannot hold: the new layout is written at
	//   once and its rows start where the old rows they cover were drawn
	//   (forward map), then travel. A split's children start with the gaps
	//   between them closed, which then open (the seam fade, below).
	// - A merge into bins that nest the drawn ones HOLDS: the drawn layout
	//   stays (static writes and the instance count are deferred) and its
	//   rows travel to their parent's new value (MorphedChannels' gather),
	//   riding the scale's tween, arriving by `swapNear` of it. Then the gaps
	//   between siblings close, and the new layout is written through the
	//   forward map, which starts each parent at its children's mean: where
	//   they already are, so the swap does not show.
	// - A merge whose bins do not nest CUTS the held bars at the new edges
	//   (BinCut), which looks the same, and holds the pieces as above.
	// Every result during a hold is taken against the held layout (nothing is
	// committed): a filter result or a further nested merge gathers again,
	// anything else ends the hold and writes the new layout through a
	// forward map from the held one. Ending flushes every deferred write, not
	// only the slots the new result rewrites: a mark rewrites only what
	// changed.
	//
	// SEAMS (optional, `BinningOptions.seams`): per-row flags in a vertex slot
	// the renderer's pipeline reads. Cut edges draw flush; sibling edges (two
	// rows that are one bar in the other layout) draw their inset scaled by the
	// seam fade, a value at `BinningOptions.seamFade` in the renderer's own
	// uniform, written on the frames a fade runs (a short TransitionClock on the
	// coordinator's loop): per mark, so not an immediate.
	//
	// The geometry says what a rebin is to this renderer. `interval` (rows span
	// their bins, so siblings at one height draw as their parent): it maps,
	// holds and cuts, with its edge bindings. `point` (a path's vertices): no
	// row is mapped and nothing holds; the source says `moved`, the mark's
	// store resamples the shape drawn (MarkColumns), and a commit that reaches
	// this renderer not resampled lands.

	/**
	 * Make this renderer's rows follow a binned mark's rebins (a commit's
	 * `binning`): `source` says what each result is relative to the rows on
	 * the GPU, the options how this renderer draws rows over bins. null for a
	 * mark that is not binned. A new source (a rebuilt lifecycle) starts over:
	 * its first result has nothing committed to map from.
	 */
	#applyBinning(source: RebinSource | null, options: BinningOptions): void {
		const b = this.#binning;
		const { geometry, edges = null, seams = null, seamFade = null } = options;
		if (
			b?.source === source &&
			b?.geometry === geometry &&
			b?.edges?.[0] === edges?.[0] &&
			b?.edges?.[1] === edges?.[1] &&
			b?.seams === seams &&
			b?.seamFade?.binding === seamFade?.binding &&
			b?.seamFade?.offset === seamFade?.offset
		) {
			return;
		}
		if (this.#hold) this.#releaseHold();
		this.#stopFade();
		this.#dropSeams();
		this.#binning = source ? { source, geometry, edges, seams, seamFade } : null;
		// Another source's first result is not the write the channels took.
		this.#morphOnGpu = null;
		this.#rebinVersion = -1;
		this.#pendingRemap = null;
		this.#landMoved = false;
	}

	/**
	 * Before a commit's writes: on the first commit of a new data version, ask
	 * the source what the result is and commit its layout. Keyed by version: a
	 * version is committed again (its labels painted a frame later, a style),
	 * and every commit of it must see the same decision.
	 */
	#beginWrite(): void {
		const binning = this.#binning;
		if (!binning) return;
		// Untracked, here and wherever the source is asked: a write runs inside
		// the mark's effect, and the source reads the lifecycle's state (the
		// result, its parts). Tracked, every write effect would come to depend
		// on it and rerun, re-uploading unchanged arrays, on each new result.
		const version = untrack(this.#readVersion);
		if (version === this.#rebinVersion) return;
		this.#rebinVersion = version;
		// A version's own: one that moved and had no morphed write to land (its
		// layout refused, say) must not land the next version's.
		this.#landMoved = false;
		// Intervals hold, with their edge bindings (a cut writes them). A path
		// does not: its store resamples the shape drawn.
		const canHold = binning.edges !== null && this.#morphed !== null && MorphedChannels.supported;
		const decision = this.#take(canHold);
		this.#noteRebin(decision);
		if (decision?.kind === 'moved') {
			// A path's rows on other bins, with no map: they land. A fold would
			// take each value to the one now at its index.
			if (this.#hold) this.#releaseHold();
			this.#pendingRemap = null;
			this.#landMoved = true;
			this.#commit();
			return;
		}
		if (decision?.kind === 'cut') {
			this.#startCut(decision.cut, binning.edges!);
			this.#commit();
			return;
		}
		if (decision?.kind === 'hold') {
			// Nothing is committed: the GPU keeps the held layout.
			this.#pendingRemap = null;
			const map = decision.map;
			this.#holding(map, siblingSeams(parentsFromMap(map), map[2], map[3]));
			return;
		}
		if (this.#hold) this.#releaseHold();
		// Other bins with no map: the rows drawn crossfade to these, before
		// they are written (it copies them).
		if (decision?.kind === 'fade') this.#startCrossfade();
		this.#forward(decision);
		this.#commit();
	}

	/**
	 * A result that does not hold: a forward map for the next morphed write.
	 * A new layout's seams: a split's children open their gaps; any other
	 * layout has none. The same rows (no decision) keep a fade that runs.
	 */
	#forward(decision: RebinDecision): void {
		const map = decision?.kind === 'forward' ? decision.map : null;
		this.#pendingRemap = map;
		if (!map) return;
		this.#stopFade();
		const seams =
			this.#binning?.seams != null ? siblingSeams(parentsFromMap(map), map[2], map[3]) : null;
		if (seams && hasSeams(seams)) {
			this.#writeSeams(seams);
			this.#startFade('open');
		} else {
			this.#dropSeams();
		}
	}

	/** The source's data version; a field, so asking untracked allocates nothing per write. */
	#readVersion = (): number => this.#binning?.source.dataVersion() ?? -1;

	/** The source's decision for the current result, untracked (see #beginWrite). */
	#take(canHold: boolean): RebinDecision {
		const source = this.#binning?.source;
		return source ? untrack(() => source.takeRebin(canHold)) : null;
	}

	/** Commit the current result's layout at the source, untracked. */
	#commit(): void {
		const source = this.#binning?.source;
		if (source) untrack(() => source.commitLayout());
	}

	/**
	 * Hold (or keep holding) with this gather map; the held commit is kept. `seams`: the held rows' (siblings under the new parents, and
	 * a cut's own), written now with their gaps open. A fade already closing
	 * keeps closing: a result landing as the gaps close does not reopen them.
	 */
	#holding(map: Uint32Array, seams: Uint32Array): Hold {
		this.#writeSeams(hasSeams(seams) ? seams : null);
		if (this.#fadeDir !== 'close') {
			this.#stopFade();
			this.#setFade(1);
		}
		if (this.#hold) {
			this.#hold.map = map;
			this.#hold.cut = null;
			this.#hold.landed = false;
			return this.#hold;
		}
		this.#hold = {
			map,
			cut: null,
			landed: false,
			generation: ++this.#holdGeneration,
			commit: null
		};
		return this.#hold;
	}

	/**
	 * A cut: the held bars, cut at the new edges, become the drawn layout; it
	 * looks the same. Its static rows are the held ones' (what this renderer
	 * last uploaded), run by run, with the edge bindings taking the pieces'
	 * edges; then it holds the pieces. The morphed channels change rows at the
	 * version's first morphed write (#gatherInto).
	 */
	#startCut(cut: BinCut, [lowerBinding, upperBinding]: readonly [number, number]): void {
		const origin = this.#bandOrigin;
		for (const [binding, data] of this.#lastStatic) {
			const rows =
				binding === lowerBinding
					? edgesForGpu(cut.side.lower, origin)
					: binding === upperBinding
						? edgesForGpu(cut.side.upper, origin)
						: cutRows(data, cut);
			if (rows) this.#writeAttributeNow(binding, rows);
		}
		for (const [slot, data] of this.#lastVertex) {
			const rows = cutRows(data, cut);
			if (rows) this.#writeVertexNow(slot, rows);
		}
		this.#drawnIndex = cutRows(
			this.#drawnIndex ?? Uint32Array.from({ length: cut.heldRows }, (_, i) => i),
			cut
		);
		this.#setCountNow(cut.side.lower.length);
		const hold = this.#holding(cut.fromNew, cut.seams);
		hold.cut = { fromHeld: cut.fromHeld, rowIds: cut.side.lower };
	}

	/**
	 * A morphed write during a hold: gathered into the held rows, and kept for
	 * the swap. False when it cannot gather (a channel the held rows lack).
	 */
	#gatherInto(...write: MorphedWrite): boolean {
		const hold = this.#hold!;
		const morphed = this.#morphed;
		const [bandAxis, bandIds, channels, land, scaled = NO_SCALED] = write;
		if (!morphed || !MorphedChannels.supported) return false;
		// A loop, not `every`: no callback allocated per write.
		for (let i = 0; i < channels.length; i++) if (!morphed.has(channels[i][0])) return false;
		hold.landed = false;
		this.#morphAxis = bandAxis;
		this.#scaledBindings = scaled;
		// The rows arrive by swapNear of the ride, so the new layout takes over
		// exactly where they are.
		const lead = rebinTuning.swapNear;
		const cut = hold.cut;
		if (cut) {
			// A cut's first morphed write: the rows become the pieces.
			hold.cut = null;
			if (morphed.write(cut.rowIds, channels, land, cut.fromHeld, hold.map, lead)) {
				this.#bindGroupStale = true;
			}
		} else {
			morphed.write(bandIds, channels, land, null, hold.map, lead);
		}
		// Landing changes buffers the frame's draws bind, so not from inside the
		// encode that notices it: staged, for the next frame's flush.
		const generation = hold.generation;
		morphed.whenLanding(() => {
			if (!this.#stage(OP_LANDED, generation)) this.#landed(generation);
		});
		this.invalidateLayer();
		return true;
	}

	/**
	 * The hold's rows have arrived: close the gaps between siblings, then swap
	 * (#onFadeRest). At once when there are none, or they are closed already
	 * (a later result landed while they closed). Nothing if that hold ended.
	 */
	#landed(generation: number): void {
		const hold = this.#hold;
		if (!hold || hold.generation !== generation || this.#isDestroyed) return;
		hold.landed = true;
		if (!this.#seamsWritten || this.#fadeNow === 0) this.#swap(generation);
		else if (this.#fadeDir !== 'close') this.#startFade('close');
	}

	/** Write the new layout. Nothing if that hold has ended. */
	#swap(generation: number): void {
		const hold = this.#hold;
		if (!hold || hold.generation !== generation || this.#isDestroyed) return;
		if (transitionsObserved()) {
			noteTransition(
				'rebin',
				false,
				() => this.#chartsToRedraw(),
				this.#rendererId,
				'swap',
				this.#markId
			);
		}
		const held = this.#endHoldNow();
		if (!held) return;
		// The held commit, whole: what it kept besides the morph, then the morph.
		this.#writeRest(held);
		const morph = held.morphed;
		if (morph) {
			this.#applyMorphed(
				morph.bandAxis,
				morph.bandIds,
				morph.channels,
				morph.land,
				morph.scaled ?? NO_SCALED
			);
			// What the hold kept is now what the channels took: a commit of the
			// same arrays after the swap has nothing to write.
			if (!this.#hold) this.#morphOnGpu = morph;
		}
		if (!this.#hold) this.#notifyCommitRest(Boolean(morph));
	}

	/**
	 * End the hold now: take the current result against the held layout as a
	 * forward map (for the next morphed write) and commit it. Returns the held
	 * commit, for the swap to write; anywhere else the commit being applied
	 * ends the hold, and it is the whole new state.
	 */
	#endHoldNow(): RendererCommit | null {
		const held = this.#releaseHold();
		if (this.#binning) {
			this.#forward(this.#take(false));
			this.#commit();
		}
		return held;
	}

	/** A rebin decision, for the transition log: hold (again, during a hold), or forward and why. */
	#noteRebin(decision: RebinDecision): void {
		if (!decision || !transitionsObserved()) return;
		const again = this.#hold ? ' again' : '';
		const detail =
			decision.kind === 'hold'
				? `hold${again}`
				: decision.kind === 'cut'
					? `cut${again}`
					: decision.kind === 'moved'
						? 'moved: lands'
						: decision.kind === 'fade'
							? this.#outgoing
								? 'fade'
								: 'fade: snaps'
							: `forward: ${decision.why}${this.#hold ? ' (ends hold)' : ''}`;
		noteTransition(
			'rebin',
			false,
			() => this.#chartsToRedraw(),
			this.#rendererId,
			detail,
			this.#markId
		);
	}

	/**
	 * Stop holding, and hand back the held commit without writing it: the
	 * swap writes it; any other end of a hold is a commit being applied, which
	 * writes the whole new state itself.
	 */
	#releaseHold(): RendererCommit | null {
		const hold = this.#hold;
		if (!hold) return null;
		this.#hold = null;
		this.#morphed?.whenLanding(null);
		this.#stopFade();
		this.#dropSeams();
		return hold.commit;
	}

	/** Seams for the rows about to be drawn, or none (null). */
	#writeSeams(seams: Uint32Array | null): void {
		const slot = this.#binning?.seams;
		if (slot == null) return;
		if (!seams) {
			this.#dropSeams();
			return;
		}
		this.#writeVertexNow(slot, seams);
		this.#seamsWritten = true;
	}

	/**
	 * Seams go with the layout they were written for: the renderer draws
	 * without them (no buffer in the slot) from the next frame. Retired: a
	 * kernel's bind group of this frame may still hold the buffer.
	 */
	#dropSeams(): void {
		if (!this.#seamsWritten) return;
		this.#seamsWritten = false;
		const slot = this.#binning?.seams;
		if (slot == null) return;
		const buffer = this.#vertexBuffers.get(slot);
		if (buffer) this.#gpuCoordinator.retire(buffer);
		this.#vertexBuffers.delete(slot);
		this.invalidateLayer();
	}

	/**
	 * Run the seam fade: `open` from 0 (a split's gaps), `close` from 1 (a
	 * hold's, before its swap). Its clock is on the coordinator's loop, which
	 * redraws the mark's charts while it runs; each frame writes the value.
	 */
	#startFade(direction: 'open' | 'close'): void {
		if (!this.#binning?.seamFade) {
			// Nothing to fade: a split shows its gaps, a hold swaps.
			if (direction === 'close') {
				this.#fadeDir = 'close';
				const generation = ++this.#fadeGeneration;
				this.#stageFadeRest(generation);
			}
			return;
		}
		this.#fadeDir = direction;
		this.#setFade(direction === 'open' ? 0 : 1);
		this.#fadeClock ??= new TransitionClock({
			loop: this.#gpuCoordinator,
			stiffness: rebinTuning.seamFadeStiffness,
			precision: SEAM_FADE_PRECISION,
			charts: () => this.#chartsToRedraw(),
			onFrame: this.#onFadeFrame,
			// The fade it ends, by generation: a stop settles the clock too, and
			// a newer fade may have started by the time the microtask runs.
			onRest: () => this.#stageFadeRest(this.#fadeGeneration)
		});
		this.#fadeGeneration++;
		this.#fadeClock.restart();
	}

	/**
	 * A fade's rest (#onFadeRest) reaches the GPU (seams dropped, a swap): it
	 * waits for a flush. Asked for from inside one (a landing with no fade to
	 * run), it goes to the end of that flush's list: after the calls still to
	 * come, as the microtask it used to be came after the code that asked.
	 */
	#stageFadeRest(generation: number): void {
		if (this.#flushing) this.#push(OP_FADE_REST, generation, null);
		else this.#stage(OP_FADE_REST, generation);
	}

	/** Each frame of a fade: its value, from the clock. A field: no allocation per frame. */
	#onFadeFrame = (): void => {
		const t = this.#fadeClock?.t ?? 1;
		// No invalidation: the running clock redraws the mark's charts.
		if (this.#fadeDir === 'open') this.#setFade(t, false);
		else if (this.#fadeDir === 'close') this.#setFade(1 - t, false);
	};

	/**
	 * A fade has finished: a split's seams go (its gaps are full, as without
	 * any); a hold that has landed swaps. One whose rows set off again (a
	 * result landed as the gaps closed) waits, closed, for its next landing.
	 */
	#onFadeRest(generation: number): void {
		if (generation !== this.#fadeGeneration) return;
		const direction = this.#fadeDir;
		if (!direction) return;
		this.#fadeDir = null;
		if (direction === 'open') {
			this.#dropSeams();
		} else {
			this.#setFade(0);
			const hold = this.#hold;
			if (hold?.landed) this.#swap(hold.generation);
		}
	}

	/** Stop a running fade where it is (the caller sets what comes next). */
	#stopFade(): void {
		this.#fadeDir = null;
		this.#fadeGeneration++;
		// Off the loop now; its rest is for an ended generation, so it does nothing.
		if (this.#fadeClock?.running) this.#fadeClock.finish();
	}

	/**
	 * The seam fade's value, into the renderer's uniform at the declared
	 * offset: 4 bytes from a held array. Skipped before the uniform exists;
	 * rewritten after the mark writes its uniform (#applyUniform).
	 */
	#setFade(value: number, invalidate = true): void {
		this.#moved('content:fade');
		this.#fadeNow = value;
		const at = this.#binning?.seamFade;
		const buffer = at ? this.#ownedResources.buffers.get(at.binding) : undefined;
		if (!at || !buffer || !this.#device) return;
		this.#fadeScratch[0] = value;
		this.#device.queue.writeBuffer(buffer, at.offset, this.#fadeScratch);
		if (invalidate) this.invalidateLayer();
	}

	/** Current layer presence/handoff alpha (`0..1`). */
	get layerAlpha(): number {
		return this.#layerAlpha.now;
	}

	/**
	 * Immediately set `layerAlpha` without starting a fade clock (e.g. seed `0`
	 * before the first draw of a newly shown or added layer). Cancels any active
	 * layer fade.
	 */
	setLayerAlpha(value: number): void {
		this.#layerAlpha.set(value);
	}

	/**
	 * Animate `layerAlpha` from its current value to `target` on a
	 * renderer-owned clock on `GPUCoordinator`'s loop (EasedValue). Interrupting
	 * a running fade restarts cleanly from the current alpha; `onRest` fires once
	 * settled (immediately if already at `target` or no `layerAlpha` slot).
	 */
	fadeLayerTo(target: number, onRest?: () => void): void {
		if (this.#isDestroyed || !this.#layerAlphaSlot) {
			this.setLayerAlpha(target);
			onRest?.();
			return;
		}
		this.#layerAlpha.easeTo(target, onRest);
	}

	/** The mark's opacity as drawn now (`1` without an `opacity` slot). */
	get opacity(): number {
		return this.#opacity.now;
	}

	/** Set the `opacity` uniform at once (a mark's first value, or one not scrubbed). */
	setOpacity(value: number): void {
		this.#opacity.set(value);
	}

	/**
	 * Ease the `opacity` uniform to `target` (EasedValue, on GPUCoordinator's
	 * loop): a scrubbed opacity morphs, 4 bytes a frame, no commit. Asked
	 * again while it eases, it goes on from where it is. The first value a
	 * renderer is given is set: a new renderer starts at the mark's opacity.
	 */
	easeOpacityTo(target: number): void {
		if (this.#isDestroyed || !this.#opacitySlot || !this.#opacityGiven) {
			this.#opacityGiven = true;
			this.setOpacity(target);
			return;
		}
		this.#opacity.easeTo(target);
	}

	/**
	 * Write `layerAlpha` at its declared uniform offset (4 bytes, zero alloc):
	 * the presence alpha times a rebin crossfade's share, for the live rows and
	 * for an outgoing set's. The live write also updates any external constants
	 * buffer currently bound (e.g. a path transition's `sampleConstants`
	 * buffer) so hiding mid-transition fades too. Called by either clock.
	 */
	#syncLayerAlphas(invalidate = true): void {
		const presence = this.#layerAlpha.now;
		this.#writeSlot(this.#layerAlphaSlot, presence * this.#liveFade, invalidate);
		const out = this.#outgoing;
		const slot = this.#layerAlphaSlot;
		if (out?.constants && slot && this.#device) {
			this.#alphaScratch[0] = presence * this.#outFade;
			this.#device.queue.writeBuffer(out.constants, slot.offset, this.#alphaScratch);
		}
	}

	// ===== REBIN CROSSFADE =====
	//
	// A rebin with no map from the rows drawn (RebinDecision `fade`) would
	// snap. Instead the rows drawn are copied, before the new ones are written,
	// into twins of the renderer's buffers (on the GPU: no JS over rows), and
	// drawn as an outgoing set under the live one: its own bind group over the
	// twins (a buffer a commit does not rewrite, a table column, is shared),
	// its own record placed by the same kernels (#placeOutgoing), its own
	// constants (its colour by a frozen copy of the config it was drawn with,
	// GPUCoordinator.snapshotColorConfig; its share of the fade at
	// `layerAlpha`). The live rows fade in, the outgoing ones out after them
	// (crossfadeOut), on one clock. A rebin during a crossfade keeps whichever
	// set shows more as the outgoing one. Not across an origin move, a hold, or
	// facets; nothing drawn to fade from, or no colour slot free: it snaps.

	/** The layer's draw, with an outgoing set drawn first (under it) while one exists. */
	#withOutgoing(draw: (pass: GPURenderPassEncoder) => void): (pass: GPURenderPassEncoder) => void {
		return (pass) => {
			if (this.#refused) return;
			const out = this.#outgoing;
			const live = this.#perDataBindGroup;
			if (out?.drawGroup && live && out.count > 0) {
				pass.setBindGroup(1, out.drawGroup);
				this.#drawingOutgoing = true;
				try {
					draw(pass);
				} finally {
					this.#drawingOutgoing = false;
				}
				// Back to the live group: what the coordinator set, and keeps as set.
				pass.setBindGroup(1, live);
			}
			draw(pass);
		};
	}

	/** An outgoing set's placement: the renderer's kernels over its twins, into its own record. */
	#placeOutgoing(
		open: () => GPUComputePassEncoder,
		immediates: Float32Array<ArrayBuffer>,
		rows: Uint32Array<ArrayBuffer>
	): void {
		const out = this.#outgoing;
		const kernels = this.#kernels;
		if (!out || out.count === 0 || out.kernelGroups.length !== kernels.length) return;
		rows[12] = out.count;
		rows[13] = 0;
		const pass = open();
		const groups = Math.ceil(out.count / PLACEMENT_WORKGROUP);
		for (let i = 0; i < kernels.length; i++) {
			pass.setPipeline(kernels[i].pipeline);
			pass.setBindGroup(1, out.kernelGroups[i]);
			pass.setImmediates(0, immediates);
			pass.dispatchWorkgroups(groups);
		}
	}

	/**
	 * A rebin with no map is about to be written: crossfade to it from what
	 * is drawn. Whichever set shows more stays outgoing: the live rows (they
	 * are copied, and fade out from their share), or an outgoing set still
	 * mostly shown (kept, from its share). The new rows fade in from 0.
	 */
	#startCrossfade(): void {
		if (!crossfadeTuning.enabled || !this.#device || !this.#layerAlphaSlot) return;
		if (this.#originMovedNow || this.#hold || this.#facetLayerControls.length > 0) return;
		const kept = this.#outgoing;
		if (kept && this.#liveFade < 0.5) {
			this.#fromOut = this.#outFade;
		} else {
			if (this.#instanceCount === 0) return;
			const fromOut = kept ? this.#liveFade : 1;
			const taken = this.#takeOutgoing();
			if (!taken) {
				this.#endCrossfade();
				return;
			}
			if (kept?.colorSlot != null) this.#gpuCoordinator.releaseColorSnapshot(kept.colorSlot);
			this.#outgoing = taken;
			this.#fromOut = fromOut;
		}
		this.#liveFade = 0;
		this.#outFade = this.#fromOut;
		this.#syncLayerAlphas(false);
		if (
			this.#crossfadeClock &&
			this.#crossfadeStiffness !== crossfadeTuning.stiffness &&
			!this.#crossfadeClock.running
		) {
			this.#crossfadeClock.stop();
			this.#crossfadeClock = null;
		}
		this.#crossfadeStiffness = crossfadeTuning.stiffness;
		this.#crossfadeClock ??= new TransitionClock({
			loop: this.#gpuCoordinator,
			stiffness: crossfadeTuning.stiffness,
			precision: layerFadeTuning.precision,
			charts: () => this.#chartsToRedraw(),
			onFrame: this.#onCrossfadeFrame,
			onRest: () => this.#endCrossfade()
		});
		this.#crossfadeClock.restart();
		this.invalidateLayer();
	}

	/** Each frame of a crossfade: both shares from the clock's `t`. A field: no allocation. */
	#onCrossfadeFrame = (): void => {
		const t = this.#crossfadeClock?.t ?? 1;
		this.#liveFade = t;
		this.#outFade = crossfadeOut(this.#fromOut, t);
		// No invalidation: the running clock redraws the mark's charts.
		this.#syncLayerAlphas(false);
	};

	/** End a crossfade: the outgoing set goes, its colour slot is given back, the live rows are whole. */
	#endCrossfade(): void {
		const out = this.#outgoing;
		this.#liveFade = 1;
		this.#outFade = 0;
		if (!out) return;
		this.#outgoing = null;
		if (out.colorSlot !== null) this.#gpuCoordinator.releaseColorSnapshot(out.colorSlot);
		if (this.#crossfadeClock?.running) this.#crossfadeClock.finish();
		if (this.#device) this.#syncLayerAlphas(true);
	}

	/**
	 * The rows drawn, as an outgoing set: every buffer the draw or the kernels
	 * read that a commit may rewrite is copied into its twin (one command
	 * buffer, submitted now: before the commit's writes, which the queue
	 * orders after it); the rest are bound as they are. Null when there is
	 * nothing to bind, or the colour cannot be frozen.
	 */
	#takeOutgoing(): OutgoingSet | null {
		const device = this.#device;
		const layout = this.#perDataLayout;
		const configs = this.#dataBindingConfig;
		if (!device || !layout || !configs) return null;

		// The colour the rows were drawn with, frozen in a slot of its own.
		let colorSlot: number | null = null;
		const index = this.#colorIndexSlot;
		if (index) {
			const bytes = this.#uniformOnGpu.get(index.binding);
			if (!bytes || bytes.length < index.offset + 4) return null;
			const live = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
				index.offset,
				true
			);
			colorSlot = this.#gpuCoordinator.snapshotColorConfig(live);
			if (colorSlot === null) return null;
		}

		// Shared, not copied: what a commit does not rewrite.
		const shared = new Set<GPUBuffer>();
		for (const ext of this.#external) if (ext.bound) shared.add(ext.bound);
		for (const c of this.#gpuColumns) if (c.column.buffer) shared.add(c.column.buffer);

		const encoder = device.createCommandEncoder({ label: `${this.#markType}-crossfade` });
		const copied = new Map<GPUBuffer, GPUBuffer>();
		// A key twins one buffer a take: two read at one binding (a morph's
		// resolved buffer for the draw, say) get a twin each.
		const keyed = new Map<string, GPUBuffer>();
		const twinOf = (key: string, buffer: GPUBuffer): GPUBuffer => {
			// The stand-in too, which the loops below may create (no COPY_SRC).
			if (buffer === this.#dummyBuffer || shared.has(buffer)) return buffer;
			const done = copied.get(buffer);
			if (done) return done;
			while (keyed.has(key)) key += "'";
			keyed.set(key, buffer);
			const twin = this.#twin(key, buffer.size, buffer.usage | GPUBufferUsage.COPY_DST);
			encoder.copyBufferToBuffer(buffer, 0, twin, 0, buffer.size);
			copied.set(buffer, twin);
			return twin;
		};

		const count = this.#instanceCount;
		const placement = this.#placement;
		const record = placement
			? this.#twin(
					'record',
					grownBytes(Math.max(1, count) * placement.recordStride, this.#device),
					GPUBufferUsage.STORAGE
				)
			: null;

		const entries: GPUBindGroupEntry[] = [];
		for (const config of configs) {
			const binding = config.binding;
			let buffer: GPUBuffer;
			if (record && binding === placement!.recordBinding) {
				buffer = record;
			} else {
				const external = this.#external.find((e) => e.binding === binding);
				const live = external?.bound ?? this.getBuffer(binding) ?? this.#sharedDummyBuffer;
				buffer = twinOf(`b${binding}`, live);
			}
			entries.push({ binding, resource: { buffer } });
		}

		const kernelGroups: GPUBindGroup[] = [];
		for (const kernel of this.#kernels) {
			const kernelEntries: GPUBindGroupEntry[] = [];
			for (const b of kernel.bindings) {
				const live = this.#placementSource(b, count);
				if (!live) {
					encoder.finish();
					if (colorSlot !== null) this.#gpuCoordinator.releaseColorSnapshot(colorSlot);
					return null;
				}
				const buffer =
					b.source === 'record'
						? (record ?? live)
						: twinOf(b.source === 'vertex' ? `v${b.slot}` : `b${b.channel}`, live);
				kernelEntries.push({ binding: b.binding, resource: { buffer } });
			}
			kernelGroups.push(
				device.createBindGroup({
					label: `${this.#markType}-crossfade-placement`,
					layout: kernel.layout,
					entries: kernelEntries
				})
			);
		}

		device.queue.submit([encoder.finish()]);

		const constantsLive = this.#layerAlphaSlot
			? this.#ownedResources.buffers.get(this.#layerAlphaSlot.binding)
			: undefined;
		const constants = constantsLive ? (copied.get(constantsLive) ?? null) : null;
		// After the copy in queue order: the twin's colour index is the frozen config's.
		if (
			constants &&
			index &&
			colorSlot !== null &&
			index.binding === this.#layerAlphaSlot!.binding
		) {
			const at = new Uint32Array([colorSlot]);
			device.queue.writeBuffer(constants, index.offset, at);
		}

		return {
			count,
			constants,
			colorSlot,
			kernelGroups,
			drawGroup: device.createBindGroup({
				label: `${this.#markType}-crossfade`,
				layout,
				entries
			})
		};
	}

	/** A twin buffer for `key`, at least `size` bytes with `usage`: kept between crossfades. */
	#twin(key: string, size: number, usage: number): GPUBuffer {
		const kept = this.#twins.get(key);
		if (kept && kept.size >= size && (kept.usage & usage) === usage) return kept;
		if (kept) this.#gpuCoordinator.retire(kept);
		const twin = this.#device!.createBuffer({
			size,
			usage,
			label: `${this.#markType}-crossfade-${key}`
		});
		this.#twins.set(key, twin);
		return twin;
	}

	/**
	 * Write one f32 at a declared uniform slot (4 bytes, zero alloc): in the
	 * renderer's own buffer and any external one bound there.
	 */
	#writeSlot(
		at: { binding: number; offset: number } | null,
		value: number,
		invalidate: boolean
	): void {
		this.#moved('content:slot');
		if (!at || !this.#device) return;
		this.#slotScratch[0] = value;
		const owned = this.#ownedResources.buffers.get(at.binding);
		if (owned) {
			this.#device.queue.writeBuffer(owned, at.offset, this.#slotScratch);
		}
		for (const ext of this.#external) {
			if (ext.binding === at.binding) {
				const buf = ext.get();
				if (buf && buf !== owned) {
					this.#device.queue.writeBuffer(buf, at.offset, this.#slotScratch);
				}
			}
		}
		if (invalidate) this.invalidateLayer();
	}

	/** The instance count, whatever a hold defers. */
	#setCountNow(count: number): void {
		this.#ensureRecord(count);
		this.#instanceCount = count;
		this.invalidateLayer();
	}

	// ===== INTERNAL HELPERS =====

	/** Whether something bound over a column's binding is what the draw reads there: a transition's samples, a morph's resolved buffer. */
	#coveredColumn(binding: number): boolean {
		if (this.#morphed?.resolved(binding)) return true;
		for (let i = 0; i < this.#external.length; i++) {
			if (this.#external[i].binding === binding) return true;
		}
		return false;
	}

	#rebuildBindGroup(): void {
		if (!this.#device || !this.#perDataLayout || !this.#dataBindingConfig) return;

		// Map stored buffers to config entries
		for (const ext of this.#external) ext.bound = ext.get() ?? null;
		const entries = this.#dataBindingConfig.map((config) => {
			const external = this.#external.find((e) => e.binding === config.binding);
			const column = this.#gpuColumns.find((c) => c.binding === config.binding);
			if (column) column.bound = column.column.buffer;
			const buffer =
				external?.bound ??
				this.#morphed?.resolved(config.binding) ??
				column?.bound ??
				this.#ownedResources.buffers.get(config.binding);
			return {
				binding: config.binding,
				resource: { buffer: buffer || this.#sharedDummyBuffer }
			};
		});

		this.#perDataBindGroup = this.#device.createBindGroup({
			label: `${this.#markType}-dynamic-bind-group`,
			layout: this.#perDataLayout,
			entries
		});
	}

	get #sharedDummyBuffer(): GPUBuffer {
		if (!this.#dummyBuffer) {
			this.#dummyBuffer = this.#device!.createBuffer({
				// Bound to any binding not written yet, uniforms included: as large as
				// the largest uniform struct, or a draw before the first write fails.
				size: UNIFORM_STAND_IN_BYTES,
				usage: GPUBufferUsage.STORAGE | GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
				label: `${this.#markType}-dummy`
			});
		}
		return this.#dummyBuffer;
	}

	registerLayer(
		drawFunction: (passEncoder: GPURenderPassEncoder) => void
	): LayerRegistrationResult {
		const chartId = this.#chartContext.chartId;
		this.#ownedResources.layerControl = this.#gpuCoordinator.registerLayer(chartId, {
			draw: this.#withOutgoing(drawFunction),
			markType: this.#markType,
			renderer: this,
			componentId: this.#rendererId,
			zIndex: this.#zIndex,
			order: this.#order,
			readsChartScales: this.#readsChartScales,
			space: this.#space,
			msaa: this.#msaa,
			image: () => this.imageable,
			imageSlices: () => this.imageSlices,
			drawImageSlice: (pass, slice) => this.drawImageSlice?.(pass, slice) ?? false
		});
		this.#registerPlacement([chartId]);
		return this.#ownedResources.layerControl;
	}

	/**
	 * Register the same draw function across multiple facet cell charts.
	 * Idempotent — cleans up previous registrations before re-registering.
	 */
	registerFacetLayers(
		chartIds: string[],
		drawFunction: (passEncoder: GPURenderPassEncoder) => void
	): void {
		// Clean up previous facet registrations
		for (const { control } of this.#facetLayerControls) {
			control.remove();
		}
		this.#facetLayerControls = [];
		this.#facetChartIds = [];

		for (const chartId of chartIds) {
			const control = this.#gpuCoordinator.registerLayer(chartId, {
				draw: (pass) => {
					if (!this.#refused) drawFunction(pass);
				},
				markType: this.#markType,
				renderer: this,
				componentId: this.#rendererId,
				zIndex: this.#zIndex,
				order: this.#order,
				readsChartScales: this.#readsChartScales,
				space: this.#space,
				msaa: this.#msaa,
				image: () => this.imageable,
				imageSlices: () => this.imageSlices,
				drawImageSlice: (pass, slice) => this.drawImageSlice?.(pass, slice) ?? false
			});
			this.#facetLayerControls.push({ chartId, control });
			this.#facetChartIds.push(chartId);
		}
		// One placement per cell: each cell's dispatch places that cell's rows
		// with its own frame uniforms (a faceted kernel skips the other cells').
		this.#registerPlacement(chartIds);

		// Trigger initial render — data was likely written before facet IDs resolved,
		// so earlier invalidateLayer() calls went to the parent chartId (no canvas).
		this.invalidateLayer();
	}

	invalidateLayer(): void {
		this.#moved('content:invalidate');
		if (!this.#gpuCoordinator) return;
		// A flush runs in a frame that draws this renderer: asking for another
		// would draw one frame too many per data update. The coordinator asks
		// for those of its charts that are not in this frame (a facet's cells).
		if (this.#flushing) return;

		if (this.#facetChartIds.length > 0) {
			for (const chartId of this.#facetChartIds) {
				this.#gpuCoordinator.invalidateChart(chartId);
			}
		} else if (this.#chartContext?.chartId) {
			this.#gpuCoordinator.invalidateChart(this.#chartContext.chartId);
		}
	}

	destroy(): void {
		this.#isDestroyed = true;
		this.#initGeneration++;
		this.#clearStaged();
		if (this.#flushRequested) {
			this.#flushRequested = false;
			this.#gpuCoordinator?.unstageWrites(this);
		}

		this.#hold = null;
		this.#fadeClock?.stop();
		this.#fadeClock = null;
		this.#endCrossfade();
		this.#crossfadeClock?.stop();
		this.#crossfadeClock = null;
		for (const twin of this.#twins.values()) twin.destroy();
		this.#twins.clear();
		this.#getCommitRest = null;
		this.#layerAlpha.stop();
		this.#opacity.stop();
		this.#lastStatic.clear();
		for (const { column } of this.#gpuColumns) column.release();
		this.#gpuColumns = [];
		this.#lastVertex.clear();
		this.#morphOnGpu = null;
		this.#uniformOnGpu.clear();
		this.#uniformPatched.clear();
		// Before the buffers below: it unregisters compute work that reads them.
		this.#morphed?.destroy();
		this.#morphed = null;

		// Clean up buffers
		for (const buffer of this.#ownedResources.buffers.values()) {
			buffer.destroy();
		}
		this.#ownedResources.buffers.clear();

		for (const buffer of this.#vertexBuffers.values()) {
			buffer.destroy();
		}
		this.#vertexBuffers.clear();

		if (this.#dummyBuffer) this.#dummyBuffer.destroy();
		for (const key of this.#placementKeys) this.#gpuCoordinator?.removePlacement(key);
		this.#placementKeys = [];
		this.#kernels = [];
		this.#computeKernels = new Map();
		this.#record = null;
		if (this.#ownedResources.layerControl) this.#ownedResources.layerControl.remove();
		for (const { control } of this.#facetLayerControls) control.remove();
		this.#facetLayerControls = [];
		this.#facetChartIds = [];

		this.#pipeline = null;
		this.#perDataBindGroup = null;
		this.#device = null;
	}
}
