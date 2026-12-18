import { observeTransitions, type TransitionRecord } from '$lib/animation/transition-log';
import { setContext, getContext } from 'svelte';
import { AnimationLoop } from '$lib/animation';
import {
	TransitionClock,
	ENTRANCE_FADE_STIFFNESS,
	ENTRANCE_GROW_STIFFNESS
} from '$lib/animation/TransitionClock';
import type { EntranceMode } from '$lib/types';
import type { EntranceGate } from '$lib/animation/EntranceGate';
import { scaleTemplateSystem, CHART_SCALE_IMMEDIATE_SIZE } from './ScaleTemplateSystem';
import type { RendererDefinition } from './ScaleTemplateSystem';
import type { ScaleRegistry } from '$lib/scales/ScaleRegistry.svelte';
import type { FilterGroupRegistry } from '$lib/query-engine/FilterGroupRegistry.svelte';
import type { FieldActivity } from '$lib/query-engine/FieldActivity.svelte';
import { isCategoricalScale } from '$lib/scales/scale-categories';
import { MAX_SIZE_SLOTS } from './SizeScaleShaderLib';
import { RESOLVE_IMMEDIATE_SIZE, RESOLVE_WORKGROUP, resolvePipelineFor } from './ResolveShader';
import {
	IDENTITY_SLOT_CAPACITY,
	IDENTITY_SLOT_EMPTY,
	createIdentitySlotState,
	packIdentitySlots,
	type IdentitySlotScale,
	type SlotSource,
	type IdentitySlotState
} from './identity-slot-packing';
import { frameUniformIsStale } from './frame-uniform-sync';
import { immediatesSupported, IMMEDIATES_MISSING_MESSAGE } from './immediates';
import { layerImmediates, shiftDomain, type LayerOrigins } from './layer-origins';
import type { MorphWork } from './MorphedChannels';
import { drawsThisFrame } from './morph-gate';
import { StagedWork } from './staged-work';
import { htmlInCanvasSupported, HTML_IN_CANVAS_MISSING_MESSAGE } from './text/TextAtlas.svelte';
import {
	COLOR_CONFIG_BYTES,
	COLOR_CONFIG_SLOT_BASE_OFFSET,
	MAX_COLOR_SLOTS
} from './ColorScaleShaderLib';
import { trackScalesById } from './tracked-scales';
import { TableColumns } from './TableColumns.svelte';
import { TableMasks } from './TableMasks.svelte';
import { BitsetCompactor, ScratchBuffer } from './BitsetCompactor';
import { layerSamples, type MsaaPreference } from './layer-msaa';
import {
	computePlotViewport,
	emptyPlotViewport,
	type PlotRect,
	type PlotViewport
} from './plot-viewport';
import {
	ATLAS_ENTRIES_BINDING,
	ATLAS_FORMAT,
	ATLAS_SAMPLER_BINDING,
	ATLAS_TABLE_BYTES,
	ATLAS_TEXTURE_BINDING,
	type AtlasBinding
} from './text/atlas-bindings';
import {
	IMAGE_COMPOSITE_WGSL,
	IMAGE_PANS,
	IMAGE_PARAMS_BYTES,
	imageCovers,
	imageMap,
	imageParams,
	imageRect,
	imageHolds,
	isTranslation,
	isCompatible,
	IMAGE_FADE_FRAMES,
	IMAGE_END_MOVING_FRAMES,
	IMAGE_FACES,
	IMAGE_PAD_PX,
	IMAGE_AT_VIEW,
	IMAGE_END_FIRST,
	IMAGE_END_NEAR,
	imageWeights,
	zoomBetween,
	zoomAhead,
	zoomLead,
	IMAGE_ZOOM_AHEAD,
	IMAGE_ZOOM_AHEAD_INPUT,
	boxMargins,
	IMAGE_FADE_BYTES,
	dataBox,
	reachMargins,
	type DataBox,
	type Reach,
	type Margins,
	widenScales,
	type ImageRect
} from './pan-image';

/** How long the pointer rests over a chart before its pan image is drawn ahead, ms. */
const IMAGE_PREP_DELAY_MS = 150;
/**
 * The longest a chart holds its last frame for a scale's first domain
 * (#chartWaitsForDomains): a result normally lands in a few frames, and a
 * table that fails or is empty gives none.
 */
const DOMAIN_WAIT_MS = 1000;
/**
 * The longest a chart holds its last frame for a layer's first pipeline
 * (#chartWaitsForPipelines): a compile normally lands in a frame or two.
 */
const PIPELINE_WAIT_MS = 1000;

/** Frames after a zoom in which no pan image is drawn whole (~250 ms at 120 Hz). */
const IMAGE_AFTER_ZOOM_FRAMES = 30;

/** Frames between two whole draws of a chart's image, at least. */
const IMAGE_WHOLE_APART_FRAMES = 30;

/** The most a frame's step of a zoom's end counts toward the input's speed (logs of the span). */
const IMAGE_INPUT_RATE_MOST = 0.08;

/**
 * Bytes of a chart's frame uniforms (FrameUniforms in ScaleTemplateSystem):
 * resolution, range, DPR, facet index, null colour; the plot's origin and
 * the cell's size for layers in the margins; the Other colour.
 */
export const FRAME_UNIFORM_BYTES = 96;

/** The null and Other colour without a theme to read (fjader's grey), as the shader takes it. */
const DEFAULT_MISSING_RGBA = [0.5, 0.5, 0.5, 1] as const;

/** Number of color stops per ramp slot. Shared with ColorScaleState for bakeGradient(). */
export const COLOR_RAMP_RESOLUTION = 256;

// =============================================================================
// TYPE INTERFACES
// =============================================================================

interface ChartConfig {
	chartId: string;
	canvas: HTMLCanvasElement;
	zIndex: number;
	/** This cell's DISPLAY position in the facet grid. */
	facetIndex: number;
	/**
	 * The facet BandScaleState itself, not its id.
	 *
	 * An id would mean a registry lookup, and a facet scale is not in the
	 * registry by the time this matters: ScaleRegistry.deregisterChart deletes
	 * it from scaleUsage and storage when its chart-id usage hits zero, which a
	 * faceted container always triggers when it stops being one chart and
	 * becomes a grid. The instance survives — the container and the cells hold
	 * it — but nothing can look it up. Holding the reference is what makes the
	 * per-cell facet value resolvable at all.
	 */
	facetScale: FacetScaleRef | null;
	/** Last _version whose value was written into this chart's uniform. */
	_facetVersion: number;
	/** The facet id last written into this chart's uniform (debugCharts); -1 before. */
	_facetId: number;
	visible: boolean;
	context: GPUCanvasContext;
	contextConfigured: boolean;
	layers: Map<string, LayerConfig>;
	renderPlan: LayerConfig[];
	needsPlanRebuild: boolean;
	xScaleId: string | null;
	yScaleId: string | null;
	frameUniformsBuffer: GPUBuffer | null;
	perFrameBindGroup: GPUBindGroup | null;
	msaa: { texture: GPUTexture; view: GPUTextureView } | null;
	/**
	 * The chart's layers as RUNS of one sample count, in drawing order: where
	 * each ends in `renderPlan` (exclusive) and its samples (the coordinator's,
	 * or 1). Cut only where a layer that avoids multisampling meets one that
	 * requires it, so z-order is exact and a scatter's dots are never
	 * multisampled. One run for most charts. Decided with the render plan.
	 */
	runEnds: number[];
	runSamples: number[];
	/**
	 * Where a multisampled run that is not the chart's first is resolved,
	 * before it is laid over what the canvas holds. Made when first needed.
	 */
	scratch: { texture: GPUTexture; view: GPUTextureView; bindGroup: GPUBindGroup } | null;
	/**
	 * The canvas texture this chart last rendered into, destroyed once the
	 * canvas hands out a different one (#acquireCanvasTexture).
	 */
	lastCanvasTexture: GPUTexture | null;
	/** The chart's pass descriptors, by what they draw to; built once, their views set each frame. */
	passToCanvasClear: GPURenderPassDescriptor | null;
	passResolveToCanvas: GPURenderPassDescriptor | null;
	passToCanvasLoad: GPURenderPassDescriptor | null;
	passToScratch: GPURenderPassDescriptor | null;
	/**
	 * The plot area within the canvas, in CSS pixels. The canvas covers the
	 * whole cell; marks draw in this rectangle only (see plot-viewport.ts).
	 */
	plotRect: PlotRect;
	/** `plotRect` in device pixels, as the pass sets it. Updated with the frame uniforms. */
	viewport: PlotViewport;
	/** The chart's text atlas, bound in its frame bind group; null binds the stand-ins. */
	textAtlas: AtlasBinding | null;
	/**
	 * This frame's immediates: the chart's scales, entrance and (for a
	 * placement dispatch) rows. Written once per frame before any compute
	 * work, read by the placement kernels and then the render pass.
	 */
	immediates: Float32Array<ArrayBuffer>;
	/** `immediates` as u32, for the rows. */
	immediateRows: Uint32Array<ArrayBuffer>;
	/** Whether both scales were known when `immediates` was written this frame. */
	scalesKnown: boolean;
	_lastRenderFrame: number;
	/** When the chart began waiting for a scale's first domain (#chartWaitsForDomains), or 0. */
	domainWaitSince: number;
	/** When the chart began waiting for a layer's first pipeline (#chartWaitsForPipelines), or 0. */
	pipelineWaitSince: number;
	_isDirty: boolean;
	/** The entrance this chart makes, with reduced motion already applied. */
	entranceMode: EntranceMode;
	/** True once the chart has first drawn data, when its entrance begins. */
	entranceStarted: boolean;
	/**
	 * Drive the entrance while it runs; null before and after. Two curves:
	 * growth eases out (moves from its first frame), opacity is a softer
	 * S-curve, since a fast fade reads as a pop.
	 */
	entranceClock: TransitionClock | null;
	entranceFadeClock: TransitionClock | null;
	/** `[chartId]`, held so the clock's redraw list is not built per frame. */
	entranceCharts: string[];
	/** Waits for the chart's marks' first data; null enters on first draw. */
	entranceGate: EntranceGate | null;
	/** Stops redrawing the chart when its gate opens, for an unregister first. */
	entranceGateOff: (() => void) | null;
	/** The frame uniforms last written, as bytes: what a pan image's are made from. */
	frameUniformData: Float32Array<ArrayBuffer> | null;
	/** Whether a pan gesture is under way on the chart (setPanning). */
	panning: boolean;
	/** Whether the chart's last frame showed its pan image: it may, until its scales rest. */
	imageActive: boolean;
	/**
	 * This frame: the layer shown as its image (its front face), or null; the
	 * face its placement runs for (the front drawn whole, or a renewal's
	 * first frame), whether the front is drawn whole, a renewal's slice (−1).
	 */
	imageUse: LayerConfig | null;
	imageCull: ImageFace | null;
	imageWhole: boolean;
	imageSlice: number;
	/** The x and y domain starts (p1) of the chart's last frame: a pan's velocity. */
	lastP1: Float64Array;
	/** The x and y spans (p3) of the chart's last frame: a zoom under way. */
	lastP3: Float64Array;
	/** How far the zoom went this frame, in logs of the span (the axis zooming most; positive: in); 0 with none. */
	zoomRate: number;
	/**
	 * Where the scales are moving to ([p1, p2, p3] for x then y, gpuTargetInto),
	 * the spans of that last frame, and the last frame they moved: a zoom whose
	 * end is still moving has its next image drawn past it (zoomLead).
	 */
	zoomEnd: Float64Array;
	lastEndP3: Float64Array;
	endMovedFrame: number;
	/** The time it moved before that: input goes on when it has moved twice lately, not once (a double click's reset, one wheel step). */
	endMovedBefore: number;
	/** How far the zoom's end moves a frame while input goes on (logs of the span, smoothed over wheel steps): the input's own speed, which the view's lags. */
	endRate: number;
	/** Where the scales will be when a zoom's next image has been whole a while (gpuAheadInto). */
	zoomAhead: Float64Array;
	/** When the chart's image was last decided, and the frames' interval since (ms, smoothed): frames into seconds. */
	decidedAt: number;
	frameMs: number;
	/**
	 * How far the pointer over the chart can still travel to the screen's
	 * left, right, top and bottom edges (CSS px, setPointer): what a drag can
	 * bring into view. `reachKnown` false: no pointer over it.
	 */
	reach: Float64Array;
	reachKnown: boolean;
	/** Scratch for the pan image's sizing: the data's extent, in its units and in plot px; margins; what a drag can reach. */
	extentX: Float64Array;
	extentY: Float64Array;
	dataBox: DataBox;
	margins: Margins;
	reachBox: DataBox;
	/**
	 * The gesture's reach, fixed at its first frame: the scales then and the
	 * margins a drag from there could need. A drag moves the view 1:1 with the
	 * pointer, so the view cannot go past it however the springs lag behind;
	 * `pressKnown` false outside a gesture.
	 */
	pressScales: Float32Array;
	pressMargins: Margins;
	pressKnown: boolean;
	/** The last frame a zoom moved the chart's scales: with no slices to renew an image, none is drawn whole soon after it. */
	zoomedFrame: number;
	/** The last frame the chart's image was drawn whole: not again soon after (what makes its faces unusable each frame, a mask written as a scale moves, would cost a whole draw a frame). */
	wholeFrame: number;
	/** Whether the image shown last frame was stretched (not exact): shown on until a renewal makes it so. */
	imageStretched: boolean;
	/** The chart's pan image, once a pan has used one. */
	image: ChartImage | null;
	/** The last frame a morph of one of the chart's layers moved its rows. */
	morphedFrame: number;
}

interface LayerConfig {
	id: string;
	draw: (passEncoder: GPURenderPassEncoder) => void;
	markType: string;
	renderer: {
		pipeline: GPURenderPipeline | null;
		perDataBindGroup: GPUBindGroup | null;
		/**
		 * Rebind to what the layer's external buffers are now, and whether each
		 * has one (BaseGPURenderer.syncExternal). Called before its bind group
		 * is set: a group still holding a buffer given up since would make the
		 * submit, and every chart's frame in it, fail. Unset: nothing external.
		 */
		syncExternal?: () => boolean;
		/**
		 * The renderer's pipeline for a pass of `sampleCount` samples, or null
		 * while it is being made (the renderer asks for the plan to be rebuilt
		 * when it is). Without it the layer has `pipeline` alone, made for the
		 * coordinator's sample count.
		 */
		pipelineFor?: (sampleCount: number) => GPURenderPipeline | null;
		/** Moves on anything that changes what the layer draws (a pan image is valid while it holds). */
		contentVersion?: number;
		/**
		 * The pipeline was compiled for other scale types than the chart's now,
		 * and its rebuild has not landed (BaseGPURenderer.scaleTypesStale): the
		 * chart is not drawn this frame (#chartWaitsForPipelines).
		 */
		readonly scaleTypesStale?: boolean;
	};
	/** Whether the layer wants multisampling (layer-msaa.ts). Unset: it requires it. */
	msaa?: MsaaPreference;
	componentId?: string;
	zIndex: number;
	/**
	 * Where the layer stands among those of its z level: lower draws first.
	 * It is its mark's place in declaration order (`ChartConfig.orderFor`),
	 * not the order layers register in: a renderer is created when its mark's
	 * first data arrives and registers once its asynchronous setup ends, so
	 * two marks of one chart registered in either order from one load to the
	 * next.
	 */
	order: number;
	cachedPipeline?: GPURenderPipeline | null;
	/**
	 * Whether the layer's shader reads the chart's x and y scales. False for a
	 * mark that brings scales of its own — parallel coordinates, one per axis —
	 * and so draws in a chart that has no y scale at all. Unset means true.
	 */
	readsChartScales?: boolean;
	/**
	 * Where the layer draws: `plot` (default), through the plot's viewport and
	 * scissor, as marks do; `cell`, through the whole canvas, margins included,
	 * for what sits outside the plot (axes). Its shaders place themselves with
	 * `plotToCell` and `cellToClip`.
	 */
	space?: 'plot' | 'cell';
	/**
	 * Whether, while its chart pans, the layer may be shown as an image of
	 * itself moved with the scales instead of drawn (pan-image.ts): its pixels
	 * depend on the scales only through where things are. Asked each frame.
	 */
	image?: () => boolean;
	/** The slices the layer's image may be drawn in across frames (0: whole), and one's draw. */
	imageSlices?: () => number;
	drawImageSlice?: (pass: GPURenderPassEncoder, slice: number) => boolean;
}

/**
 * One drawing of a chart's pan image: its texture, frame uniforms (the
 * image's size, its range the whole) and group 0, the composite's uniform
 * and group, and the scales it was drawn with.
 */
interface ImageFace {
	rect: ImageRect;
	/** Its texture, kept as it grows (an image's size moves with the pointer and the data): `rect` is the part in use. */
	texture: GPUTexture;
	view: GPUTextureView;
	frameBuffer: GPUBuffer;
	frameGroup: GPUBindGroup;
	params: GPUBuffer;
	/** The chart's immediates it was drawn for, and widened: what it was drawn with. */
	base: Float32Array<ArrayBuffer>;
	scales: Float32Array<ArrayBuffer>;
	scalesRows: Uint32Array<ArrayBuffer>;
	/** The plot's origin on the canvas when it was drawn, device px. */
	plotX: number;
	plotY: number;
	/** What it depends on, as it was when its rows were culled: the layer's content, the shared resources. */
	content: number;
	shared: number;
	/** Whether it holds a whole drawing (false until then, and once dropped). */
	drawn: boolean;
	/** The x and y scale types it was drawn with: another type is another image. */
	typeX: string;
	typeY: string;
	/** The order it became whole in (the newest of two at the view's zoom is shown), and when it was drawn for (ms: a zoom's next image is drawn for a while after). */
	serial: number;
	forTime: number;
}

/**
 * A chart's pan image (pan-image.ts): one layer drawn into a texture of the
 * plot plus a margin, with the chart's scales widened by it, shown while the
 * chart pans or zooms through the scales of each frame (#drawRun's
 * composite). Its faces: those shown, and the next, drawn in slices across
 * frames meanwhile (a renewal), brought into the mix when whole.
 */
interface ChartImage {
	layer: LayerConfig;
	/**
	 * Its faces (IMAGE_FACES at most). Shown by their weights (imageWeights):
	 * the one at the view's zoom alone, or the two the view is between; the
	 * third is free for the next. Through a zoom the view is between two whole
	 * images, the next drawn ahead meanwhile.
	 */
	faces: ImageFace[];
	/** The face shown most: what a pan's renewals and reach are judged by. */
	front: ImageFace | null;
	/** The face a renewal (or the drawing ahead at rest) draws into; null with none. */
	back: ImageFace | null;
	/** A renewal under way: the next slice to draw into `back`, of `slices`; −1: none. */
	next: number;
	slices: number;
	/** The last serial given. */
	serial: number;
	/**
	 * The face that became whole last, while it is brought into the mix
	 * (`admit` 0 → 1 over IMAGE_FADE_FRAMES: the weights without it, then
	 * with); null once in.
	 */
	landing: ImageFace | null;
	admit: number;
	/** This frame's weights, by face; those last written, their buffer. */
	weights: Float32Array<ArrayBuffer>;
	written: Float32Array<ArrayBuffer>;
	/**
	 * How much each face lies under the mix this frame (0..1; written as a
	 * negative weight for a face with none of its own): in a zoom, each face
	 * that can be shown, the one coming in by how far in it is.
	 */
	floor: Float32Array<ArrayBuffer>;
	fade: GPUBuffer | null;
	/** The composite's group, and the faces it was made for (made again when one changes). */
	group: GPUBindGroup | null;
	groupFaces: (ImageFace | null)[];
}

/**
 * A layer draws once its data is bound, and — when it reads the chart's scales
 * — once both are known. One missing a scale draws nothing rather than through
 * a guess; one that never reads them is not held back by their absence.
 */
function layerCanDraw(layer: LayerConfig, chartScalesKnown: boolean): boolean {
	return (
		!!layer.renderer?.perDataBindGroup && (chartScalesKnown || layer.readsChartScales === false)
	);
}

/**
 * Set a layer's data bind group (group 1) in a run, unless it is the one set
 * already; null when the layer is not to draw. Its external buffers are
 * synced first (`syncExternal`), not in its draw: a group set in the pass is
 * used by the submit even when nothing draws with it, and one holding a
 * buffer given up since (a column dropped as a mark's lifecycle is replaced)
 * is rejected with the whole submit, every chart's frame in it. The draw
 * checking for itself, as it does, is too late. Returns the group now set.
 */
export function bindLayerData(
	pass: Pick<GPURenderPassEncoder, 'setBindGroup'>,
	renderer: Pick<LayerConfig['renderer'], 'perDataBindGroup' | 'syncExternal'>,
	current: GPUBindGroup | null
): GPUBindGroup | null {
	if (renderer.syncExternal && !renderer.syncExternal()) return null;
	const group = renderer.perDataBindGroup;
	if (!group) return null;
	if (group !== current) pass.setBindGroup(1, group);
	return group;
}

/** A guide (a grid line, an axis, a plot border) rather than data: it neither enters nor starts the entrance. */
function isGuideLayer(layer: LayerConfig): boolean {
	// Axes and plot borders draw as soon as the scales exist, before any data: not the entrance.
	return (
		layer.markType.startsWith('grid-line-') ||
		layer.markType.startsWith('axis-') ||
		layer.markType === 'plot-border'
	);
}

export interface DataBindingEntry {
	binding: number;
	visibility?: number;
	type?: string;
}

/**
 * What the fixed-timestep loop actually requires of a participant.
 *
 * Four methods and a list of charts to redraw. Notably NOT `id`, `type` or any
 * GPU state: those belong to a scale, and the loop has never read them. Keeping
 * this separate from `ScaleInstance` is what lets a mark drive a transition —
 * a data update it owns, with no scale to hang it on.
 */
export interface AnimatedSource {
	step: () => void;
	updateRenderState: (dt: number) => void;
	isAtRest: () => boolean;
	_markAtRest: () => void;
	/** Applied before the physics step, for sources that consume queued input. */
	_applyInput?: () => void;
	/**
	 * For a source restarted inside the frame, after the loop stepped it: take
	 * this frame's `steps` and render state now (TransitionClock._catchUp).
	 */
	_catchUp?: (steps: number, extrapolationDt: number) => void;
	/** Charts to redraw while this is running. */
	_affectedChartsArray?: string[];
}

interface ScaleInstance extends AnimatedSource {
	id: string;
	type: string;
	constructor: { name: string };
	gpuState?: { domainMin: number; domainMax: number; domainScale: number; p4: number };
	/** What `gpuState`'s domain is counted from (TimeScaleState.gpuOriginNow); absent: 0. */
	gpuOriginNow?: number;
	getConfig?: () => { categoryCount: number; paddingInner: number; paddingOuter: number };
	/** The data's extent in the GPU params' units (LinearScaleState.gpuExtentInto): how far a pan image need reach. */
	gpuExtentInto?: (out: Float64Array) => Float64Array;
	/** The domain being moved toward, [p1, p2, p3] from `at` (LinearScaleState.gpuTargetInto): where a zoom will rest. */
	gpuTargetInto?: (out: Float64Array, at: number) => Float64Array;
	/** The domain as drawn `seconds` from now with no more input, [p1, p2, p3] from `at` (LinearScaleState.gpuAheadInto). */
	gpuAheadInto?: (out: Float64Array, at: number, seconds: number) => Float64Array;
	/** Whether its domain was last changed by a pan or a zoom (LinearScaleState.userDriven), not by its data. */
	userDriven?: boolean;
}

/**
 * A mark's own list of scales, as one uniform the shader indexes: parallel
 * coordinates, one scale per axis. The coordinator fills it on frames the
 * mark's chart draws, through the same writer as a chart's immediates, and
 * uploads only when a value moved.
 */
export interface ScaleBlock {
	scaleIds: readonly string[];
	/** Read each frame, so a renderer that reallocates is followed. */
	buffer: () => GPUBuffer | undefined;
}

/** What the coordinator moves of a time scale (TimeScaleState): its GPU origin, to its query origin. */
interface TimeOriginScale {
	/** Where its marks count their time channels from, read without subscribing. */
	readonly queryOriginNow: number;
	/** Move the GPU origin; whether it moved. */
	setGpuOrigin(seconds: number): boolean;
	/** The charts drawn through the scale. */
	readonly _affectedChartsArray?: readonly string[];
}

interface ScaleBlockEntry extends ScaleBlock {
	/** This frame's params, four floats per scale. */
	view: Float32Array;
	/** What the buffer holds; NaN until the first upload. */
	last: Float32Array;
}

type ComputeWorkFn = (commandEncoder: GPUCommandEncoder) => void;

/**
 * A renderer's placement work for one chart: encode its kernels into the
 * frame's one placement pass, which `open` gives: called only once there is
 * something to dispatch, so a frame in which no work has any opens no pass.
 * Groups 0 (the chart's frame bind group) and 2 (scale resources) are set on
 * it; the work sets its pipelines, its group 1 and the immediates. `immediates` is the chart's for this frame; the work writes its
 * rows into `rows` (x = count, y = first row) and pushes the whole array.
 * `viewport` is the chart's plot, in device pixels (read, never kept).
 */
export type PlacementWorkFn = (
	open: () => GPUComputePassEncoder,
	immediates: Float32Array<ArrayBuffer>,
	rows: Uint32Array<ArrayBuffer>,
	viewport: PlotViewport
) => void;

interface PlacementWork {
	fn: PlacementWorkFn;
	chartId: string;
	/** The renderer whose placement it is: skipped, or run for its image, while the chart pans. */
	owner: unknown;
}

/** A renderer with staged writes (`BaseGPURenderer`): see `stageWrites`. */
interface StagedWriter {
	/** Apply what is staged. */
	flush(): void;
	/** The charts whose frame applies it: a held array, asked each frame. */
	flushCharts(): readonly string[];
}

interface ComputeWork {
	fn: ComputeWorkFn;
	/** The chart whose draw reads the result; the work runs only on frames it draws. */
	chartId: string | null;
}
type FrameCallback = (isAnimating: boolean) => void;

interface GPUCoordinatorConfig {
	msaaSampleCount?: number;
}

/**
 * A scale that carries its slot-table base in its own uploaded config, rather
 * than in the p4 the coordinator refills every frame.
 *
 * It is told its base and decides what to do with it — including whether the
 * base moved at all, which is why nothing here caches what was last handed out.
 */
interface SlotBaseConsumer {
	setSlotBase(base: number): void;
}

/** No fields to pack, for a coordinator without filter groups. */
const NO_FIELDS: readonly FieldActivity[] = [];

/** What the coordinator needs from a facet scale: which id sits at a cell. */
export interface FacetScaleRef {
	idAtSlot(slot: number): number | null;
	/** Bumped whenever the permutation could have moved. */
	readonly _version: number;
}

interface ChartRegistrationConfig {
	zIndex?: number;
	facetIndex?: number;
	facetScale?: FacetScaleRef | null;
	/** How the chart's marks enter when its data first draws. Default 'auto'. */
	entrance?: EntranceMode;
	/** Holds the entrance until the chart's marks have their first data. */
	entranceGate?: EntranceGate | null;
	/** The plot area within the canvas, in CSS pixels. */
	plotRect: PlotRect;
}

/** A chart's entrance starting, for observeEntrances. */
export interface ChartEntrance {
	chartId: string;
	/** The chart's canvas, to find it in the page (a label on an ancestor). */
	canvas: HTMLCanvasElement;
	/** performance.now() when the entrance started. */
	time: number;
}

/**
 * A chart's entrance once the viewer's preference is applied: under reduced
 * motion, 'auto' fades rather than grows. Opacity is not motion, so a fade
 * stays; an author's explicit 'fade' or 'none' is kept as is.
 */
function resolveEntrance(mode: EntranceMode | undefined): EntranceMode {
	const chosen = mode ?? 'auto';
	if (chosen !== 'auto' || typeof matchMedia === 'undefined') return chosen;
	return matchMedia('(prefers-reduced-motion: reduce)').matches ? 'fade' : 'auto';
}

/**
 * One chart's pixels as the coordinator rendered them, for the scale-source
 * parity check. Tightly packed rows in the canvas's own format.
 */
export interface ChartCapture {
	width: number;
	height: number;
	pixels: Uint8Array;
	/** Whether the pass issued any draw. A chart can be blank for two reasons. */
	drew: boolean;
}

interface PendingCapture {
	canvas: HTMLCanvasElement;
	buffer: GPUBuffer;
	width: number;
	height: number;
	bytesPerRow: number;
	drew: boolean;
}

interface CaptureRequest {
	resolve: (captures: Map<HTMLCanvasElement, ChartCapture>) => void;
	reject: (error: unknown) => void;
	copies: PendingCapture[];
}

export interface ChartRegistrationResult {
	setContextReady: () => void;
	/** The plot area moved or resized within the canvas (CSS pixels). */
	setPlotRect: (rect: PlotRect) => void;
	setVisible: (visible: boolean) => void;
	invalidate: () => void;
	remove: () => void;
}

export interface LayerRegistrationResult {
	remove: () => void;
}

interface PipelineResult {
	pipeline: GPURenderPipeline;
	frameLayout: GPUBindGroupLayout;
	dataLayout: GPUBindGroupLayout;
}

// =============================================================================
// HELPER CLASSES
// =============================================================================

/**
 * Rolling average calculator for performance metrics.
 * Filters out negative/invalid values (important for GPU timestamps).
 */
class NonNegativeRollingAverage {
	#total = 0;
	#samples: number[] = [];
	#cursor = 0;
	#numSamples;

	constructor(numSamples: number = 120) {
		this.#numSamples = numSamples;
	}

	addSample(v: number): void {
		if (!Number.isNaN(v) && Number.isFinite(v) && v >= 0) {
			this.#total += v - (this.#samples[this.#cursor] || 0);
			this.#samples[this.#cursor] = v;
			this.#cursor = (this.#cursor + 1) % this.#numSamples;
		}
	}

	get(): number {
		return this.#samples.length > 0 ? this.#total / this.#samples.length : 0;
	}
}

// =============================================================================
// GPU COORDINATOR
// =============================================================================

/**
 * GPUCoordinator manages WebGPU resources and coordinates rendering across charts.
 *
 * Key responsibilities:
 * - WebGPU device/context management
 * - Shared pipeline and resource caching with ref-counting
 * - Registry pattern for tracking renderer → resource ownership
 * - Animation loop with fixed-timestep physics
 * - Scale params into shaders: a chart's as immediates, per pass
 * - Multi-chart render coordination
 */
export class GPUCoordinator {
	// =========================================================================
	// CORE WEBGPU RESOURCES (Raw fields, no $state overhead)
	// =========================================================================
	#device: GPUDevice | null = null;
	#presentationFormat: GPUTextureFormat | null = null;
	#initialized = $state(false);

	// Promise-based initialization (eliminates polling in WebGPUCanvas)
	#readyPromise: Promise<boolean>;
	#resolveReady!: (value: boolean) => void;
	#rejectReady!: (reason: unknown) => void;

	// Timestamp query resources (optional, for GPU timing)
	#canTimestamp = false;

	// =========================================================================
	// RESOURCE REGISTRY (Renderer → Resources tracking)
	// =========================================================================
	// Maps rendererId → Map<resourceKey, {type, key}>
	// This is the single source of truth for "who owns what"
	#rendererRegistry = new Map<
		string,
		// `types`: the scale types an entry was acquired for (releaseRendererTypes).
		Map<string, { type: string; key: string; types: string }>
	>();

	// =========================================================================
	// SHARED RESOURCES (Reference Counted)
	// =========================================================================
	#sharedResources = {
		pipelines: new Map<
			string,
			{ pipeline: GPURenderPipeline; refCount: number; createdAt: number }
		>(), // key -> { pipeline, refCount }
		shaderModules: new Map<
			string,
			{ module: GPUShaderModule; refCount: number; createdAt: number }
		>(), // key -> { module, refCount }
		bindGroupLayouts: new Map<string, { layout: GPUBindGroupLayout; refCount: number }>(), // key -> { layout, refCount }
		computePipelines: new Map<string, { pipeline: GPUComputePipeline; refCount: number }>()
	};

	// =========================================================================
	// CHART MANAGEMENT
	// =========================================================================
	#registeredCharts = new Map<string, ChartConfig>(); // chartId -> chartConfig
	// #msaaCache = new Map(); // chartId -> { texture, view }
	#dirtyChartsArray: ChartConfig[] = [];
	#retainedRenderers = new Map<string, { destroy: () => void }>();
	#pendingReleases: { destroy: () => void }[] = [];
	#msaaSampleCount = 1;

	// =========================================================================
	// ANIMATION SYSTEM
	// =========================================================================
	#animationLoop: AnimationLoop | null = null;
	/**
	 * Everything the fixed-timestep loop is currently driving.
	 *
	 * Scales, and anything else that animates. The loop has only ever used four
	 * methods and a redraw list, so the list was never really about scales — but
	 * the way to JOIN it was, because `addAnimatingScale` allocates a scale
	 * parameter slot, which a mark has no use for. `addAnimatedSource` is the
	 * same list without that step, so a mark can drive a transition of its own
	 * when there is no categorical scale to adopt a clock from.
	 */
	#animatedSources = new Set<AnimatedSource>(); // Set for O(1) membership check
	#animatedSourcesArray: AnimatedSource[] = []; // Array for O(1) iteration (no allocation)
	#scaleRegistry: ScaleRegistry | null = null;
	#filterGroups: FilterGroupRegistry | null = null;

	// =========================================================================
	// HOVER STATE (Keep loop warm while any chart is hovered)
	// =========================================================================
	#hoveredCharts = new Set<string>();

	// =========================================================================
	// VIEWPORT VISIBILITY (IntersectionObserver + Page Visibility API)
	// =========================================================================
	// Whether a chart is worth spending work on: in view (200 px margin) and
	// the page shown. Not whether its canvas gets paint events: an offscreen
	// canvas still paints, and the text atlas waits on that instead, per
	// canvas (AtlasSurface.laidOut in gpu/text/TextAtlas.svelte.ts).
	#visibilityObserver: IntersectionObserver | null = null;
	#observedElements = new Map<string, HTMLElement>(); // chartId -> element
	#visibilityCallbacks = new Map<string, (visible: boolean) => void>();
	#chartIOVisible = new Map<string, boolean>(); // per-chart IO state
	#pageVisible = true;
	#boundPageVisibilityHandler: (() => void) | null = null;
	/** Set by destroy(): an initialize() still waiting for its device then releases it. */
	#destroyed = false;

	// =========================================================================
	// PER-FRAME CALLBACKS (for tooltip scheduling, etc.)
	// =========================================================================
	#frameCallbacks: FrameCallback[] = [];
	#isAnimating = false; // True when scales are actively animating (pan/zoom)

	// =========================================================================
	// PRE-RENDER COMPUTE WORK (M4 decimation, etc.)
	// =========================================================================
	#computeWork = new Map<string, ComputeWork>();
	#scaleBlocks = new Map<string, Set<ScaleBlockEntry>>(); // chartId -> its marks' scale blocks

	// =========================================================================
	// SHARED SCALE RESOURCES (@group(2))
	// =========================================================================
	/**
	 * What every chart and mark shares: colour configs, ramps and palettes,
	 * size configs, and the resolved band slot table. Each buffer is created
	 * once and written on change, so one bind group serves every pass.
	 */
	#scaleResourcesLayout: GPUBindGroupLayout | null = null;
	#scaleResourcesBindGroup: GPUBindGroup | null = null;
	/**
	 * Band identity id -> display slot, shared by every band and point scale at
	 * a per-scale base carried in that scale's p4. This is the `from` half.
	 *
	 * The block layout is owned by identity-slot-packing.ts, which writes it;
	 * see that file rather than a restatement here.
	 */
	#identitySlotBuffer: GPUBuffer | null = null;
	/**
	 * The `to` half. Same size, same per-scale bases, written from the same pack.
	 * The resolve pass mixes the two with each scale's t as an immediate, so a
	 * reorder in flight uploads nothing per frame.
	 */
	#identitySlotBufferTo: GPUBuffer | null = null;
	/**
	 * CPU mirror plus the per-scale bases and versions. Allocation lives in
	 * identity-slot-packing.ts; this class owns only the GPU buffer and the upload.
	 */
	#identitySlots: IdentitySlotState | null = null;
	/** Reused per frame so the hot path allocates nothing. */
	#identitySlotScales: IdentitySlotScale[] = [];
	#identitySlotEntryPool: IdentitySlotScale[] = [];
	/** Index-aligned with #identitySlotScales. Reused; null where not applicable. */
	#slotBaseConsumers: (SlotBaseConsumer | null)[] = [];
	/** Reused for the four-byte config patch. */
	#slotBasePatch = new Uint32Array(1);

	/** What the render stages read: `mix(from, to, t)`, written by compute. */
	#identitySlotResolved: GPUBuffer | null = null;
	#slotResolveBindGroup: GPUBindGroup | null = null;
	/** Built once; encoded on every frame a t or table moves. */
	#slotResolvePassDescriptor: GPUComputePassDescriptor = { label: 'slot-resolve' };
	/** `count`, `t`, `offset` for each block's dispatch, pushed as immediates. */
	#slotResolveImmediates = new ArrayBuffer(RESOLVE_IMMEDIATE_SIZE);
	#slotResolveImmediatesView = new DataView(this.#slotResolveImmediates);

	#scaleIdToInstance = new Map<string, ScaleInstance>(); // scaleId -> scale instance
	/** The same scales as a flat array, for loops that run every frame. */
	#scales: ScaleInstance[] = [];
	/** The time scales among them (#stepTimeOrigins). */
	#timeScales: (ScaleInstance & TimeOriginScale)[] = [];

	#frameId = 0;

	// =========================================================================
	// COLOR BUFFER DECLARATIONS
	// =========================================================================
	// Color scale buffers (group 2, bindings 1-3)
	#colorConfigBuffer: GPUBuffer | null = null; // 64 configs × 48 bytes = 3KB
	/**
	 * The colour configs as written, and as the last submitted frame drew them
	 * (copied at submit when one was written since): a renderer's crossfade
	 * freezes the config its outgoing rows were drawn with
	 * (snapshotColorConfig), which a result's domain may already have
	 * replaced in the buffer by then.
	 */
	#colorWritten = new Uint8Array(MAX_COLOR_SLOTS * COLOR_CONFIG_BYTES);
	#colorDrawn = new Uint8Array(MAX_COLOR_SLOTS * COLOR_CONFIG_BYTES);
	#colorWrittenSinceSubmit = false;
	#colorRampBuffer: GPUBuffer | null = null; // 64 ramps × 256 colors × 16 bytes = 256KB
	#colorPaletteBuffer: GPUBuffer | null = null; // 64 palettes × 32 colors × 16 bytes = 32KB

	// Size scale buffer (group 2, binding 4). UNIFORM, not storage — see
	// SIZE_SCALE_BINDINGS for why, and for what it buys.
	#sizeConfigBuffer: GPUBuffer | null = null; // MAX_SIZE_SLOTS × 16 bytes = 1KB
	#maxSizeSlots = MAX_SIZE_SLOTS;

	// Constants
	#maxColorSlots = MAX_COLOR_SLOTS;
	#rampColorsPerSlot = COLOR_RAMP_RESOLUTION;
	#paletteColorsPerSlot = 32;

	// =========================================================================
	// LAYOUT CACHES
	// =========================================================================
	#frameLayout: GPUBindGroupLayout | null = null;
	#dataLayouts = new Map<string, GPUBindGroupLayout>(); // markType-config -> GPUBindGroupLayout

	// =========================================================================
	// PENDING OPERATIONS
	// =========================================================================
	#pendingScaleMappings = new Map<string, { xScaleId: string; yScaleId: string }>(); // chartId -> { xScaleId, yScaleId }
	#pendingFrameUpdates = new Map<string, { timestamp: number }>(); // chartId -> update params
	#pendingLayers = new Map<string, LayerConfig[]>(); // chartId -> [{ layerConfig, layerId }]
	#topologyUpdateScheduled = false;

	// =========================================================================
	// RENDER LOOP STATE (Zero-Allocation)
	// =========================================================================
	#chartsToRenderArray: ChartConfig[] = []; // Reused array for charts to render
	/** Charts left out of this frame while a layer rebuilds for new scale types: dirty again after. */
	#waitingChartsArray: ChartConfig[] = [];
	/**
	 * This frame's swapchain views, INDEX-ALIGNED with the charts being
	 * rendered, and valid only within one `#coordinatedRender`.
	 *
	 * Acquisition is separated from encoding because `getCurrentTexture` is the
	 * call that can block on the compositor, and doing all of them up front
	 * keeps that out of the middle of command encoding.
	 *
	 * Not a list of `{ chart, view }` pairs. The mapping is 1:1 and dense, so
	 * the chart is already addressable by the same index and the pair was an
	 * object per chart per frame for nothing — under a banner promising zero
	 * allocation. It also carried the GPUTexture, which nothing ever read.
	 *
	 * Deliberately NOT the `#identitySlotEntryPool` idiom, which exists one
	 * function away for a list that is FILTERED — entries there have no
	 * index to align with, so a pooled object is the cheapest thing available.
	 * Here there is an index, so the right number of objects is none.
	 */
	#acquiredViews: (GPUTextureView | null)[] = [];
	#encoderDescriptor = { label: 'frame-encoder' };
	#submitArray: [GPUCommandBuffer | null] = [null]; // Reused array for queue.submit()
	#framesInFlight = 0;
	#maxFramesInFlight = 2; // Double-buffering: allow 2 frames in flight

	// =========================================================================
	// PERFORMANCE TRACKING (used for debugging — accessed via dev console)
	// =========================================================================
	// eslint-disable-next-line no-unused-private-class-members
	#fpsAverage = new NonNegativeRollingAverage(30);
	// eslint-disable-next-line no-unused-private-class-members
	#cpuAverage = new NonNegativeRollingAverage(30);
	// eslint-disable-next-line no-unused-private-class-members
	#gpuAverage = new NonNegativeRollingAverage(30);
	timings = $state({ cpu: '0', fps: '0', gpu: '0' });

	/**
	 * Why the device was lost, or null while there is one. Every chart shows
	 * it (WebGPUCanvas): nothing draws again on this coordinator, and without
	 * it the charts would stand frozen with nothing said. There is no recovery
	 * here: the page is reloaded.
	 */
	lost = $state<string | null>(null);

	#deviceLost(info: GPUDeviceLostInfo): void {
		if (this.#destroyed || info.reason === 'destroyed') return;
		this.lost =
			'The GPU device was lost' +
			(info.message ? ` (${info.message})` : '') +
			'. Reload the page to draw the charts again.';
		console.error(`[fjader] ${this.lost}`);
		this.#animationLoop?.stop();
	}

	/** Start the frame loop if it is idle; never on a lost device, which can draw nothing. */
	#wake(): void {
		if (this.lost !== null) return;
		this.#animationLoop?.requestStart();
	}

	// Promise cache for pipeline creation (prevents "thundering herd")
	#pipelineCreationPromises = new Map<string, Promise<GPURenderPipeline>>();

	// =========================================================================
	// CONSTRUCTOR
	// =========================================================================

	constructor(config: GPUCoordinatorConfig = {}) {
		this.#msaaSampleCount = config.msaaSampleCount ?? 4;

		// Create ready promise (resolved when WebGPU initialization completes)
		// Rejected when it fails, with the reason: a canvas waiting on it then
		// says why (no WebGPU, a missing feature) instead of timing out.
		this.#readyPromise = new Promise((resolve, reject) => {
			this.#resolveReady = resolve;
			this.#rejectReady = reject;
		});
		// A failure with no canvas waiting yet is still reported, by initialize().
		this.#readyPromise.catch(() => {});

		// Create animation loop with callbacks
		this.#animationLoop = new AnimationLoop({
			onPhysicsStep: this.#physicsStep,
			onRender: this.#renderFrame,
			onIdleCheck: this.#idleCheck
		});

		// Viewport visibility observer — shared across all charts.
		// rootMargin provides 200px lookahead so charts pre-warm before scrolling into view.
		if (typeof IntersectionObserver !== 'undefined') {
			this.#visibilityObserver = new IntersectionObserver(
				(entries) => {
					for (const entry of entries) {
						const chartId = (entry.target as HTMLElement).dataset.chartId;
						if (chartId) this.#handleVisibilityChange(chartId, entry.isIntersecting);
					}
				},
				{ rootMargin: '200px' }
			);
		}

		// Page Visibility API — pause all charts when tab is hidden
		if (typeof document !== 'undefined') {
			this.#boundPageVisibilityHandler = () => {
				this.#pageVisible = !document.hidden;
				for (const [chartId, ioVisible] of this.#chartIOVisible) {
					this.#applyVisibility(chartId, this.#pageVisible && ioVisible);
				}
			};
			document.addEventListener('visibilitychange', this.#boundPageVisibilityHandler);
		}
	}

	// =========================================================================
	// INITIALIZATION
	// =========================================================================

	async initialize(): Promise<void> {
		if (this.#initialized) return;

		try {
			await this.#initWebGPU();
			// Destroyed while the device was being requested (a page left before
			// it arrived): destroy() found no device, so release it here.
			if (this.#destroyed) {
				this.#device?.destroy();
				this.#device = null;
				return;
			}
			await this.#initializeScaleBindGroupLayouts();

			this.#initialized = true;
			this.#handleScaleTopologyChange();
			// this.#createColorScaleBuffers();
		} catch (error) {
			console.error('GPUCoordinator initialization failed:', error);
			this.#rejectReady(error);
			throw error;
		}
	}

	async #initWebGPU(): Promise<void> {
		if (typeof window === 'undefined' || typeof navigator === 'undefined') {
			throw new Error('WebGPU initialization attempted server-side');
		}

		if (!navigator.gpu) {
			throw new Error('WebGPU not supported');
		}

		const adapter = await navigator.gpu.requestAdapter({
			powerPreference: 'high-performance'
		});

		if (!adapter) {
			throw new Error('No appropriate GPUAdapter found');
		}

		this.#canTimestamp = adapter.features.has('timestamp-query');

		// Before any pipeline is built. Both resolve kernels declare
		// `requires immediate_address_space`, and a device that cannot compile
		// them produces an invalid pipeline, an encoder poisoned by the dispatch
		// that uses it, and a blank canvas — with only a WGSL feature name to go
		// on. See immediates.ts for why the floor is deliberate.
		if (!immediatesSupported()) {
			throw new Error(IMMEDIATES_MISSING_MESSAGE);
		}
		// Every chart's text is rasterized through HTML-in-Canvas: without it
		// charts would draw with no text, axes included, and nothing would say why.
		if (!htmlInCanvasSupported()) {
			throw new Error(HTML_IN_CANVAS_MISSING_MESSAGE);
		}

		// `timestamp-query` is for timing probes that read this device (the frame
		// probe of /test/dashboard-30); the coordinator itself holds no query set.
		// `subgroups` lets the M4 decimator reduce its binning atomics across a
		// subgroup (M4Decimator); without it, it bins a row at a time.
		const features: GPUFeatureName[] = [];
		if (this.#canTimestamp) features.push('timestamp-query');
		// A draw from an indirect record's first instance: a pan image drawn in
		// slices across frames (pan-image.ts). Without it, drawn whole.
		this.#canSliceDraws = adapter.features.has('indirect-first-instance');
		if (this.#canSliceDraws) features.push('indirect-first-instance');
		if (adapter.features.has('subgroups')) features.push('subgroups');
		this.#device = await adapter.requestDevice({ requiredFeatures: features });

		// Lost for a reason other than destroy(): a driver crash, a GPU process
		// restart, the adapter going away.
		const device = this.#device;
		void device.lost.then((info) => {
			if (this.#device === device) this.#deviceLost(info);
		});

		this.#presentationFormat = navigator.gpu.getPreferredCanvasFormat();

		// Signal that initialization is complete
		this.#resolveReady(true);
	}

	// =========================================================================
	// SHARED SCALE RESOURCES
	// =========================================================================

	/**
	 * Binding 0 was the global scale table; a chart's scales now arrive as
	 * immediates, M4's and parallel coordinates' through their own. The rest
	 * keep their numbers, so no shader that reads them changed.
	 */
	async #initializeScaleBindGroupLayouts(): Promise<void> {
		this.#scaleResourcesLayout = this.#device!.createBindGroupLayout({
			label: 'scale-resources-layout',
			entries: [
				{
					// Binding 1: Color scale configs.
					//
					// Uniform, and visible to the VERTEX stage as well: selection
					// dimming reads a colour scale's slotBase per vertex. As storage
					// it would count against the default 8 storage buffers of every
					// stage that sees it, the placement kernels' included, which
					// sit at 7-8; as a uniform it counts against the separate
					// uniform limit. Same move as binding 4.
					// COMPUTE too: the appearance kernels dim by ordinal colour.
					binding: 1,
					visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT | GPUShaderStage.COMPUTE,
					buffer: { type: 'uniform' }
				},
				{
					// Binding 2: Color ramps (fragment only)
					binding: 2,
					visibility: GPUShaderStage.FRAGMENT, // ← Changed
					buffer: { type: 'read-only-storage' }
				},
				{
					// Binding 3: Ordinal palettes (fragment only)
					binding: 3,
					visibility: GPUShaderStage.FRAGMENT, // ← Changed
					buffer: { type: 'read-only-storage' }
				},
				{
					// Binding 4: Size scale configs (vertex only).
					//
					// Uniform rather than storage. 1 KB of 16-byte configs written on
					// a domain change, which is what uniform buffers are for — and it
					// returns a slot to the vertex stage's storage budget, which sits
					// at the default 8 and has to fit a `from` and a `to` per animated
					// value channel.
					//
					// COMPUTE too: a placement kernel sizes a dot by its size scale.
					binding: 4,
					visibility: GPUShaderStage.VERTEX | GPUShaderStage.COMPUTE,
					buffer: { type: 'uniform' }
				},
				{
					// Binding 5: the RESOLVED slot table — identity id -> where that
					// id is right now. A compute pass writes it once per frame from
					// `from`, `to` and each block's `t`; the render stages read this one
					// buffer and do no interpolation.
					//
					// Storage, where it used to be two uniforms. It costs each stage
					// that sees it one of the default 8 storage buffers (a Rects
					// draw's vertex stage holds 2, this and its record; its placement
					// kernels 7-8) — and in exchange
					// the vec4 packing, the 64 KB uniform binding cap and the
					// 16384-float global ceiling all go away with the address space.
					//
					// `from` and `to` are not here at all any more. They are bound to
					// the compute pipeline, which has its own budget.
					//
					// FRAGMENT as well as VERTEX: band axes resolve a slot in the
					// vertex stage, and ordinal colour resolves its palette rank in
					// the fragment stage. Both read their selection activity, the
					// second half of each block, in the vertex stage.
					// COMPUTE too: placement resolves band slots and reads activity.
					binding: 5,
					visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT | GPUShaderStage.COMPUTE,
					buffer: { type: 'read-only-storage' }
				}
			]
		});

		// Create color scale buffers (must happen before bind group creation)
		this.#createColorScaleBuffers();
		this.#createIdentitySlotBuffer();

		this.#scaleResourcesBindGroup = this.#device!.createBindGroup({
			label: 'scale-resources',
			layout: this.#scaleResourcesLayout,
			entries: [
				{ binding: 1, resource: { buffer: this.#colorConfigBuffer! } },
				{ binding: 2, resource: { buffer: this.#colorRampBuffer! } },
				{ binding: 3, resource: { buffer: this.#colorPaletteBuffer! } },
				{ binding: 4, resource: { buffer: this.#sizeConfigBuffer! } },
				// The resolved slot table, written by the compute pass.
				{ binding: 5, resource: { buffer: this.#identitySlotResolved! } }
			]
		});
	}

	#createColorScaleBuffers(): void {
		const device = this.#device!;

		// ColorConfig buffer: 64 slots × 48 bytes each. A uniform, so the vertex
		// stage can read it without a storage binding — see COLOR_SCALE_BINDINGS.
		this.#colorConfigBuffer = device.createBuffer({
			label: 'ColorConfig uniform',
			size: this.#maxColorSlots * COLOR_CONFIG_BYTES,
			usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
		});

		// Color ramp buffer: 64 slots × 256 colors × 4 floats × 4 bytes
		this.#colorRampBuffer = device.createBuffer({
			label: 'ColorRamp SSBO',
			size: this.#maxColorSlots * this.#rampColorsPerSlot * 4 * 4,
			usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
		});

		// Ordinal palette buffer: 64 slots × 32 colors × 4 floats × 4 bytes
		this.#colorPaletteBuffer = device.createBuffer({
			label: 'OrdinalPalette SSBO',
			size: this.#maxColorSlots * this.#paletteColorsPerSlot * 4 * 4,
			usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
		});

		// Size config buffer: MAX_SIZE_SLOTS slots × 16 bytes each. The size is
		// not just an allocation any more — a uniform array is declared at a fixed
		// length, so the bound buffer must be at least that big or pipeline
		// creation fails. Both come from the same constant.
		this.#sizeConfigBuffer = device.createBuffer({
			label: 'SizeConfig uniform',
			size: this.#maxSizeSlots * 16,
			usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
		});
	}

	/**
	 * Buffers for the slot table and its per-frame resolve.
	 *
	 * `from` and `to` are compute-stage inputs; `resolved` is what the render
	 * stages bind. The pipeline is the shared resolve kernel's, the same one a
	 * mark's morphing channels use.
	 *
	 * Nothing ever dispatches over the permanent empty block, so `resolved`
	 * relies on WebGPU zero-initialising a new buffer for that block's count of
	 * 0 — which the spec guarantees, and which is exactly what a parked scale
	 * must read.
	 */
	#createIdentitySlotBuffer(): void {
		if (this.#identitySlotBuffer) return;
		const device = this.#device!;
		const bytes = IDENTITY_SLOT_CAPACITY * 4;
		this.#identitySlots = createIdentitySlotState(IDENTITY_SLOT_CAPACITY);

		const storage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
		this.#identitySlotBuffer = device.createBuffer({
			label: 'identity-slot-table-from',
			size: bytes,
			usage: storage
		});
		this.#identitySlotBufferTo = device.createBuffer({
			label: 'identity-slot-table-to',
			size: bytes,
			usage: storage
		});
		this.#identitySlotResolved = device.createBuffer({
			label: 'identity-slot-table-resolved',
			size: bytes,
			usage: GPUBufferUsage.STORAGE
		});
		this.#slotResolveBindGroup = device.createBindGroup({
			label: 'slot-resolve-bind-group',
			layout: resolvePipelineFor(device).layout,
			entries: [
				{ binding: 0, resource: { buffer: this.#identitySlotBuffer } },
				{ binding: 1, resource: { buffer: this.#identitySlotBufferTo } },
				{ binding: 2, resource: { buffer: this.#identitySlotResolved } }
			]
		});
	}

	/**
	 * Encode the resolve: one dispatch per block the pack listed, each with its
	 * own `count`, `t` and `offset`.
	 *
	 * A block is listed when its table was rewritten or its `t` moved. Settling
	 * is one of those — t lands on 1 and the table is repacked — so the final
	 * position is resolved without a special case, and a frame where nothing
	 * moved (a pan, a hover, another mark's own animation) dispatches nothing.
	 *
	 * Reads the pack from this same frame: #updateIdentitySlots runs first in
	 * #coordinatedRender, and the list is overwritten by the next pack.
	 */
	#encodeSlotResolve(encoder: GPUCommandEncoder): void {
		const state = this.#identitySlots;
		if (!state) return;
		const { resolves, resolveCount } = state.result;
		if (resolveCount === 0) return;
		// Slots resolved on the GPU this frame (a selection's fade, a band's
		// travel) change what layers read with no upload: a pan image goes stale.
		this.#sharedVersion++;
		this.#count('stale:resolve');

		const immediates = this.#slotResolveImmediatesView;
		const pass = encoder.beginComputePass(this.#slotResolvePassDescriptor);
		pass.setPipeline(resolvePipelineFor(this.#device!).pipeline);
		pass.setBindGroup(0, this.#slotResolveBindGroup!);
		for (let i = 0; i < resolveCount; i++) {
			const block = resolves[i];
			immediates.setUint32(0, block.length, true);
			immediates.setFloat32(4, block.t, true);
			immediates.setUint32(8, block.base, true);
			pass.setImmediates(0, this.#slotResolveImmediates);
			pass.dispatchWorkgroups(Math.ceil(block.length / RESOLVE_WORKGROUP));
		}
		pass.end();
	}

	/**
	 * Pack every band/point scale's slot table into the shared buffer and assign
	 * each one an offset, which #writeScaleParam then writes into its p4.
	 *
	 * Uploads only the range that moved: slot tables change on reorder, not per
	 * frame, so a static chart costs no writeBuffer here, and neither does an
	 * animating one — its `t` goes to the resolve as an immediate. Offsets are
	 * recomputed every call because a scale appearing or disappearing shifts
	 * the ones after it — cheap, since it is a running sum over a handful of
	 * scales.
	 */
	#updateIdentitySlots(): void {
		const state = this.#identitySlots;
		if (!state) return;

		// Collect this frame's band/point scales into the reused array. The
		// packing itself is pure — see identity-slot-packing.ts, which is where the
		// allocator, the capacity fallback and the eviction sweep are tested.
		// Entries are pooled and overwritten in place: this runs every frame, and
		// an object per scale per frame is garbage for nothing.
		const scales = this.#identitySlotScales;
		const pool = this.#identitySlotEntryPool;
		scales.length = 0;
		const consumers = this.#slotBaseConsumers;
		consumers.length = 0;
		for (let i = 0; i < this.#scales.length; i++) {
			const scale = this.#scales[i] as unknown as {
				id: string;
				slots?: SlotSource;
				identityKey?: string | null;
			};
			// Any scale that offers slots wants them packed. It used to gate on
			// band|point, which was the same set at the time; ordinal colour offers
			// them now, and gating on the type would have meant listing every kind
			// here as each migrates.
			const slots = scale.slots;
			if (!slots) continue;
			const entry = (pool[scales.length] ??= { id: '', slots, field: null });
			entry.id = scale.id;
			entry.slots = slots;
			// The field whose activity block this scale's header points at. Every
			// field a scale draws has one, so a selection moves nothing; the
			// registry creates its FieldActivity once (a Map lookup after that).
			const field = scale.identityKey ?? null;
			entry.field = field;
			if (field) this.#filterGroups?.field(field);
			scales.push(entry);
			// Index-aligned with `scales`, so the base can be handed back after
			// packing without searching for the instance again.
			consumers.push(
				(scale as unknown as SlotBaseConsumer).setSlotBase
					? (scale as unknown as SlotBaseConsumer)
					: null
			);
		}

		// Every field follows its live identity here, where nothing is reactive:
		// a reload snaps its fades, a grown dim extends them. Two comparisons a
		// field when nothing moved.
		const registry = this.#filterGroups;
		const fields = registry?.fields ?? NO_FIELDS;
		for (let i = 0; i < fields.length; i++) fields[i].reconcile();

		const { uploadStart, uploadEnd } = packIdentitySlots(
			scales,
			state,
			fields,
			registry?.groupCount ?? 0
		);

		// Hand back the base to any scale that reads it from its own config rather
		// than from p4. A band scale's base is refilled into p4 every frame; an
		// ordinal colour scale's lives in a config uploaded only when the scale
		// changes, so it patches the four bytes itself. Without that a colour
		// scale keeps a base that belonged to it before a neighbour resized, and
		// reads another scale's ranks.
		//
		// Told unconditionally, because whether the base actually moved is the
		// scale's own state to compare — it holds the last one it was given, and
		// an instance that has never received one cannot match. Deduplicating
		// here instead meant a cache of another object's field, on an object
		// owned by neither.
		//
		// Walks the parallel array captured during collection rather than
		// searching #scales per entry: this runs every frame.
		for (let i = 0; i < consumers.length; i++) {
			const scale = consumers[i];
			if (!scale) continue;
			const base = state.offsets.get(scales[i].id);
			if (base === undefined) continue;
			scale.setSlotBase(base);
		}

		if (uploadEnd === 0) return;

		const queue = this.#device!.queue;
		const bytes = uploadStart * 4;
		const size = uploadEnd - uploadStart;
		this.#sharedVersion++;
		this.#count('stale:slots');
		queue.writeBuffer(
			this.#identitySlotBuffer!,
			bytes,
			state.buffer as Float32Array<ArrayBuffer>,
			uploadStart,
			size
		);
		queue.writeBuffer(
			this.#identitySlotBufferTo!,
			bytes,
			state.bufferTo as Float32Array<ArrayBuffer>,
			uploadStart,
			size
		);
	}

	/**
	 * Rewrite the frame uniform of any chart whose facet cell now shows a
	 * different id.
	 *
	 * The uniform carries one piece of derived state, the facet id at this cell,
	 * and a facet reorder moves it without touching the chart — nothing
	 * event-driven fires on it. So it is reconciled here instead: one compare per
	 * faceted chart per frame, and a write only on a reorder or a remount. The
	 * rule is `frameUniformIsStale`.
	 */
	#refreshStaleFrameUniforms(): void {
		for (const chart of this.#registeredCharts.values()) {
			if (frameUniformIsStale(chart)) this.updateChartFrameUniforms(chart.chartId);
		}
	}

	/**
	 * One scale's four floats, as every shader reads them: half of a chart's
	 * immediates, M4's x scale, or one axis of a parallel coordinates block.
	 * Written in one place so they cannot disagree about what a scale looks
	 * like to the GPU.
	 */
	#writeScaleParam(scale: ScaleInstance, view: Float32Array, off: number): void {
		if (isCategoricalScale(scale.type)) {
			// BAND SCALE: Write configuration
			const config = scale.getConfig!();

			view[off] = config.categoryCount;
			view[off + 1] = config.paddingInner;
			view[off + 2] = config.paddingOuter;
			// p4: this scale's base offset into the shared band slot table.
			view[off + 3] = this.#identitySlots?.offsets.get(scale.id) ?? IDENTITY_SLOT_EMPTY;
		} else {
			// CONTINUOUS SCALE: Write domain state (linear, time, log, symlog)
			const s = scale.gpuState!;

			view[off] = s.domainMin;
			view[off + 1] = s.domainMax;
			view[off + 2] = s.domainScale;
			view[off + 3] = s.p4; // symlog constant C, 0 for linear/log/time
		}
	}

	/**
	 * Fill a chart's immediates — its x scale's params, then its y scale's — and
	 * say whether it has both.
	 *
	 * Looked up by id on every pass rather than held: the lookup is two Map reads
	 * per chart per frame, and a value asked for each time cannot go stale the
	 * way an index written once did. A chart whose scale is not registered yet
	 * gets false, and the caller draws nothing for it rather than drawing through
	 * a guess.
	 */
	#writeChartScales(chart: ChartConfig, view: Float32Array): boolean {
		return (
			!!chart.xScaleId &&
			!!chart.yScaleId &&
			this.writeScaleParams(chart.xScaleId, view, 0) &&
			this.writeScaleParams(chart.yScaleId, view, 4)
		);
	}

	/**
	 * One scale's four floats into `view` at `offset`, looked up by id. A
	 * chart's draw pass fills its immediates through this, and so does compute
	 * work that pushes a scale of its own — M4 binning by the x scale its chart
	 * draws through. False for a scale that is not registered, and `view` is
	 * left alone. `origin`: the domain counted from it (what the reader's
	 * values are counted from, RendererCommit.originX), not from the scale's.
	 */
	writeScaleParams(scaleId: string, view: Float32Array, offset: number, origin?: number): boolean {
		const scale = this.#scaleIdToInstance.get(scaleId);
		if (!scale) return false;
		this.#writeScaleParam(scale, view, offset);
		if (origin !== undefined && scale.gpuState) {
			const delta = (scale.gpuOriginNow ?? 0) - origin;
			if (delta !== 0) shiftDomain(view, offset, scale.gpuState, delta);
		}
		return true;
	}

	/** A layer's immediates when they are not its chart's (#immediatesFor); its rows over the same bytes. */
	#layerImmediates = new Float32Array(CHART_SCALE_IMMEDIATE_SIZE / 4);
	#layerImmediateRows = new Uint32Array(this.#layerImmediates.buffer);

	/**
	 * The immediates a layer is drawn or placed with (layer-origins.ts): `given`
	 * as they are, or the scratch, filled again for each layer at other
	 * origins than its scales'. `exact`: `given` are the chart's own.
	 */
	#immediatesFor(
		chart: ChartConfig,
		owner: unknown,
		given: Float32Array<ArrayBuffer>,
		exact: boolean
	): Float32Array<ArrayBuffer> {
		const said = owner as Partial<LayerOrigins> | null;
		if (!said?.originsSaid) return given;
		return layerImmediates(
			given,
			this.#layerImmediates,
			said,
			chart.xScaleId ? this.#scaleIdToInstance.get(chart.xScaleId) : undefined,
			chart.yScaleId ? this.#scaleIdToInstance.get(chart.yScaleId) : undefined,
			exact
		);
	}

	/**
	 * Fill a scale block and upload it if any value moved. At rest that is a
	 * compare and no write; during an axis transition, one write of 16 bytes per
	 * scale. A scale not registered yet leaves the buffer as it was.
	 */
	#refreshScaleBlock(block: ScaleBlockEntry): void {
		const buffer = block.buffer();
		if (!buffer) return;
		const { scaleIds, view, last } = block;
		for (let i = 0; i < scaleIds.length; i++) {
			if (!this.writeScaleParams(scaleIds[i], view, i << 2)) return;
		}
		let moved = false;
		for (let i = 0; i < view.length; i++) {
			if (view[i] !== last[i]) {
				moved = true;
				break;
			}
		}
		if (!moved) return;
		this.#device!.queue.writeBuffer(buffer, 0, view as Float32Array<ArrayBuffer>);
		last.set(view);
	}

	/** Debug listeners for chart entrances (observeEntrances). */
	#entranceObservers = new Set<(entrance: ChartEntrance) => void>();

	/**
	 * Listen to every chart's entrance as it starts: when its marks have their
	 * first data and it first draws. For measuring load (how soon charts enter);
	 * returns the unsubscribe. Costs nothing while no one listens.
	 */
	observeEntrances(listener: (entrance: ChartEntrance) => void): () => void {
		this.#entranceObservers.add(listener);
		return () => this.#entranceObservers.delete(listener);
	}

	/**
	 * Begin a chart's entrance on the first pass that draws data in it.
	 *
	 * Per chart, not per mark: every mark in the chart reads the same immediate,
	 * so a bar chart and the line drawn over it enter together. Marks normally
	 * land in one query batch; one landing mid-entrance joins at the current t,
	 * and one landing after it simply appears.
	 *
	 * Started here rather than on registration, so an off-screen chart enters
	 * when it is first drawn, which is when it can be seen.
	 */
	#startEntranceIfDrawing(chart: ChartConfig, scalesKnown: boolean): void {
		// Every mark's first data first, so the chart enters once, whole. Only
		// this chart's marks: a chart sharing a scale that lands later springs
		// the domain to the combined extent, as any later data would.
		const gate = chart.entranceGate;
		if (gate) {
			if (!gate.canEnter) return;
			gate.open();
		}
		const plan = chart.renderPlan;
		let drawing = false;
		for (let i = 0; i < plan.length; i++) {
			// Data marks only: a grid line draws as soon as the scales exist, which
			// is usually before the query has answered, and would start the
			// entrance with nothing in it.
			if (isGuideLayer(plan[i])) continue;
			if (layerCanDraw(plan[i], scalesKnown)) {
				drawing = true;
				break;
			}
		}
		if (!drawing) return;
		chart.entranceStarted = true;
		if (this.#entranceObservers.size > 0) {
			const entrance: ChartEntrance = {
				chartId: chart.chartId,
				canvas: chart.canvas,
				time: performance.now()
			};
			for (const observe of this.#entranceObservers) {
				try {
					observe(entrance);
				} catch (e) {
					console.error('[GPUCoordinator] entrance observer threw:', e);
				}
			}
		}
		if (chart.entranceMode === 'none') return;
		const clock = new TransitionClock({
			loop: this,
			stiffness: ENTRANCE_GROW_STIFFNESS,
			charts: () => chart.entranceCharts,
			onRest: () => {
				if (chart.entranceClock === clock) chart.entranceClock = null;
			}
		});
		chart.entranceClock = clock;
		// Ease-out: growth should move from its first frame.
		clock.restartEaseOut();
		const fade = new TransitionClock({
			loop: this,
			stiffness: ENTRANCE_FADE_STIFFNESS,
			charts: () => chart.entranceCharts,
			onRest: () => {
				if (chart.entranceFadeClock === fade) chart.entranceFadeClock = null;
			}
		});
		chart.entranceFadeClock = fade;
		// From rest: a soft S-curve for opacity.
		fade.restart();
	}

	/**
	 * The entrance immediates: x = growth, y = a growing mark's opacity, z = a
	 * fading mark's opacity. The mode is folded in here, so a mark only says
	 * whether it grows or fades.
	 */
	#writeEntrance(chart: ChartConfig, view: Float32Array): void {
		// Before the entrance starts the chart draws nothing, so 0 is never
		// seen; after it, the clocks are gone and everything is at 1.
		const idle = chart.entranceStarted ? 1 : 0;
		const grow = chart.entranceClock ? chart.entranceClock.t : idle;
		const fade = chart.entranceFadeClock ? chart.entranceFadeClock.t : idle;
		const mode = chart.entranceMode;
		view[8] = mode === 'auto' ? grow : 1;
		view[9] = mode === 'fade' ? fade : 1;
		view[10] = mode === 'none' ? 1 : fade;
		view[11] = 0;
	}

	// =========================================================================
	// READBACK (test-only)
	// =========================================================================

	/**
	 * Configure canvases so the coordinator can copy from them. Test-only: set
	 * it before the charts mount, since a canvas reads it when it configures
	 * its context. Production leaves canvas usage at the default.
	 */
	readbackEnabled = false;

	#captureRequest: CaptureRequest | null = null;

	/**
	 * Render every chart once more and read back what it drew.
	 *
	 * Why here and not from the page. A WebGPU canvas's texture expires once it
	 * is presented, and `createImageBitmap` on the element after that returned
	 * transparent pixels for every chart while all of them were on screen. The
	 * copy has to be encoded in the frame that draws, so the coordinator does it.
	 *
	 * Charts that do not render in that frame — hidden, or not configured yet —
	 * are absent from the map.
	 */
	captureCharts(): Promise<Map<HTMLCanvasElement, ChartCapture>> {
		if (!this.readbackEnabled) {
			return Promise.reject(new Error('captureCharts needs readbackEnabled set before mount.'));
		}
		if (this.#captureRequest) {
			return Promise.reject(new Error('A capture is already pending.'));
		}
		return new Promise((resolve, reject) => {
			this.#captureRequest = { resolve, reject, copies: [] };
			for (const chartId of this.#registeredCharts.keys()) this.invalidateChart(chartId);
		});
	}

	/** Encode one chart's copy, right after its pass. Runs only while capturing. */
	#encodeCapture(
		encoder: GPUCommandEncoder,
		chart: ChartConfig,
		drew: boolean,
		copies: PendingCapture[]
	): void {
		const texture = chart.context.getCurrentTexture();
		const { width, height } = texture;
		// copyTextureToBuffer wants rows aligned to 256 bytes.
		const bytesPerRow = Math.ceil((width * 4) / 256) * 256;
		const buffer = this.#device!.createBuffer({
			label: `capture-${chart.chartId}`,
			size: bytesPerRow * height,
			usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
		});
		encoder.copyTextureToBuffer({ texture }, { buffer, bytesPerRow }, [width, height]);
		copies.push({ canvas: chart.canvas, buffer, width, height, bytesPerRow, drew });
	}

	/** Map the frame's copies once it is submitted, and hand them over. */
	async #resolveCapture(request: CaptureRequest): Promise<void> {
		try {
			const captures = new Map<HTMLCanvasElement, ChartCapture>();
			await Promise.all(request.copies.map((c) => c.buffer.mapAsync(GPUMapMode.READ)));
			for (const c of request.copies) {
				const padded = new Uint8Array(c.buffer.getMappedRange());
				const rowBytes = c.width * 4;
				const pixels = new Uint8Array(rowBytes * c.height);
				for (let row = 0; row < c.height; row++) {
					pixels.set(
						padded.subarray(row * c.bytesPerRow, row * c.bytesPerRow + rowBytes),
						row * rowBytes
					);
				}
				c.buffer.unmap();
				c.buffer.destroy();
				captures.set(c.canvas, { width: c.width, height: c.height, pixels, drew: c.drew });
			}
			request.resolve(captures);
		} catch (error) {
			request.reject(error);
		}
	}

	// =========================================================================
	// ANIMATION LOOP CALLBACKS
	// =========================================================================

	/**
	 * Physics step - called at fixed rate (360Hz).
	 * Steps all animated scales.
	 */
	#physicsCallbacks: (() => void)[] = [];

	/** Physics steps taken since the last frame was rendered, and that frame's extrapolation. */
	#stepsThisFrame = 0;
	#extrapolationDt = 0;

	#physicsStep = (): void => {
		this.#stepsThisFrame++;
		const len = this.#animatedSourcesArray.length;
		for (let i = 0; i < len; i++) {
			this.#animatedSourcesArray[i].step();
		}
		for (let i = 0; i < this.#physicsCallbacks.length; i++) {
			this.#physicsCallbacks[i]();
		}
	};

	/**
	 * Render frame - called once per RAF with extrapolation time.
	 * Updates render state and triggers GPU render.
	 */

	#renderFrame = (extrapolationDt: number): void => {
		// GPU back-pressure: skip render if too many frames are queued
		if (this.#framesInFlight >= this.#maxFramesInFlight) {
			return;
		}

		// 1. Apply any accumulated input (zoom, etc.)
		for (let i = 0; i < this.#animatedSourcesArray.length; i++) {
			this.#animatedSourcesArray[i]._applyInput?.();
		}

		// 2. Update render state with extrapolation for ALL scales first
		this.#extrapolationDt = extrapolationDt;
		const len = this.#animatedSourcesArray.length;
		for (let i = 0; i < len; i++) {
			this.#animatedSourcesArray[i].updateRenderState(extrapolationDt);
		}

		// 3. Gather charts to render BEFORE removing rested scales
		const chartArray = this.#chartsToRenderArray;
		chartArray.length = 0;
		const currentRenderId = this.#frameId;

		// Add charts affected by animated scales
		for (let i = 0; i < this.#animatedSourcesArray.length; i++) {
			const scale = this.#animatedSourcesArray[i];
			const affected = scale._affectedChartsArray;

			if (affected) {
				const affectedLen = affected.length;
				for (let j = 0; j < affectedLen; j++) {
					const chartId = affected[j];
					const chart = this.#registeredCharts.get(chartId);

					if (chart && chart._lastRenderFrame !== currentRenderId) {
						if (chart.visible && chart.contextConfigured) {
							// Waiting: not marked rendered, or with no frame rendered the
							// frame id would not move and it would never be gathered again.
							if (this.#chartWaitsForPipelines(chart)) {
								this.#waitingChartsArray.push(chart);
							} else {
								chart._lastRenderFrame = currentRenderId;
								chartArray.push(chart);
							}
						}
					}
				}
			}
		}

		// Add dirty charts (from resize, data updates, etc.)
		const dirtyLen = this.#dirtyChartsArray.length;
		for (let i = 0; i < dirtyLen; i++) {
			const chart = this.#dirtyChartsArray[i];

			if (!chart._isDirty) continue; // Removed or already processed
			chart._isDirty = false;

			if (chart._lastRenderFrame !== currentRenderId) {
				if (chart.visible && chart.contextConfigured) {
					if (this.#chartWaitsForPipelines(chart)) {
						this.#waitingChartsArray.push(chart);
					} else {
						chart._lastRenderFrame = currentRenderId;
						chartArray.push(chart);
					}
				}
			}
		}
		this.#dirtyChartsArray.length = 0;
		// Left out while a layer rebuilds: drawn in the first frame they can be,
		// so dirty again (and the loop stays awake meanwhile).
		const waiting = this.#waitingChartsArray;
		for (let i = 0; i < waiting.length; i++) {
			const chart = waiting[i];
			if (!chart._isDirty) {
				chart._isDirty = true;
				this.#dirtyChartsArray.push(chart);
			}
		}
		waiting.length = 0;

		// 4. Remove scales that are at rest (backwards for safe removal)
		for (let i = this.#animatedSourcesArray.length - 1; i >= 0; i--) {
			const scale = this.#animatedSourcesArray[i];

			if (scale.isAtRest()) {
				// Swap and pop removal (O(1))
				this.#animatedSources.delete(scale);
				const last = this.#animatedSourcesArray.pop()!;
				if (i < this.#animatedSourcesArray.length) {
					this.#animatedSourcesArray[i] = last;
				}
				// Removed BEFORE it is told, so a source that restarts itself from
				// its rest callback rejoins rather than being dropped right after.
				// Iterating backwards, a rejoin appends past `i` and is not revisited.
				scale._markAtRest();
			}
		}

		// 5. Render if needed
		// A pan image drawn ahead of a pan runs in frames of its own, with no
		// chart drawn (#encodePrep).
		if (chartArray.length > 0 || this.#prep !== null) {
			this.#coordinatedRender(chartArray);
		}
		// The steps counted are this frame's: a frame skipped for back-pressure
		// (above) leaves them for the next one, as it leaves the clocks.
		this.#stepsThisFrame = 0;

		// 5b. Process deferred renderer releases (after render so new frame is submitted)
		if (this.#pendingReleases.length > 0) {
			for (let i = 0; i < this.#pendingReleases.length; i++) {
				this.#pendingReleases[i].destroy();
			}
			this.#pendingReleases.length = 0;
		}

		// 6. Per-frame callbacks (tooltip scheduling, etc.)
		this.#isAnimating = this.#animatedSources.size > 0;
		const cbLen = this.#frameCallbacks.length;
		for (let i = 0; i < cbLen; i++) {
			this.#frameCallbacks[i](this.#isAnimating);
		}
	};

	/**
	 * Whether a chart waits for a layer's pipeline: one compiled for other
	 * scale types than the chart's now (a type changed: linear to log), whose
	 * rebuild has not landed. Drawn meanwhile, that layer would place the new
	 * scale's params by the old type's logic, so the chart is not drawn at all
	 * (placement, compute, its pass): the canvas keeps its last frame, and the
	 * next frame after the last rebuild draws the new state whole. Its plan
	 * as built: a layer added since compiled for the types it was made under.
	 */
	#chartWaitsForPipelines(chart: ChartConfig): boolean {
		// The plan as it will be drawn: a layer just added (a new scale's grid)
		// asks for its pipeline here, and is seen to have none yet, before the
		// frame takes the canvas (built later in the frame, it was drawn blank).
		if (chart.needsPlanRebuild) this.#buildRenderPlanForChart(chart);
		const plan = chart.renderPlan;
		let compiling = false;
		for (let i = 0; i < plan.length; i++) {
			if (plan[i].renderer.scaleTypesStale) return true;
			if (!plan[i].cachedPipeline) compiling = true;
		}
		// A layer whose first pipeline is still being made: drawn without it,
		// the chart lacks that layer for a frame or two (the grid of a table
		// switched to for the first time). Held, at most PIPELINE_WAIT_MS.
		if (compiling) {
			const now = performance.now();
			if (chart.pipelineWaitSince === 0) chart.pipelineWaitSince = now;
			if (now - chart.pipelineWaitSince < PIPELINE_WAIT_MS) return true;
		} else chart.pipelineWaitSince = 0;
		return this.#chartWaitsForDomains(chart);
	}

	/**
	 * Whether a chart waits for a scale's first domain: an axis scale whose
	 * domain is still the constructor's placeholder (LinearScaleState
	 * .domainKnown), as a table switch leaves one for the moment before its
	 * extent lands. Drawn then, the grid and the marks show [0, 100] for a
	 * frame; held, the canvas keeps its last frame. A band axis has no
	 * placeholder and never holds a chart. At most DOMAIN_WAIT_MS: a table
	 * that fails or comes back empty gives no extent, and its chart must not
	 * keep the last table's picture.
	 */
	#chartWaitsForDomains(chart: ChartConfig): boolean {
		// Per frame for every chart: no array, no closure.
		const unknown = this.#domainUnknown(chart.xScaleId) || this.#domainUnknown(chart.yScaleId);
		if (!unknown) {
			chart.domainWaitSince = 0;
			return false;
		}
		const now = performance.now();
		if (chart.domainWaitSince === 0) chart.domainWaitSince = now;
		return now - chart.domainWaitSince < DOMAIN_WAIT_MS;
	}

	#domainUnknown(scaleId: string | null | undefined): boolean {
		if (!scaleId) return false;
		const scale = this.#scaleIdToInstance.get(scaleId) as { domainKnown?: boolean } | undefined;
		return scale?.domainKnown === false;
	}

	/**
	 * Idle check - return true if animation should stop.
	 */
	#idleCheck = (): boolean => {
		return (
			this.#prep === null &&
			this.#animatedSources.size === 0 &&
			this.#dirtyChartsArray.length === 0 &&
			this.#hoveredCharts.size === 0 &&
			this.#pendingReleases.length === 0
		);
	};

	// =========================================================================
	// RENDER PIPELINE
	// =========================================================================

	#coordinatedRender(chartsNeedingRender: ChartConfig[]): void {
		// PHASE 1: EARLY TEXTURE ACQUISITION
		const numCharts = chartsNeedingRender.length;
		const views = this.#acquiredViews;
		for (let i = 0; i < numCharts; i++) {
			const chart = chartsNeedingRender[i];
			views[i] = (
				this.offscreenFrames ? this.#offscreenTexture(chart) : this.#acquireCanvasTexture(chart)
			).createView();
		}
		// Drop any tail left by a frame that rendered more charts than this one,
		// so a grid shrinking from forty cells to two stops holding thirty-eight
		// views of swapchain textures the browser has already moved on from. The
		// live entries are overwritten above rather than cleared, since every one
		// of them is reassigned before it is read.
		for (let i = numCharts; i < views.length; i++) views[i] = null;

		// STAGED WRITES, before anything below reads a renderer's buffers or
		// state: the slot table (a morphed write may start a band transition),
		// the scale blocks (a parallel mark's scales are a buffer its write
		// makes), the render plan and the entrance (whether a chart draws data).
		this.#flushStaged();
		// A write applied above may have restarted a clock (a data transition,
		// a band's slots), after this frame's steps and render state: it takes
		// them now, or this frame draws it at t = 0 and a result per frame
		// never lets it move.
		const sources = this.#animatedSourcesArray;
		for (let i = 0; i < sources.length; i++) {
			sources[i]._catchUp?.(this.#stepsThisFrame, this.#extrapolationDt);
		}

		// PHASE 2: CPU WORK (Scale buffer updates)
		this.#updateIdentitySlots();
		this.#refreshStaleFrameUniforms();
		for (let i = 0; i < numCharts; i++) {
			const blocks = this.#scaleBlocks.get(chartsNeedingRender[i].chartId);
			if (blocks) for (const block of blocks) this.#refreshScaleBlock(block);
		}

		// PHASE 2b: EACH CHART'S IMMEDIATES, before any compute work.
		// The placement kernels read the chart's scales and entrance, and so does
		// its render pass, from the same bytes. Starting the entrance happens
		// here too, once per chart: it decides from the render plan whether the
		// chart is drawing data yet, so the plan is built first.
		for (let i = 0; i < numCharts; i++) {
			const chart = chartsNeedingRender[i];
			if (chart.needsPlanRebuild) this.#buildRenderPlanForChart(chart);
			const known = this.#writeChartScales(chart, chart.immediates);
			if (!chart.entranceStarted) this.#startEntranceIfDrawing(chart, known);
			this.#writeEntrance(chart, chart.immediates);
			// A render pass reads no rows.
			chart.immediateRows[12] = 0;
			chart.immediateRows[13] = 0;
			chart.scalesKnown = known;
		}

		// PHASE 3: GPU COMMAND ENCODING
		const commandEncoder = this.#device!.createCommandEncoder(this.#encoderDescriptor);

		// PHASE 3a: PRE-RENDER COMPUTE
		// The slot resolve goes first: registered compute work may read a band
		// scale, and everything in the render passes below reads `resolved`.
		this.#encodeSlotResolve(commandEncoder);

		// Work tied to a chart runs only when that chart is in this frame's draw
		// list, which stamped it with this frame's id. Its output buffers keep the
		// last result in between, and the next frame that draws the chart runs
		// the work first, in this same encoder.
		if (this.#computeWork.size > 0) {
			for (const work of this.#computeWork.values()) {
				if (work.chartId !== null) {
					const chart = this.#registeredCharts.get(work.chartId);
					if (chart?._lastRenderFrame !== this.#frameId) continue;
				}
				work.fn(commandEncoder);
			}
		}

		// The entity steps, after the masks above: a filter's change finds its rows.
		this.#entityWork.encode(commandEncoder, this.#registeredCharts, this.#frameId);

		// The morphs, after the work above: a decimator's output is an input a
		// morph may one day read, never the other way round.
		this.#morphWork.encode(
			commandEncoder,
			this.#registeredCharts,
			this.#frameId,
			this.#noteMorphed
		);

		// PHASE 3a': PAN IMAGES. After the morphs (a chart whose rows moved shows
		// none), before placement (a layer shown as its image skips its own, or
		// runs it for the image).
		// What made every pan image stale since the last frame, for a saved log.
		if (this.tableColumns.writes !== this.#seenColumnWrites) {
			this.#seenColumnWrites = this.tableColumns.writes;
			this.#count('stale:columns');
		}
		if (this.tableMasks.writes !== this.#seenMaskWrites) {
			this.#seenMaskWrites = this.tableMasks.writes;
			this.#count('stale:masks');
		}
		for (let i = 0; i < numCharts; i++) this.#decideImage(chartsNeedingRender[i]);

		// PHASE 3b: PLACEMENT. After every resolve above (slots, morphs), which
		// placement reads, and before the render passes, which read its records.
		this.#encodePlacement(commandEncoder, chartsNeedingRender);

		// The pan images drawn this frame (a front whole, a renewal's slice),
		// before the charts' passes lay them out; one drawn ahead of a pan.
		for (let i = 0; i < numCharts; i++) {
			const chart = chartsNeedingRender[i];
			if (chart.imageUse) this.#drawImage(commandEncoder, chart);
		}
		this.#encodePrep(commandEncoder);
		// The chart under the pointer drew (a zoom settling, new data): its
		// image is drawn ahead once it rests again.
		const hovered = this.#prepChart;
		if (hovered && !hovered.panning && hovered._lastRenderFrame === this.#frameId) {
			this.#armPrep();
		}

		const capture = this.#captureRequest;

		for (let i = 0; i < numCharts; i++) {
			const chartConfig = chartsNeedingRender[i];
			const view = views[i]!;

			// A pass a run of one sample count (most charts: one). The chart's
			// immediates were written in phase 2b; a placement dispatch may have
			// left its rows in the array, and they are cleared so every pass sees
			// the bytes phase 2b wrote.
			const scalesKnown = chartConfig.scalesKnown;
			chartConfig.immediateRows[12] = 0;
			chartConfig.immediateRows[13] = 0;
			const runEnds = chartConfig.runEnds;
			const runSamples = chartConfig.runSamples;
			const runs = runEnds.length;
			if (runs === 0) {
				// No layer yet: the canvas is cleared all the same.
				commandEncoder.beginRenderPass(this.#runPassDescriptor(view, chartConfig, 0, 1)).end();
			}
			let from = 0;
			for (let run = 0; run < runs; run++) {
				const samples = runSamples[run];
				const to = runEnds[run];
				let passEncoder = commandEncoder.beginRenderPass(
					this.#runPassDescriptor(view, chartConfig, run, samples)
				);
				this.#drawRun(passEncoder, chartConfig, from, to, scalesKnown);
				if (run > 0 && samples > 1) {
					// Resolved into the scratch: laid over the canvas in a pass at
					// 1 sample, which the next run (at 1 sample) then draws in too.
					passEncoder.end();
					passEncoder = commandEncoder.beginRenderPass(this.#canvasLoadPass(view, chartConfig));
					passEncoder.setPipeline(this.#ensureCompositePipeline());
					passEncoder.setBindGroup(0, chartConfig.scratch!.bindGroup);
					passEncoder.draw(3);
					if (run + 1 < runs) {
						run++;
						this.#drawRun(passEncoder, chartConfig, to, runEnds[run], scalesKnown);
					}
				}
				passEncoder.end();
				from = runEnds[run];
			}

			if (capture) {
				const drew =
					!!chartConfig.perFrameBindGroup &&
					chartConfig.renderPlan.some((layer) => layerCanDraw(layer, scalesKnown));
				this.#encodeCapture(commandEncoder, chartConfig, drew, capture.copies);
			}
		}

		// PHASE 4: SUBMIT
		this.#submitArray[0] = commandEncoder.finish();
		this.#device!.queue.submit(this.#submitArray as [GPUCommandBuffer]);
		// The colour configs this frame drew with: a crossfade freezes from these.
		if (this.#colorWrittenSinceSubmit) {
			this.#colorDrawn.set(this.#colorWritten);
			this.#colorWrittenSinceSubmit = false;
		}
		// What was retired may go: the commands that could read it are submitted.
		if (this.#retiredBuffers.length > 0) this.#destroyRetired();
		// Between frames: what follows a GPU origin (the guides' values, the
		// params) is all at the new one in the next.
		this.#stepTimeOrigins();

		if (capture) {
			this.#captureRequest = null;
			void this.#resolveCapture(capture);
		}

		this.#framesInFlight++;
		this.#device!.queue.onSubmittedWorkDone().then(() => {
			this.#framesInFlight--;
		});

		this.#frameId++;
	}

	// =========================================================================
	// RESOURCE ACQUISITION (Registry Pattern)
	// =========================================================================

	/**
	 * Acquire pipeline resources for a renderer.
	 * Tracks acquisition in registry for proper cleanup.
	 *
	 * @param {string} rendererId - Unique renderer identifier
	 * @param {string} markType - Mark type (dots, rects, etc.)
	 * @param {object} scaleTypes - {x: string, y: string}
	 * @param {string} markShaderCode - Mark-specific shader code
	 * @param {array} vertexBufferLayout - Vertex buffer layout
	 * @param {array} dataBindingConfig - Data binding configuration
	 * @param {object} [rendererDefinition] - Optional declarative renderer definition
	 * @returns {Promise<{pipeline, frameLayout, dataLayout}>}
	 */
	async acquirePipeline(
		rendererId: string,
		markType: string,
		scaleTypes: { x: string; y: string },
		markShaderCode: string,
		vertexBufferLayout: GPUVertexBufferLayout[],
		dataBindingConfig: DataBindingEntry[],
		rendererDefinition: RendererDefinition,
		/**
		 * The samples of the pass the pipeline is for; the coordinator's by
		 * default, and never more than it. The shader is shared between counts.
		 */
		sampleCount: number = this.#msaaSampleCount
	): Promise<PipelineResult> {
		if (!rendererDefinition) {
			throw new Error(
				`acquirePipeline requires a rendererDefinition for mark type '${markType}'. ` +
					"Define the renderer's semantic concepts (position/extent) and placeholders."
			);
		}
		if (!rendererId) throw new Error('acquirePipeline requires a rendererId');

		// Generate stable resource key (includes scale types and renderer definition)
		const topologySuffix = `${scaleTypes.x}-${scaleTypes.y}`;
		const defSuffix = `-${rendererDefinition.x?.concept || 'none'}-${rendererDefinition.y?.concept || 'none'}`;
		const resourceKey = `${markType}-${topologySuffix}${defSuffix}`;

		// Prepare local registry for this renderer
		if (!this.#rendererRegistry.has(rendererId)) {
			this.#rendererRegistry.set(rendererId, new Map());
		}
		const localRegistry = this.#rendererRegistry.get(rendererId)!;

		// --- Acquire Shader (with idempotency check) ---
		let shaderModule: GPUShaderModule | undefined;
		const shaderLookupKey = `shader:${resourceKey}`;

		if (localRegistry.has(shaderLookupKey)) {
			// Already owned by this renderer - get reference without incrementing refCount
			const cached = this.#sharedResources.shaderModules.get(resourceKey);
			if (!cached) {
				// Defensive: global cache inconsistent, clear local entry
				localRegistry.delete(shaderLookupKey);
			} else {
				shaderModule = cached.module;
			}
		}

		if (!shaderModule) {
			// Create/Get and increment RefCount
			// Pass rendererDefinition and markType to generateShader
			const templateResult = scaleTemplateSystem.generateShader(
				scaleTypes,
				markShaderCode,
				rendererDefinition,
				markType
			);
			shaderModule = await this.#getOrCreateSharedShader(resourceKey, templateResult.shaderCode);
			localRegistry.set(shaderLookupKey, {
				type: 'shader',
				key: resourceKey,
				types: topologySuffix
			});
		}

		// --- Acquire Layouts ---
		const frameLayout = this.#getOrCreateFrameLayout();
		const dataLayout = this.#getOrCreateDataLayout(markType, dataBindingConfig);

		// --- Acquire Pipeline (with idempotency check) ---
		let pipeline: GPURenderPipeline | undefined;
		// A pipeline is for one sample count; the coordinator's keeps the key
		// every pipeline had.
		const samples = Math.min(sampleCount, this.#msaaSampleCount) > 1 ? this.#msaaSampleCount : 1;
		const pipelineKey =
			samples === this.#msaaSampleCount ? resourceKey : `${resourceKey}-s${samples}`;
		const pipelineLookupKey = `pipeline:${pipelineKey}`;

		if (localRegistry.has(pipelineLookupKey)) {
			const cached = this.#sharedResources.pipelines.get(pipelineKey);
			if (!cached) {
				localRegistry.delete(pipelineLookupKey);
			} else {
				pipeline = cached.pipeline;
			}
		}

		if (!pipeline) {
			// Create/Get and increment RefCount
			// Note: pipelineLayout created inside callback to avoid waste when cached
			pipeline = await this.#getOrCreateSharedPipeline(pipelineKey, async () => {
				const pipelineLayout = this.#device!.createPipelineLayout({
					label: `${pipelineKey}-pipeline-layout`,
					bindGroupLayouts: [frameLayout, dataLayout, this.#scaleResourcesLayout!],
					// The same for every render pipeline, so it adds no cache
					// permutations — and it has to be: a draw needs every declared
					// byte set, and the pass sets exactly this many.
					immediateSize: CHART_SCALE_IMMEDIATE_SIZE
				});

				return this.#device!.createRenderPipeline({
					label: `${pipelineKey}-pipeline`,
					layout: pipelineLayout,
					vertex: {
						module: shaderModule!,
						entryPoint: 'vertexMain',
						buffers: vertexBufferLayout || []
					},
					fragment: {
						module: shaderModule!,
						entryPoint: 'fragmentMain',
						targets: [
							{
								format: this.#presentationFormat!,
								blend: {
									color: {
										srcFactor: 'one',
										dstFactor: 'one-minus-src-alpha',
										operation: 'add'
									},
									alpha: {
										srcFactor: 'one',
										dstFactor: 'one-minus-src-alpha',
										operation: 'add'
									}
								}
							}
						]
					},
					primitive: { topology: 'triangle-list' },
					multisample: { count: samples }
				});
			});

			localRegistry.set(pipelineLookupKey, {
				type: 'pipeline',
				key: pipelineKey,
				types: topologySuffix
			});
		}

		return { pipeline, frameLayout, dataLayout };
	}

	/**
	 * Acquire a placement kernel's compute pipeline: its WGSL through the same
	 * scale templates as the renderer's draw (`generateShader`, the same
	 * definition and scale types), so the kernel places rows with exactly the
	 * code the draw used to. Groups 0 and 2 are the render pipelines' own
	 * layouts; group 1 is the kernel's. Immediates are the chart's, the same
	 * size as every render pipeline's. Shared and refcounted like render
	 * pipelines, released with the renderer.
	 */
	async acquireComputePipeline(
		rendererId: string,
		kernelType: string,
		scaleTypes: { x: string; y: string },
		kernelCode: string,
		dataBindingConfig: DataBindingEntry[],
		rendererDefinition: RendererDefinition,
		entryPoint = 'placeMain'
	): Promise<{ pipeline: GPUComputePipeline; dataLayout: GPUBindGroupLayout }> {
		if (!rendererId) throw new Error('acquireComputePipeline requires a rendererId');
		const defSuffix = `-${rendererDefinition.x?.concept || 'none'}-${rendererDefinition.y?.concept || 'none'}`;
		const resourceKey = `${kernelType}-${scaleTypes.x}-${scaleTypes.y}${defSuffix}`;
		if (!this.#rendererRegistry.has(rendererId)) this.#rendererRegistry.set(rendererId, new Map());
		const localRegistry = this.#rendererRegistry.get(rendererId)!;
		const dataLayout = this.#getOrCreateDataLayout(kernelType, dataBindingConfig);

		const lookupKey = `compute:${resourceKey}`;
		const owned = localRegistry.has(lookupKey)
			? this.#sharedResources.computePipelines.get(resourceKey)
			: undefined;
		if (owned) return { pipeline: owned.pipeline, dataLayout };

		let entry = this.#sharedResources.computePipelines.get(resourceKey);
		if (entry) {
			entry.refCount++;
		} else {
			const { shaderCode } = scaleTemplateSystem.generateShader(
				scaleTypes,
				kernelCode,
				rendererDefinition,
				kernelType
			);
			const module = this.#device!.createShaderModule({ label: resourceKey, code: shaderCode });
			const layout = this.#device!.createPipelineLayout({
				label: `${resourceKey}-layout`,
				bindGroupLayouts: [this.#getOrCreateFrameLayout(), dataLayout, this.#scaleResourcesLayout!],
				immediateSize: CHART_SCALE_IMMEDIATE_SIZE
			});
			const pipeline = await this.#device!.createComputePipelineAsync({
				label: resourceKey,
				layout,
				compute: { module, entryPoint }
			});
			// The renderer may have been released while this awaited (a mark that
			// mounted and unmounted): its registry is gone, nothing would release
			// a count taken now, so take none. Its caller drops the result.
			if (this.#rendererRegistry.get(rendererId) !== localRegistry) {
				return { pipeline, dataLayout };
			}
			// Another acquire may have finished while this one awaited.
			entry = this.#sharedResources.computePipelines.get(resourceKey);
			if (entry) entry.refCount++;
			else {
				entry = { pipeline, refCount: 1 };
				this.#sharedResources.computePipelines.set(resourceKey, entry);
			}
		}
		localRegistry.set(lookupKey, {
			type: 'computePipeline',
			key: resourceKey,
			types: `${scaleTypes.x}-${scaleTypes.y}`
		});
		return { pipeline: entry.pipeline, dataLayout };
	}

	/**
	 * Release all resources tracked for a specific renderer ID.
	 * Called by BaseGPURenderer.destroy()
	 */
	releaseRenderer(rendererId: string): void {
		const localRegistry = this.#rendererRegistry.get(rendererId);
		if (!localRegistry) return;

		for (const res of localRegistry.values()) this.#releaseEntry(res);

		this.#rendererRegistry.delete(rendererId);
	}

	/**
	 * Release what a renderer acquired for one pair of scale types, and nothing
	 * else: a compile superseded by a newer one (other types) gives back its own
	 * pipeline, shader and kernels, while the newer compile's stay held.
	 */
	releaseRendererTypes(rendererId: string, scaleTypes: { x: string; y: string }): void {
		const localRegistry = this.#rendererRegistry.get(rendererId);
		if (!localRegistry) return;
		const types = `${scaleTypes.x}-${scaleTypes.y}`;
		for (const [lookupKey, res] of localRegistry) {
			if (res.types !== types) continue;
			this.#releaseEntry(res);
			localRegistry.delete(lookupKey);
		}
	}

	#releaseEntry(res: { type: string; key: string }): void {
		if (res.type === 'computePipeline') {
			const entry = this.#sharedResources.computePipelines.get(res.key);
			if (entry && --entry.refCount <= 0) this.#sharedResources.computePipelines.delete(res.key);
		} else if (res.type === 'pipeline') {
			this.#releaseSharedPipeline(res.key);
		} else if (res.type === 'shader') {
			this.#releaseSharedShader(res.key);
		}
	}

	// =========================================================================
	// INTERNAL REF-COUNTING (Private)
	// =========================================================================

	async #getOrCreateSharedPipeline(
		key: string,
		createFn: () => Promise<GPURenderPipeline>
	): Promise<GPURenderPipeline> {
		// Fast path: Check cache first
		const existing = this.#sharedResources.pipelines.get(key);
		if (existing) {
			existing.refCount++;
			return existing.pipeline;
		}

		// In-flight path: Return existing promise if creation is already in progress
		// This eliminates the "thundering herd" problem - all concurrent requests
		// for the same pipeline share a single creation promise
		if (this.#pipelineCreationPromises.has(key)) {
			const pipeline = await this.#pipelineCreationPromises.get(key)!;
			// After await completes, increment refCount on the now-cached pipeline
			const cached = this.#sharedResources.pipelines.get(key);
			if (cached) {
				cached.refCount++;
				return cached.pipeline;
			}
			return pipeline;
		}

		// Cold path: Create new pipeline and cache the promise
		const creationPromise = (async () => {
			try {
				const pipeline = await createFn();
				this.#sharedResources.pipelines.set(key, {
					pipeline,
					refCount: 1,
					createdAt: Date.now()
				});
				return pipeline;
			} finally {
				// Clean up promise cache regardless of success/failure
				this.#pipelineCreationPromises.delete(key);
			}
		})();

		this.#pipelineCreationPromises.set(key, creationPromise);
		return creationPromise;
	}

	#releaseSharedPipeline(key: string): void {
		const resource = this.#sharedResources.pipelines.get(key);
		if (!resource) return;

		resource.refCount--;
		if (resource.refCount <= 0) {
			this.#sharedResources.pipelines.delete(key);
		}
	}

	async #getOrCreateSharedShader(key: string, code: string): Promise<GPUShaderModule> {
		const existing = this.#sharedResources.shaderModules.get(key);
		if (existing) {
			existing.refCount++;
			return existing.module;
		}

		const module = this.#device!.createShaderModule({ code });
		this.#sharedResources.shaderModules.set(key, {
			module,
			refCount: 1,
			createdAt: Date.now()
		});
		return module;
	}

	#releaseSharedShader(key: string): void {
		const resource = this.#sharedResources.shaderModules.get(key);
		if (!resource) return;

		resource.refCount--;
		if (resource.refCount <= 0) {
			this.#sharedResources.shaderModules.delete(key);
		}
	}

	// =========================================================================
	// SCALE REGISTRATION
	// =========================================================================

	setScaleRegistry(scaleRegistry: ScaleRegistry): void {
		this.#scaleRegistry = scaleRegistry;
	}

	/**
	 * The page's filter groups, whose field activity the packer writes into the
	 * identity slot table. Their fades run on this loop and redraw the charts
	 * drawing any scale on their field. Set before any selection, so no fade is
	 * created without the loop.
	 */
	setFilterGroups(filterGroups: FilterGroupRegistry): void {
		this.#filterGroups = filterGroups;
		filterGroups.setAnimation(this, (key, out) =>
			this.#scaleRegistry ? this.#scaleRegistry.chartsDrawingField(key, out) : out
		);
	}

	registerScale(scaleId: string, scaleType: string = 'linear'): void {
		if (!this.#initialized) return;
		this.#handleScaleTopologyChange();
	}

	unregisterScale(scaleId: string): void {
		this.#handleScaleTopologyChange();
	}

	scheduleTopologyUpdate(): void {
		if (this.#topologyUpdateScheduled) return;
		this.#topologyUpdateScheduled = true;

		queueMicrotask(() => {
			this.#topologyUpdateScheduled = false;
			this.#handleScaleTopologyChange();
		});
	}

	#handleScaleTopologyChange(): void {
		if (!this.#scaleRegistry) return;

		const usageMap = this.#scaleRegistry.scaleUsage;
		if (!usageMap || typeof usageMap[Symbol.iterator] !== 'function') return;

		// Clear and rebuild: every scale with an id — positional scales, and
		// ordinal colour, whose slots the packer needs too. The id map is only
		// looked up with a chart's x and y scale ids, so a colour scale in it is
		// never mistaken for a positional one.
		//
		// The redraw list is NOT rebuilt here any more. It belongs to the
		// registry, derived from the same usage map this reads, and a scale asks
		// for it. Copying it from a second owner is how it went stale.
		trackScalesById(usageMap.keys() as unknown as Iterable<ScaleInstance>, this.#scaleIdToInstance);

		this.#scales = [...this.#scaleIdToInstance.values()];
		// The time scales, whose GPU origin follows their query origin (#stepTimeOrigins).
		this.#timeScales = this.#scales.filter(
			(scale): scale is ScaleInstance & TimeOriginScale =>
				typeof (scale as Partial<TimeOriginScale>).queryOriginNow === 'number'
		);
	}

	// =========================================================================
	// COLOR SCALE API
	// =========================================================================

	/**
	 * Write a ColorConfig struct to the config buffer.
	 *
	 * @param {number} slot - Config slot index (0-63)
	 * @param {ArrayBuffer} configData - 48-byte config struct from ColorScaleState
	 */
	writeColorConfig(slot: number, configData: ArrayBufferLike): void {
		if (!this.#colorConfigBuffer) {
			console.warn('[GPUCoordinator] Color config buffer not initialized');
			return;
		}

		if (slot < 0 || slot >= this.#maxColorSlots) {
			console.warn(`[GPUCoordinator] Invalid color config slot: ${slot}`);
			return;
		}

		const byteOffset = slot * COLOR_CONFIG_BYTES;
		this.#sharedVersion++;
		this.#count('stale:config');
		this.#device!.queue.writeBuffer(this.#colorConfigBuffer, byteOffset, configData);
		this.#colorWritten.set(
			new Uint8Array(configData, 0, Math.min(configData.byteLength, COLOR_CONFIG_BYTES)),
			byteOffset
		);
		this.#colorWrittenSinceSubmit = true;
	}

	/**
	 * A copy of colour config `slot` as the last submitted frame drew it, in a
	 * slot of its own (allocated from the scale registry): what a crossfade's
	 * outgoing rows are coloured by while the scale's own config moves on.
	 * Null when no slot is free (the caller snaps instead). The config's ramp
	 * and palette are referenced by offset, not copied. Release it with
	 * releaseColorSnapshot.
	 */
	snapshotColorConfig(slot: number): number | null {
		if (!this.#colorConfigBuffer || slot < 0 || slot >= this.#maxColorSlots) return null;
		const copy = this.#scaleRegistry?.tryAllocateColorSlot() ?? null;
		if (copy === null) return null;
		const from = slot * COLOR_CONFIG_BYTES;
		const bytes = this.#colorDrawn.slice(from, from + COLOR_CONFIG_BYTES);
		this.writeColorConfig(copy, bytes.buffer);
		return copy;
	}

	/** Give back a slot snapshotColorConfig gave. */
	releaseColorSnapshot(slot: number): void {
		this.#scaleRegistry?.releaseColorSlot(slot);
	}

	/**
	 * Patch one colour config's `slotBase` — the four bytes that move when the
	 * packer shifts this scale's block in the shared slot table.
	 *
	 * Separate from `writeColorConfig` because the rest of the struct is written
	 * when the SCALE changes, while the base moves whenever a NEIGHBOURING scale
	 * resizes. The scale calls this itself; the coordinator owns the buffer, not
	 * the decision.
	 */
	writeColorConfigSlotBase(slot: number, base: number): void {
		if (!this.#colorConfigBuffer) return;
		if (slot < 0 || slot >= this.#maxColorSlots) {
			console.warn(`[GPUCoordinator] Invalid color config slot: ${slot}`);
			return;
		}
		this.#slotBasePatch[0] = base;
		this.#sharedVersion++;
		this.#count('stale:config');
		this.#device!.queue.writeBuffer(
			this.#colorConfigBuffer,
			slot * COLOR_CONFIG_BYTES + COLOR_CONFIG_SLOT_BASE_OFFSET,
			this.#slotBasePatch
		);
		this.#colorWritten.set(
			new Uint8Array(this.#slotBasePatch.buffer, this.#slotBasePatch.byteOffset, 4),
			slot * COLOR_CONFIG_BYTES + COLOR_CONFIG_SLOT_BASE_OFFSET
		);
		this.#colorWrittenSinceSubmit = true;
	}

	/**
	 * Write a 256-color gradient ramp to the ramp buffer.
	 *
	 * @param {number} slot - Ramp slot index (0-63)
	 * @param {Float32Array} rampData - 1024 floats (256 colors × RGBA)
	 */
	writeColorRamp(slot: number, rampData: Float32Array<ArrayBuffer>): void {
		if (!this.#colorRampBuffer) {
			console.warn('[GPUCoordinator] Color ramp buffer not initialized');
			return;
		}

		if (slot < 0 || slot >= this.#maxColorSlots) {
			console.warn(`[GPUCoordinator] Invalid color ramp slot: ${slot}`);
			return;
		}

		// Each slot = 256 colors × 4 floats × 4 bytes = 4096 bytes
		const byteOffset = slot * this.#rampColorsPerSlot * 4 * 4;
		this.#sharedVersion++;
		this.#count('stale:config');
		this.#device!.queue.writeBuffer(this.#colorRampBuffer, byteOffset, rampData);
	}

	/**
	 * Write a 32-color ordinal palette to the palette buffer.
	 *
	 * @param {number} slot - Palette slot index (0-63)
	 * @param {Float32Array} paletteData - 128 floats (32 colors × RGBA)
	 */
	writeColorPalette(slot: number, paletteData: Float32Array<ArrayBuffer>): void {
		if (!this.#colorPaletteBuffer) {
			console.warn('[GPUCoordinator] Color palette buffer not initialized');
			return;
		}

		if (slot < 0 || slot >= this.#maxColorSlots) {
			console.warn(`[GPUCoordinator] Invalid color palette slot: ${slot}`);
			return;
		}

		// Each slot = 32 colors × 4 floats × 4 bytes = 512 bytes
		const byteOffset = slot * this.#paletteColorsPerSlot * 4 * 4;
		this.#sharedVersion++;
		this.#count('stale:config');
		this.#device!.queue.writeBuffer(this.#colorPaletteBuffer, byteOffset, paletteData);
	}

	/**
	 * Write a SizeConfig struct to the size config buffer.
	 *
	 * @param {number} slot - Config slot index (0-63)
	 * @param {ArrayBuffer} configData - 16-byte config struct from SizeScaleState
	 */
	writeSizeConfig(slot: number, configData: ArrayBufferLike): void {
		if (!this.#sizeConfigBuffer) {
			console.warn('[GPUCoordinator] Size config buffer not initialized');
			return;
		}

		if (slot < 0 || slot >= this.#maxSizeSlots) {
			console.warn(`[GPUCoordinator] Invalid size config slot: ${slot}`);
			return;
		}

		const byteOffset = slot * 16;
		this.#sharedVersion++;
		this.#count('stale:config');
		this.#device!.queue.writeBuffer(this.#sizeConfigBuffer, byteOffset, configData);
	}

	// =========================================================================
	// ANIMATED SCALE MANAGEMENT
	// =========================================================================

	/**
	 * Join the loop.
	 *
	 * For a scale, prefer `addAnimatingScale`, which also makes sure the scale
	 * is registered, so its params can be found by id. Anything that is not a scale —
	 * a mark driving its own data transition — has no such slot and wants this.
	 */
	addAnimatedSource(source: AnimatedSource): void {
		if (!this.#animatedSources.has(source)) {
			this.#animatedSources.add(source);
			this.#animatedSourcesArray.push(source);
		}
		this.#wake();
	}

	removeAnimatedSource(source: AnimatedSource): void {
		if (this.#animatedSources.delete(source)) {
			const idx = this.#animatedSourcesArray.indexOf(source);
			if (idx !== -1) {
				const lastItem = this.#animatedSourcesArray.pop()!;
				if (idx < this.#animatedSourcesArray.length) {
					this.#animatedSourcesArray[idx] = lastItem;
				}
			}
		}
	}

	addAnimatingScale(scale: ScaleInstance): void {
		if (!this.#scaleIdToInstance.has(scale.id)) {
			this.registerScale(scale.id, 'linear');
			if (!this.#scaleIdToInstance.has(scale.id)) {
				console.error(`Scale ${scale.id} still not registered after auto-register`);
				return;
			}
		}

		// Registered; the rest is just joining the loop.
		this.addAnimatedSource(scale);
	}

	removeAnimatingScale(scale: ScaleInstance): void {
		this.removeAnimatedSource(scale);
	}

	// =========================================================================
	// CHART REGISTRATION
	// =========================================================================

	/**
	 * Mark a chart as hovered - keeps animation loop warm for instant response.
	 * @param {string} chartId
	 */
	setChartHovered(chartId: string): void {
		this.#hoveredCharts.add(chartId);
		this.#wake();
	}

	/**
	 * Mark a chart as no longer hovered.
	 * @param {string} chartId
	 */
	setChartUnhovered(chartId: string): void {
		this.#hoveredCharts.delete(chartId);
		// Loop will stop on its own via idle check if nothing else is active
	}

	/**
	 * Register a callback to be called once per animation frame.
	 * Callback receives { isAnimating: boolean } — true when scales are actively
	 * animating (pan/zoom), useful for skipping non-essential work like tooltips.
	 */
	addFrameCallback(fn: FrameCallback): void {
		this.#frameCallbacks.push(fn);
	}

	removeFrameCallback(fn: FrameCallback): void {
		const idx = this.#frameCallbacks.indexOf(fn);
		if (idx !== -1) this.#frameCallbacks.splice(idx, 1);
	}

	addPhysicsCallback(fn: () => void): void {
		this.#physicsCallbacks.push(fn);
	}

	removePhysicsCallback(fn: () => void): void {
		const idx = this.#physicsCallbacks.indexOf(fn);
		if (idx !== -1) this.#physicsCallbacks.splice(idx, 1);
	}

	registerChart(
		chartId: string,
		canvas: HTMLCanvasElement,
		config: ChartRegistrationConfig
	): ChartRegistrationResult {
		if (this.#registeredCharts.has(chartId)) {
			console.warn(`Chart ${chartId} already registered, updating config`);
		}

		const chartConfig: ChartConfig = {
			chartId,
			canvas,
			zIndex: config.zIndex || 0,
			facetIndex: config.facetIndex ?? 0,
			facetScale: config.facetScale ?? null,
			_facetVersion: -1,
			_facetId: -1,
			visible: true,
			context: canvas.getContext('webgpu')!,
			contextConfigured: false,
			layers: new Map(),
			renderPlan: [],
			needsPlanRebuild: true,
			xScaleId: null,
			yScaleId: null,
			frameUniformsBuffer: null,
			perFrameBindGroup: null,
			msaa: null,
			runEnds: [],
			runSamples: [],
			scratch: null,
			lastCanvasTexture: null,
			passToCanvasClear: null,
			passResolveToCanvas: null,
			passToCanvasLoad: null,
			passToScratch: null,
			plotRect: { ...config.plotRect },
			viewport: emptyPlotViewport(),
			textAtlas: null,
			immediates: new Float32Array(CHART_SCALE_IMMEDIATE_SIZE / 4),
			immediateRows: new Uint32Array(0),
			scalesKnown: false,
			_lastRenderFrame: -1,
			domainWaitSince: 0,
			pipelineWaitSince: 0,
			_isDirty: false,
			entranceMode: resolveEntrance(config.entrance),
			entranceStarted: false,
			entranceClock: null,
			entranceFadeClock: null,
			frameUniformData: null,
			panning: false,
			imageActive: false,
			imageUse: null,
			imageCull: null,
			imageWhole: false,
			imageSlice: -1,
			lastP1: new Float64Array([NaN, NaN]),
			lastP3: new Float64Array([NaN, NaN]),
			zoomRate: 0,
			zoomEnd: new Float64Array(6),
			lastEndP3: new Float64Array([NaN, NaN]),
			endMovedFrame: -Infinity,
			endMovedBefore: -Infinity,
			endRate: 0,
			zoomAhead: new Float64Array(6),
			decidedAt: NaN,
			frameMs: 1000 / 120,
			reach: new Float64Array(4),
			reachKnown: false,
			extentX: new Float64Array(2),
			extentY: new Float64Array(2),
			dataBox: { x0: 0, x1: 0, y0: 0, y1: 0 },
			margins: { left: 0, right: 0, top: 0, bottom: 0 },
			reachBox: { x0: 0, x1: 0, y0: 0, y1: 0 },
			pressScales: new Float32Array(16),
			pressMargins: { left: 0, right: 0, top: 0, bottom: 0 },
			pressKnown: false,
			zoomedFrame: -Infinity,
			wholeFrame: -Infinity,
			imageStretched: false,
			image: null,
			morphedFrame: -1,
			entranceCharts: [chartId],
			entranceGate: config.entranceGate ?? null,
			entranceGateOff: null
		};
		chartConfig.immediateRows = new Uint32Array(chartConfig.immediates.buffer);

		this.#registeredCharts.set(chartId, chartConfig);
		// The gate opens on a mark's data or a timeout, neither of which need
		// redraw this chart. Without a frame the entrance would wait for one.
		// After the chart is registered: a gate already open (its marks' data
		// came before the canvas was ready) calls back at once, and
		// invalidateChart ignores a chart it doesn't know, so subscribing first
		// lost that frame and the chart never drew.
		chartConfig.entranceGateOff =
			chartConfig.entranceGate?.onOpen(() => this.invalidateChart(chartId)) ?? null;

		// Observe canvas for viewport visibility
		if (this.#visibilityObserver) {
			canvas.dataset.chartId = chartId;
			this.#visibilityObserver.observe(canvas);
			this.#observedElements.set(chartId, canvas);
			this.#chartIOVisible.set(chartId, true); // assume visible until IO fires
		}

		const pendingMapping = this.#pendingScaleMappings.get(chartId);
		if (pendingMapping) {
			this.setChartScaleMapping(chartId, pendingMapping);
			this.#pendingScaleMappings.delete(chartId);
		}

		const pendingLayerList = this.#pendingLayers.get(chartId);
		if (pendingLayerList) {
			for (const layerConfig of pendingLayerList) {
				chartConfig.layers.set(layerConfig.id, layerConfig);
			}
			chartConfig.needsPlanRebuild = true;
			this.#pendingLayers.delete(chartId);
		}

		return {
			setContextReady: () => {
				const chart = this.#registeredCharts.get(chartId);
				if (chart) {
					chart.contextConfigured = true;
					this.#processPendingFrameUpdates(chartId);
					// Ensure frame resources exist and trigger initial render.
					// Pending layers/mappings were applied in registerChart, but
					// earlier invalidateChart calls were no-ops (chart not ready).
					this.updateChartFrameUniforms(chartId);
					this.invalidateChart(chartId);
				}
			},
			setPlotRect: (rect: PlotRect) => {
				const cfg = this.#registeredCharts.get(chartId);
				if (!cfg) return;
				const r = cfg.plotRect;
				if (r.x === rect.x && r.y === rect.y && r.width === rect.width && r.height === rect.height)
					return;
				r.x = rect.x;
				r.y = rect.y;
				r.width = rect.width;
				r.height = rect.height;
				this.updateChartFrameUniforms(chartId);
				this.invalidateChart(chartId);
			},
			setVisible: (visible: boolean) => {
				const cfg = this.#registeredCharts.get(chartId);
				if (cfg && cfg.visible !== visible) {
					cfg.visible = visible;
					this.invalidateChart(chartId);
				}
			},
			invalidate: () => this.invalidateChart(chartId),
			remove: () => this.unregisterChart(chartId)
		};
	}

	unregisterChart(chartId: string): void {
		const chartConfig = this.#registeredCharts.get(chartId);
		if (chartConfig) {
			chartConfig._isDirty = false;
			chartConfig.entranceClock?.stop();
			chartConfig.entranceClock = null;
			chartConfig.entranceFadeClock?.stop();
			chartConfig.entranceFadeClock = null;
			chartConfig.entranceGateOff?.();
			chartConfig.entranceGateOff = null;

			if (chartConfig.frameUniformsBuffer) {
				chartConfig.frameUniformsBuffer.destroy();
			}

			if (chartConfig.msaa) {
				chartConfig.msaa.texture.destroy();
				chartConfig.msaa = null;
			}
			if (chartConfig.scratch) {
				chartConfig.scratch.texture.destroy();
				chartConfig.scratch = null;
			}
			// Dropped, not destroyed: this may run before the frame that took it is presented.
			chartConfig.lastCanvasTexture = null;

			this.#dropImage(chartConfig);
			if (this.#prep?.chart === chartConfig) this.#prep = null;
			if (this.#prepChart === chartConfig) this.#prepChart = null;
			this.#registeredCharts.delete(chartId);
			this.#hoveredCharts.delete(chartId);

			// Stop observing visibility
			const observed = this.#observedElements.get(chartId);
			if (observed && this.#visibilityObserver) {
				this.#visibilityObserver.unobserve(observed);
			}
			this.#observedElements.delete(chartId);
			this.#chartIOVisible.delete(chartId);
			this.#visibilityCallbacks.delete(chartId);

			// const msaa = this.#msaaCache.get(chartId);
			// if (msaa) {
			// 	msaa.texture.destroy();
			// 	this.#msaaCache.delete(chartId);
			// }

			this.#pendingScaleMappings.delete(chartId);
		}
	}

	// =========================================================================
	// VIEWPORT VISIBILITY
	// =========================================================================

	/**
	 * Debug: every transition that starts, and whether it animates or lands at
	 * once (see transition-log). Returns the unsubscribe. Forwards to the
	 * page-wide log: records from every coordinator in the document arrive
	 * here, so filter by chart id.
	 */
	observeTransitions(listener: (record: TransitionRecord) => void): () => void {
		return observeTransitions(listener);
	}

	/** Whether a registered chart is visible: in view (with the 200 px margin) and the page shown. */
	isChartVisible(chartId: string): boolean {
		return this.#registeredCharts.get(chartId)?.visible ?? false;
	}

	/**
	 * Register a callback invoked when a chart's effective visibility changes.
	 * Effective visibility = IntersectionObserver visible AND page visible.
	 * Used by ChartCell to report into the chart's ChartVisibility.
	 */
	setVisibilityCallback(chartId: string, callback: (visible: boolean) => void): () => void {
		this.#visibilityCallbacks.set(chartId, callback);
		// Callbacks hear changes only. One set after the chart was already found
		// off screen would otherwise go on assuming it visible.
		if (this.#registeredCharts.get(chartId)?.visible === false) callback(false);
		return () => this.#visibilityCallbacks.delete(chartId);
	}

	#handleVisibilityChange(chartId: string, ioVisible: boolean): void {
		this.#chartIOVisible.set(chartId, ioVisible);
		this.#applyVisibility(chartId, this.#pageVisible && ioVisible);
	}

	#applyVisibility(chartId: string, visible: boolean): void {
		const cfg = this.#registeredCharts.get(chartId);
		if (!cfg || cfg.visible === visible) return;

		cfg.visible = visible;
		this.#visibilityCallbacks.get(chartId)?.(visible);

		if (visible) {
			// Chart became visible — trigger re-render with current state
			this.invalidateChart(chartId);
		}
	}

	invalidateChart(chartId: string): void {
		const chart = this.#registeredCharts.get(chartId);
		if (chart && !chart._isDirty) {
			chart._isDirty = true;
			this.#dirtyChartsArray.push(chart);
			this.#wake();
		}
	}

	/**
	 * Signal that a mark's renderer should be retained on next unmount.
	 * Called before setup.destroy() so the renderer keeps drawing during replacement.
	 */
	markForRetain(markId: string): void {
		// If a previous retained renderer hasn't been released yet (lifecycle $effect
		// re-ran before the new renderer mounted), queue it for destruction now.
		// Without this, the old entry would be overwritten by the sentinel and leaked.
		const existing = this.#retainedRenderers.get(markId);
		if (existing) {
			this.#pendingReleases.push(existing);
		}
		// Sentinel entry — renderer.onDestroy will replace it with the actual renderer
		this.#retainedRenderers.set(markId, { destroy() {} });
	}

	/**
	 * Check if a mark is flagged for retention, and store its actual renderer.
	 * Called from renderer onDestroy — swaps the sentinel with the real destroyable.
	 */
	retainRenderer(markId: string, destroyable: { destroy: () => void }): boolean {
		if (this.#retainedRenderers.has(markId)) {
			this.#retainedRenderers.set(markId, destroyable);
			return true;
		}
		return false;
	}

	/**
	 * Queue a retained renderer for destruction after the next render cycle.
	 * The old renderer keeps drawing until the new one has rendered a frame.
	 */
	releaseRetained(markId: string): void {
		const retained = this.#retainedRenderers.get(markId);
		if (retained) {
			this.#retainedRenderers.delete(markId);
			this.#pendingReleases.push(retained);
			// Ensure a render cycle runs to process the release
			this.#wake();
		}
	}

	setChartScaleMapping(
		chartId: string,
		{ xScaleId, yScaleId }: { xScaleId: string; yScaleId: string }
	): void {
		const chartConfig = this.#registeredCharts.get(chartId);
		if (!chartConfig) {
			this.#pendingScaleMappings.set(chartId, { xScaleId, yScaleId });
			return;
		}

		const changed = chartConfig.xScaleId !== xScaleId || chartConfig.yScaleId !== yScaleId;

		chartConfig.xScaleId = xScaleId;
		chartConfig.yScaleId = yScaleId;

		// No uniform write here, deliberately. The index this mapping decides is
		// reconciled per frame by #refreshStaleFrameUniforms, which compares the
		// ids a chart holds against the ones its uniform was written for. Pushing
		// it from every writer is what left this one behind.
		if (changed) {
			chartConfig.needsPlanRebuild = true;
			// New scales wait for their first domain afresh (#chartWaitsForDomains):
			// a switch straight from a table that gave none still holds.
			chartConfig.domainWaitSince = 0;
			this.invalidateChart(chartId);
		}
	}

	// =========================================================================
	// FRAME UNIFORMS
	// =========================================================================

	#getOrCreateFrameLayout(): GPUBindGroupLayout {
		if (!this.#frameLayout) {
			this.#frameLayout = this.#device!.createBindGroupLayout({
				label: 'shared-frame-layout',
				entries: [
					{
						// COMPUTE too: the placement kernels' scale code reads the
						// chart's range from here, as its draws do.
						binding: 0,
						visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT | GPUShaderStage.COMPUTE,
						buffer: { type: 'uniform' }
					},
					// The chart's text atlas (text/atlas-bindings.ts). In every
					// pipeline's layout, read only by text shaders.
					{
						binding: ATLAS_TEXTURE_BINDING,
						visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
						texture: { sampleType: 'float' }
					},
					{
						binding: ATLAS_SAMPLER_BINDING,
						visibility: GPUShaderStage.FRAGMENT,
						sampler: { type: 'filtering' }
					},
					{
						binding: ATLAS_ENTRIES_BINDING,
						visibility: GPUShaderStage.VERTEX,
						buffer: { type: 'uniform' }
					}
				]
			});
		}
		return this.#frameLayout;
	}

	#getOrCreateDataLayout(
		markType: string,
		dataBindingConfig: DataBindingEntry[]
	): GPUBindGroupLayout {
		const layoutKey = `${markType}-${JSON.stringify(dataBindingConfig)}`;

		if (!this.#dataLayouts.has(layoutKey)) {
			const layout = this.#device!.createBindGroupLayout({
				label: `${markType}-data-layout`,
				entries: dataBindingConfig.map((config) => ({
					binding: config.binding,
					// visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
					visibility:
						config.visibility !== undefined
							? config.visibility
							: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
					buffer: { type: (config.type || 'read-only-storage') as GPUBufferBindingType }
				}))
			});
			this.#dataLayouts.set(layoutKey, layout);
		}

		return this.#dataLayouts.get(layoutKey)!;
	}

	#createChartFrameResources(chartId: string): void {
		const chartConfig = this.#registeredCharts.get(chartId);
		if (!chartConfig || chartConfig.frameUniformsBuffer) return;

		chartConfig.frameUniformsBuffer = this.#device!.createBuffer({
			size: FRAME_UNIFORM_BYTES,
			usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
			label: `frame-uniforms-${chartId}`
		});

		this.#createChartFrameBindGroup(chartId);
	}

	#createChartFrameBindGroup(chartId: string): void {
		const chartConfig = this.#registeredCharts.get(chartId);
		if (!chartConfig?.frameUniformsBuffer || chartConfig.perFrameBindGroup) return;

		const frameLayout = this.#getOrCreateFrameLayout();
		const atlas = chartConfig.textAtlas ?? this.#atlasStandIns();

		chartConfig.perFrameBindGroup = this.#device!.createBindGroup({
			label: `per-frame-bind-group-${chartId}`,
			layout: frameLayout,
			entries: [
				{
					binding: 0,
					resource: { buffer: chartConfig.frameUniformsBuffer }
				},
				{ binding: ATLAS_TEXTURE_BINDING, resource: atlas.view },
				{ binding: ATLAS_SAMPLER_BINDING, resource: this.#atlasSampler() },
				{ binding: ATLAS_ENTRIES_BINDING, resource: { buffer: atlas.entries } }
			]
		});
	}

	#atlasStandIn: AtlasBinding | null = null;
	#atlasSamplerInstance: GPUSampler | null = null;

	/** A 1×1 texture and a zeroed entry table: what a chart without text binds. */
	#atlasStandIns(): AtlasBinding {
		if (!this.#atlasStandIn) {
			const texture = this.#device!.createTexture({
				label: 'text-atlas-stand-in',
				size: [1, 1],
				format: ATLAS_FORMAT,
				usage: GPUTextureUsage.TEXTURE_BINDING
			});
			const entries = this.#device!.createBuffer({
				label: 'text-atlas-entries-stand-in',
				size: ATLAS_TABLE_BYTES,
				usage: GPUBufferUsage.UNIFORM
			});
			this.#atlasStandIn = { view: texture.createView(), entries };
		}
		return this.#atlasStandIn;
	}

	#atlasSampler(): GPUSampler {
		this.#atlasSamplerInstance ??= this.#device!.createSampler({
			label: 'text-atlas-sampler',
			magFilter: 'linear',
			minFilter: 'linear',
			addressModeU: 'clamp-to-edge',
			addressModeV: 'clamp-to-edge'
		});
		return this.#atlasSamplerInstance;
	}

	/**
	 * Bind `atlas` as `chartId`'s text atlas, or the stand-ins for null. Called
	 * when the atlas is first used and whenever its texture is replaced (it
	 * grew): the frame bind group holds the texture's view, so it is rebuilt.
	 * Writes to the entry table need no call: the buffer stays the same.
	 */
	setChartTextAtlas(chartId: string, atlas: AtlasBinding | null): void {
		const chartConfig = this.#registeredCharts.get(chartId);
		if (!chartConfig) return;
		chartConfig.textAtlas = atlas;
		if (chartConfig.frameUniformsBuffer) {
			chartConfig.perFrameBindGroup = null;
			this.#createChartFrameBindGroup(chartId);
		}
		this.invalidateChart(chartId);
	}

	/**
	 * Write a chart's frame uniforms. The null and Other colours are the
	 * theme's, for every chart alike (ThemeColors: the app's theme, the page's
	 * --fjader-null-color and --fjader-other-color, fjader's grey), resolved
	 * where the page is; `refreshFrameUniforms` writes them again when the
	 * page's colours change.
	 */
	updateChartFrameUniforms(chartId: string): void {
		const chartConfig = this.#registeredCharts.get(chartId);
		if (!chartConfig?.contextConfigured) {
			this.#pendingFrameUpdates.set(chartId, { timestamp: Date.now() });
			return;
		}

		if (!chartConfig.frameUniformsBuffer) {
			this.#createChartFrameResources(chartId);
		}

		const dpr = window.devicePixelRatio || 1;
		const canvas = chartConfig.canvas;

		// The plot's viewport on the cell-sized canvas. Resolution and range are
		// the viewport's own size, so shaders map pixels to clip space within the
		// plot exactly as they did when the canvas was the plot.
		const viewport = computePlotViewport(
			chartConfig.plotRect,
			dpr,
			canvas.width,
			canvas.height,
			chartConfig.viewport
		);
		const resX = viewport.width;
		const resY = viewport.height;

		const rangeMinX = 0;
		const rangeMaxX = viewport.width;
		const rangeMinY = 0; // Top of the plot (screen coords)
		const rangeMaxY = viewport.height;

		const buf = new ArrayBuffer(FRAME_UNIFORM_BYTES);
		const f32 = new Float32Array(buf);
		const u32 = new Uint32Array(buf);

		f32[0] = resX;
		f32[1] = resY;
		f32[2] = rangeMinX;
		f32[3] = rangeMinY;
		f32[4] = rangeMaxX;
		f32[5] = rangeMaxY;
		f32[6] = dpr;
		// f32[7] = padding
		// u32[8], u32[9] = padding (were the chart's scale indices)
		// The facet value this cell renders. The vertex shaders compare their
		// __facet channel against this, and that channel now carries a dim id
		// rather than a cell index — so this has to be the id displayed at this
		// cell, not the cell's position. idAtSlot handles both: with identity it
		// is displayOrder[slot], without it the slot passes through unchanged,
		// which is what makes this a no-op until the facet scale is migrated.
		//
		// Resolved here rather than captured at registration, because registerChart
		// runs once at mount and a reorder moves which id sits at this cell long
		// after. Note this method is event-driven, NOT per frame — #updateIdentitySlots
		// is what notices a facet permutation moving and calls it.
		const facetSlot = chartConfig.facetIndex ?? 0;
		u32[10] = (chartConfig.facetScale?.idAtSlot(facetSlot) ?? facetSlot) >>> 0;
		chartConfig._facetId = u32[10];
		chartConfig._facetVersion = chartConfig.facetScale?._version ?? -1;
		u32[11] = 0; // padding
		const theme = this.#scaleRegistry?.themeColors ?? null;
		f32.set(theme ? theme.resolveRGBA(theme.nullColor) : DEFAULT_MISSING_RGBA, 12);
		// For layers in the margins: the plot's origin on the canvas, and the canvas.
		f32[16] = viewport.x;
		f32[17] = viewport.y;
		f32[18] = canvas.width;
		f32[19] = canvas.height;
		f32.set(theme ? theme.resolveRGBA(theme.otherColor) : DEFAULT_MISSING_RGBA, 20);

		this.#device!.queue.writeBuffer(chartConfig.frameUniformsBuffer!, 0, buf);
		chartConfig.frameUniformData = f32;
		this.#sharedVersion++;
		this.#count('stale:frame');
	}

	/**
	 * Every chart's frame uniforms again: the theme's null or Other colour now
	 * resolves to another colour (a theme switch). One write a chart.
	 */
	refreshFrameUniforms(): void {
		for (const chartId of this.#registeredCharts.keys()) {
			this.updateChartFrameUniforms(chartId);
			this.invalidateChart(chartId);
		}
	}

	#processPendingFrameUpdates(chartId: string): void {
		if (this.#pendingFrameUpdates.has(chartId)) {
			this.updateChartFrameUniforms(chartId);
			this.#pendingFrameUpdates.delete(chartId);
		}
	}

	// =========================================================================
	// LAYER MANAGEMENT
	// =========================================================================

	/** For a layer registered with no place of its own: after those before it. */
	#unplacedLayers = 0;

	registerLayer(chartId: string, layerConfig: Partial<LayerConfig>): LayerRegistrationResult {
		const layerId = layerConfig.id || `layer-${crypto.randomUUID().slice(0, 8)}`;
		const chart = this.#registeredCharts.get(chartId);
		const order = layerConfig.order ?? this.#unplacedLayers++;

		if (!chart) {
			// Queue for when the chart registers (e.g. facet cells registering async)
			if (!this.#pendingLayers.has(chartId)) {
				this.#pendingLayers.set(chartId, []);
			}
			this.#pendingLayers.get(chartId)!.push({
				...layerConfig,
				id: layerId,
				zIndex: layerConfig.zIndex ?? 0,
				order
			} as LayerConfig);

			return {
				remove: () => {
					const pending = this.#pendingLayers.get(chartId);
					if (pending) {
						const idx = pending.findIndex((l) => l.id === layerId);
						if (idx !== -1) pending.splice(idx, 1);
					} else {
						this.unregisterLayer(chartId, layerId);
					}
				}
			};
		}

		chart.layers.set(layerId, {
			...layerConfig,
			id: layerId,
			zIndex: layerConfig.zIndex ?? 0,
			order
		} as LayerConfig);
		chart.needsPlanRebuild = true;
		this.invalidateChart(chartId);

		return {
			remove: () => this.unregisterLayer(chartId, layerId)
		};
	}

	/**
	 * Drop a chart's cached render plan, so the next frame rebuilds it.
	 *
	 * The plan caches one pipeline per layer, read from the renderer when it was
	 * built. A renderer that swaps its pipeline — recompiling for a scale type
	 * that resolved after it started — is otherwise invisible here, and the
	 * chart goes on drawing through the pipeline it cached.
	 */
	rebuildRenderPlan(chartId: string): void {
		const chart = this.#registeredCharts.get(chartId);
		if (!chart) return;
		chart.needsPlanRebuild = true;
		this.invalidateChart(chartId);
	}

	/**
	 * Which scale each chart resolves its axes through.
	 *
	 * A mark's shader reads its chart's scales as immediates, written per pass
	 * from these ids, so a chart pointing at the wrong scale renders through another chart's band layout
	 * and slot table — every id resolving to a slot it does not own. Nothing on
	 * the CPU side shows that: the scale, its domain and its axis are all
	 * correct, and only the pixels are wrong. This is the join between them.
	 */
	debugChartScales(): Array<Record<string, unknown>> {
		const out: Array<Record<string, unknown>> = [];
		for (const chart of this.#registeredCharts.values()) {
			out.push({
				chartId: chart.chartId,
				xScaleId: chart.xScaleId,
				yScaleId: chart.yScaleId,
				layers: [...chart.layers.values()].map((l) => l.markType).join(', ')
			});
		}
		return out;
	}

	/**
	 * Each chart as the frame sees it: whether its entrance started and how
	 * far it has grown and faded in, the frame it last drew, and each layer of
	 * its plan, whether it can draw (a bind group, known scales) and its
	 * instances. For a chart whose axes draw and whose marks do not: which of
	 * these stopped it. A cold path, for test pages.
	 */
	debugCharts(
		/** A name for each chart from its canvas (a test page's case title), or none. */
		nameOf?: (canvas: HTMLCanvasElement) => string | null
	): Array<Record<string, unknown>> {
		const out: Array<Record<string, unknown>> = [];
		for (const chart of this.#registeredCharts.values()) {
			out.push({
				chartId: chart.chartId,
				name: nameOf?.(chart.canvas) ?? null,
				frame: this.#frameId,
				lastRenderFrame: chart._lastRenderFrame,
				scalesKnown: chart.scalesKnown,
				entranceStarted: chart.entranceStarted,
				entranceGrow: chart.entranceClock ? chart.entranceClock.t : null,
				entranceGateOpen: chart.entranceGate ? chart.entranceGate.canEnter : null,
				// A facet cell: its slot, the id its frame uniform holds, and whether
				// that was written against the facet order as it stands.
				facetSlot: chart.facetScale ? chart.facetIndex : null,
				facetIdWritten: chart.facetScale ? chart._facetId : null,
				facetIdNow: chart.facetScale ? chart.facetScale.idAtSlot(chart.facetIndex) : null,
				facetVersion: chart.facetScale ? chart.facetScale._version : null,
				facetVersionWritten: chart.facetScale ? chart._facetVersion : null,
				// What decides whether the placement pass places this chart's rows.
				placements: this.#placementByChart.get(chart.chartId)?.length ?? 0,
				// Registered layers, against the plan below: one registered and not in
				// the plan waits for a rebuild that happens only when the chart renders.
				registeredLayers: [...chart.layers.values()].map((l) => l.markType ?? l.id),
				needsPlanRebuild: chart.needsPlanRebuild,
				pendingLayers: (this.#pendingLayers.get(chart.chartId) ?? []).map(
					(l) => l.markType ?? l.id
				),
				drawable: chart.viewport.drawable,
				frameBindGroup: !!chart.perFrameBindGroup,
				// Whether the chart waits for a layer's rebuild (#chartWaitsForPipelines).
				waitsForPipelines: this.#chartWaitsForPipelines(chart),
				layers: chart.renderPlan.map((layer) => ({
					markType: layer.markType,
					canDraw: layerCanDraw(layer, chart.scalesKnown),
					stale: layer.renderer.scaleTypesStale ?? null,
					scaleTypes:
						(
							layer.renderer as unknown as {
								debugScaleTypes?: () => Record<string, unknown>;
							} | null
						)?.debugScaleTypes?.() ?? null,
					instances:
						(layer.renderer as unknown as { instanceCount?: number } | null)?.instanceCount ?? null,
					// The rows' facet ids (a faceted mark's vertex slot), against facetIdWritten.
					vertexSlots:
						(
							layer.renderer as unknown as {
								debugVertexSlots?: () => Array<{ slot: number; rows: number; values: number[] }>;
							} | null
						)?.debugVertexSlots?.() ?? null
				}))
			});
		}
		return out;
	}

	/**
	 * Every scale the coordinator can write params for, as it sees them.
	 *
	 * The registry's inventory is not this list. The coordinator holds scale
	 * INSTANCES, and one the registry has dropped — destroyed on a refcount
	 * reaching zero while a component still held it — stays here until the next
	 * rebuild. So a chart can resolve an id to an object no inventory of the
	 * registry can show.
	 */
	debugScales(): Array<Record<string, unknown>> {
		return this.#scales.map((instance) => {
			const scale = instance as unknown as {
				id: string;
				name?: string;
				type?: string;
				sourceField?: string;
				isDestroyed?: boolean;
				getConfig?: () => { categoryCount: number };
				slots?: SlotSource;
				gpuState?: { domainMin: number; domainMax: number };
			};
			return {
				id: scale.id,
				// The registry key (a label, a column, `group:<name>`), and a band's column;
				// continuous scales are no one column (time scales share across them).
				key: scale.name,
				field: scale.sourceField ?? null,
				type: scale.type,
				destroyed: scale.isDestroyed ?? false,
				// A continuous scale's domain as the shaders read it: after this
				// frame's updateRenderState, so from a frame callback, what was drawn.
				domain: scale.gpuState ? [scale.gpuState.domainMin, scale.gpuState.domainMax] : null,
				categoryCount: scale.getConfig?.().categoryCount,
				slotBase: this.#identitySlots?.offsets.get(scale.id),
				slots: scale.slots ? Array.from(scale.slots.to).join(', ') : null
			};
		});
	}

	unregisterLayer(chartId: string, layerId: string): void {
		const chart = this.#registeredCharts.get(chartId);
		if (chart?.layers.has(layerId)) {
			chart.layers.delete(layerId);
			chart.needsPlanRebuild = true;
			this.invalidateChart(chartId);
		}
	}

	/**
	 * Draw the layers `from` to `to` of a chart's plan into `passEncoder`,
	 * which has just begun or just drawn something of another layout (the
	 * scratch composite): the pass's viewport, immediates and groups are set
	 * here.
	 *
	 * Marks draw in the plot area: the canvas covers the cell, margins
	 * included. Every pipeline declares the same CHART_SCALE_IMMEDIATE_SIZE
	 * and a draw requires every declared byte to have been set, so the whole
	 * range is pushed, every pass, before the first draw; immediate data
	 * survives setPipeline between layouts of the same size, which is what
	 * makes once a pass enough. Pushed even when the chart's scales are not
	 * both known: a layer that does not read them still needs every byte set.
	 */
	#drawRun(
		passEncoder: GPURenderPassEncoder,
		chartConfig: ChartConfig,
		from: number,
		to: number,
		scalesKnown: boolean
	): void {
		const vp = chartConfig.viewport;
		if (vp.drawable) {
			passEncoder.setViewport(vp.x, vp.y, vp.width, vp.height, 0, 1);
			passEncoder.setScissorRect(vp.scissorX, vp.scissorY, vp.scissorWidth, vp.scissorHeight);
		}
		passEncoder.setImmediates(0, chartConfig.immediates);
		if (!chartConfig.perFrameBindGroup || !vp.drawable) return;
		// What the pass holds: the chart's immediates, or a layer's own (one at
		// another origin than its scales', #immediatesFor).
		let ownPushed = false;
		passEncoder.setBindGroup(0, chartConfig.perFrameBindGroup);
		passEncoder.setBindGroup(2, this.#scaleResourcesBindGroup!);

		const plan = chartConfig.renderPlan;
		let currentPipeline: GPURenderPipeline | null = null;
		let currentPerDataBindGroup: GPUBindGroup | null = null;
		// The run starts in the plot's viewport (above); a margin layer
		// switches to the whole canvas, and the next plot layer back.
		let inCell = false;

		for (let j = from; j < to; j++) {
			const layer = plan[j];
			if (!layerCanDraw(layer, scalesKnown)) continue;
			const renderer = layer.renderer;
			const wantsCell = layer.space === 'cell';
			if (wantsCell !== inCell) {
				if (wantsCell) {
					const w = chartConfig.canvas.width;
					const h = chartConfig.canvas.height;
					passEncoder.setViewport(0, 0, w, h, 0, 1);
					passEncoder.setScissorRect(0, 0, w, h);
				} else {
					passEncoder.setViewport(vp.x, vp.y, vp.width, vp.height, 0, 1);
					passEncoder.setScissorRect(vp.scissorX, vp.scissorY, vp.scissorWidth, vp.scissorHeight);
				}
				inCell = wantsCell;
			}

			// Shown as its image: the composite, then the run's state for the next layer.
			if (layer === chartConfig.imageUse) {
				passEncoder.setPipeline(this.#ensureImagePipeline());
				passEncoder.setBindGroup(0, this.#compositeGroup(chartConfig.image!));
				passEncoder.setImmediates(0, chartConfig.immediates);
				ownPushed = false;
				passEncoder.draw(3);
				currentPipeline = null;
				currentPerDataBindGroup = null;
				passEncoder.setBindGroup(0, chartConfig.perFrameBindGroup);
				passEncoder.setBindGroup(2, this.#scaleResourcesBindGroup!);
				continue;
			}

			// Its pipeline for this run's sample count is still being made.
			if (!layer.cachedPipeline) continue;
			if (layer.cachedPipeline !== currentPipeline) {
				passEncoder.setPipeline(layer.cachedPipeline);
				currentPipeline = layer.cachedPipeline;
			}

			const bound = bindLayerData(passEncoder, renderer, currentPerDataBindGroup);
			if (bound === null) continue;
			currentPerDataBindGroup = bound;

			const immediates = this.#immediatesFor(chartConfig, renderer, chartConfig.immediates, true);
			if (immediates !== chartConfig.immediates) {
				passEncoder.setImmediates(0, immediates);
				ownPushed = true;
			} else if (ownPushed) {
				passEncoder.setImmediates(0, chartConfig.immediates);
				ownPushed = false;
			}
			layer.draw(passEncoder);
		}
	}

	#buildRenderPlanForChart(chartConfig: ChartConfig): void {
		const layers = Array.from(chartConfig.layers.values());
		if (layers.length === 0) {
			chartConfig.renderPlan = [];
			chartConfig.runEnds = [];
			chartConfig.runSamples = [];
			chartConfig.needsPlanRebuild = false;
			return;
		}

		// In drawing order: by z level, then declaration order, whatever order
		// they registered in.
		layers.sort((a, b) => a.zIndex - b.zIndex || a.order - b.order);

		// Runs of one sample count: cut only where a layer that avoids
		// multisampling meets one that requires it (layerSamples).
		const samplesOf = layerSamples(
			layers.map((layer) => layer.msaa ?? 'require'),
			this.#msaaSampleCount
		);
		let open = samplesOf[0];
		const runEnds: number[] = [];
		const runSamples: number[] = [];
		// The plan is the layers in that order, as they are: a layer is never
		// moved to stand beside another of its pipeline. (They were grouped by
		// pipeline within a z level, which drew two dots marks together and the
		// area declared between them after both.) Neighbours of one pipeline
		// still share a setPipeline: the draw loop sets one only when it changes.
		for (let i = 0; i < layers.length; i++) {
			const layer = layers[i];
			const samples = samplesOf[i];
			if (samples !== open) {
				runEnds.push(i);
				runSamples.push(open);
				open = samples;
			}
			// For its run's sample count. null while the renderer makes it: the
			// layer waits a frame or two, and the plan is rebuilt then.
			const renderer = layer.renderer;
			layer.cachedPipeline = renderer?.pipelineFor
				? renderer.pipelineFor(samples)
				: (renderer?.pipeline ?? null);
		}
		const newPlan = layers;
		runEnds.push(newPlan.length);
		runSamples.push(open);
		chartConfig.runEnds = runEnds;
		chartConfig.runSamples = runSamples;

		// What no run needs any more is given up, after the frame under way: the
		// multisampled texture of a chart that is all scatter, the scratch of a
		// chart with no multisampled run after its first.
		const multisampled = runSamples.some((n) => n > 1);
		const needsScratch = runSamples.some((n, i) => i > 0 && n > 1);
		if (!multisampled && chartConfig.msaa) {
			const texture = chartConfig.msaa.texture;
			chartConfig.msaa = null;
			// Their attachment is that texture's view.
			chartConfig.passResolveToCanvas = null;
			chartConfig.passToScratch = null;
			this.#device?.queue.onSubmittedWorkDone().then(() => texture.destroy());
		}
		if (!needsScratch && chartConfig.scratch) {
			const texture = chartConfig.scratch.texture;
			chartConfig.scratch = null;
			chartConfig.passToScratch = null;
			this.#device?.queue.onSubmittedWorkDone().then(() => texture.destroy());
		}

		chartConfig.renderPlan = newPlan;
		chartConfig.needsPlanRebuild = false;
		// A layer added, gone or recompiled: a pan image is drawn again.
		if (chartConfig.image) {
			for (const face of chartConfig.image.faces) face.drawn = false;
			chartConfig.image.next = -1;
		}
	}

	// =========================================================================
	// RENDER PASS DESCRIPTOR
	// =========================================================================

	// #createRenderPassDescriptor(textureView, canvas, chartId) {
	// 	const chart = this.#registeredCharts.get(chartId);

	// 	if (this.#msaaSampleCount > 1) {
	// 		let msaa = this.#msaaCache.get(chartId);

	// 		if (!msaa || msaa.texture.width !== canvas.width || msaa.texture.height !== canvas.height) {
	// 			msaa?.texture.destroy();

	// 			const newTexture = this.#device.createTexture({
	// 				size: { width: canvas.width, height: canvas.height },
	// 				sampleCount: this.#msaaSampleCount,
	// 				format: this.#presentationFormat,
	// 				usage: GPUTextureUsage.RENDER_ATTACHMENT
	// 			});

	// 			msaa = { texture: newTexture, view: newTexture.createView() };
	// 			this.#msaaCache.set(chartId, msaa);

	// 			if (chart) chart.renderPassDescriptor = null;
	// 		}

	// 		if (chart?.renderPassDescriptor) {
	// 			chart.renderPassDescriptor.colorAttachments[0].resolveTarget = textureView;
	// 			return chart.renderPassDescriptor;
	// 		}

	// 		const desc = {
	// 			colorAttachments: [
	// 				{
	// 					view: msaa.view,
	// 					resolveTarget: textureView,
	// 					clearValue: { r: 0, g: 0, b: 0, a: 0 },
	// 					loadOp: 'clear',
	// 					storeOp: 'store'
	// 				}
	// 			]
	// 		};

	// 		if (chart) chart.renderPassDescriptor = desc;
	// 		return desc;
	// 	} else {
	// 		if (chart?.renderPassDescriptor) {
	// 			chart.renderPassDescriptor.colorAttachments[0].view = textureView;
	// 			return chart.renderPassDescriptor;
	// 		}

	// 		const desc = {
	// 			colorAttachments: [
	// 				{
	// 					view: textureView,
	// 					clearValue: { r: 0, g: 0, b: 0, a: 0 },
	// 					loadOp: 'clear',
	// 					storeOp: 'store'
	// 				}
	// 			]
	// 		};

	// 		if (chart) chart.renderPassDescriptor = desc;
	// 		return desc;
	// 	}
	// }

	/** The chart's multisampled texture, at the canvas's size. */
	#ensureMsaa(chartConfig: ChartConfig): GPUTextureView {
		const canvas = chartConfig.canvas;
		let msaa = chartConfig.msaa;
		if (!msaa || msaa.texture.width !== canvas.width || msaa.texture.height !== canvas.height) {
			msaa?.texture.destroy();
			// TRANSIENT_ATTACHMENT (Chrome 146+) hints that the MSAA texture is only
			// needed within this render pass. On tile-based GPUs (Apple Silicon), this
			// avoids VRAM allocation and keeps the texture in fast on-chip tile memory.
			const transient =
				(GPUTextureUsage as unknown as Record<string, number>).TRANSIENT_ATTACHMENT ?? 0;
			const texture = this.#device!.createTexture({
				size: { width: canvas.width, height: canvas.height },
				sampleCount: this.#msaaSampleCount,
				format: this.#presentationFormat!,
				usage: GPUTextureUsage.RENDER_ATTACHMENT | transient
			});
			msaa = { texture, view: texture.createView() };
			chartConfig.msaa = msaa;
			chartConfig.passResolveToCanvas = null;
			chartConfig.passToScratch = null;
		}
		return msaa.view;
	}

	/**
	 * The chart's scratch texture, at the canvas's size: a multisampled run
	 * that is not the first resolves into it, and it is then laid over the
	 * canvas (#compositeScratch).
	 */
	#ensureScratch(chartConfig: ChartConfig): NonNullable<ChartConfig['scratch']> {
		const canvas = chartConfig.canvas;
		let scratch = chartConfig.scratch;
		if (
			!scratch ||
			scratch.texture.width !== canvas.width ||
			scratch.texture.height !== canvas.height
		) {
			scratch?.texture.destroy();
			const texture = this.#device!.createTexture({
				label: `${chartConfig.chartId} scratch`,
				size: { width: canvas.width, height: canvas.height },
				format: this.#presentationFormat!,
				usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING
			});
			const view = texture.createView();
			scratch = {
				texture,
				view,
				bindGroup: this.#device!.createBindGroup({
					label: `${chartConfig.chartId} scratch`,
					layout: this.#ensureCompositePipeline().getBindGroupLayout(0),
					entries: [{ binding: 0, resource: view }]
				})
			};
			chartConfig.scratch = scratch;
			chartConfig.passToScratch = null;
		}
		return scratch;
	}

	/**
	 * The pass a run of `samples` draws in, as the chart's `run`-th.
	 *
	 * - The first run clears: to the canvas at 1 sample, or to the chart's
	 *   multisampled texture resolved to the canvas.
	 * - A later run at 1 sample draws on what the canvas holds.
	 * - A later multisampled run draws on a cleared (transparent) multisampled
	 *   texture resolved to the chart's scratch, which the caller then lays
	 *   over the canvas.
	 *
	 * The descriptors are the chart's, built once; the canvas's view is a new
	 * one each frame and is set here.
	 */
	#runPassDescriptor(
		textureView: GPUTextureView,
		chartConfig: ChartConfig,
		run: number,
		samples: number
	): GPURenderPassDescriptor {
		// The chart, by name: in WebGPU's own errors, and for whatever times
		// passes (the dashboard's frame probe).
		const label = chartConfig.chartId;
		const clearValue = { r: 0, g: 0, b: 0, a: 0 };
		if (samples > 1) {
			const view = this.#ensureMsaa(chartConfig);
			if (run === 0) {
				const desc = (chartConfig.passResolveToCanvas ??= {
					label,
					colorAttachments: [
						{
							view,
							resolveTarget: textureView,
							clearValue,
							loadOp: 'clear' as GPULoadOp,
							storeOp: 'discard' as GPUStoreOp
						}
					]
				});
				(desc.colorAttachments as GPURenderPassColorAttachment[])[0].resolveTarget = textureView;
				return desc;
			}
			const scratch = this.#ensureScratch(chartConfig);
			return (chartConfig.passToScratch ??= {
				label,
				colorAttachments: [
					{
						view,
						resolveTarget: scratch.view,
						clearValue,
						loadOp: 'clear' as GPULoadOp,
						storeOp: 'discard' as GPUStoreOp
					}
				]
			});
		}
		if (run === 0) {
			const desc = (chartConfig.passToCanvasClear ??= {
				label,
				colorAttachments: [
					{
						view: textureView,
						clearValue,
						loadOp: 'clear' as GPULoadOp,
						storeOp: 'store' as GPUStoreOp
					}
				]
			});
			(desc.colorAttachments as GPURenderPassColorAttachment[])[0].view = textureView;
			return desc;
		}
		return this.#canvasLoadPass(textureView, chartConfig);
	}

	/** A pass that draws on what the canvas holds, at 1 sample. */
	#canvasLoadPass(textureView: GPUTextureView, chartConfig: ChartConfig): GPURenderPassDescriptor {
		const desc = (chartConfig.passToCanvasLoad ??= {
			label: chartConfig.chartId,
			colorAttachments: [
				{ view: textureView, loadOp: 'load' as GPULoadOp, storeOp: 'store' as GPUStoreOp }
			]
		});
		(desc.colorAttachments as GPURenderPassColorAttachment[])[0].view = textureView;
		return desc;
	}

	// =========================================================================
	// PAN IMAGES (pan-image.ts)
	// =========================================================================

	/**
	 * Bumped on every write of what all layers read: the scale resources
	 * (colour and size scales, ramps, palettes), the identity slots (selection
	 * activity, Other), a chart's frame uniforms. With the column and mask
	 * stores' writes, what a pan image depends on beyond its own layer.
	 */
	#sharedVersion = 0;

	get #shared(): number {
		return this.#sharedVersion + this.tableColumns.writes + this.tableMasks.writes;
	}

	/**
	 * What #decideImage decided, counted by outcome and reason, for a test page
	 * to save and a script to read: `shown` (and `:mixed`, `:stretched`,
	 * `:outrun`), `drawn:<why>`, `live:<why>`, `renew` with `due:<why>`,
	 * `wait:<why>` (a renewal held back), `end:<how far>` (what a zoom has
	 * left), and what could make an image stale: `stale:<what>` (shared state
	 * written), `content:<why>` (the layer's own, from its renderer).
	 * Counting assigns to existing keys after the first time: no allocation a
	 * frame.
	 */
	readonly panImageStats: Record<string, number> = {};
	#seenColumnWrites = 0;
	#seenMaskWrites = 0;
	#count(what: string): void {
		this.panImageStats[what] = (this.panImageStats[what] ?? 0) + 1;
	}
	/** A layer that may be shown as an image says its content changed, and why (BaseGPURenderer): counted with the rest. */
	notePanImage(what: string): void {
		this.#count(what);
	}

	/**
	 * The pointer over a chart moved: how far it can still travel to the
	 * screen's left, right, top and bottom edges, CSS px (ChartCell). The
	 * chart's pan image reaches as far as a drag from here can (pan-image.ts
	 * reachMargins), and is drawn ahead of the pan once the pointer rests
	 * (#startPrep).
	 */
	setPointer(chartId: string, left: number, right: number, up: number, down: number): void {
		const chart = this.#registeredCharts.get(chartId);
		if (!chart) return;
		chart.reach[0] = left;
		chart.reach[1] = right;
		chart.reach[2] = up;
		chart.reach[3] = down;
		chart.reachKnown = true;
		if (chart.panning) return;
		// Drawn ahead once the pointer has rested.
		this.#prepChart = chart;
		this.#armPrep();
	}

	/**
	 * Draw the hovered chart's image ahead once IMAGE_PREP_DELAY_MS has passed
	 * with nothing moving: a time pushed on by each move or draw, and one
	 * timer, which waits again for what is left when it fires early. No timer
	 * made a move or a frame.
	 */
	#armPrep(): void {
		this.#prepAfter = performance.now() + IMAGE_PREP_DELAY_MS;
		if (this.#prepTimer === null) this.#prepTimer = setTimeout(this.#prepTick, IMAGE_PREP_DELAY_MS);
	}
	#prepAfter = 0;

	/** The pointer left the chart: its pan image goes (unless it pans), and any drawing of it ahead. */
	clearPointer(chartId: string): void {
		const chart = this.#registeredCharts.get(chartId);
		if (!chart) return;
		chart.reachKnown = false;
		if (this.#prepChart === chart) this.#prepChart = null;
		if (this.#prep?.chart === chart) this.#prep = null;
		if (!chart.panning && !chart.imageActive) this.#dropImage(chart);
	}

	#prepChart: ChartConfig | null = null;
	#prepTimer: ReturnType<typeof setTimeout> | null = null;
	#prepTick = (): void => {
		this.#prepTimer = null;
		const left = this.#prepAfter - performance.now();
		if (left > 1) {
			this.#prepTimer = setTimeout(this.#prepTick, left);
			return;
		}
		const chart = this.#prepChart;
		if (chart && this.#registeredCharts.get(chart.chartId) === chart) this.#startPrep(chart);
	};

	/**
	 * A pan image drawn ahead of a pan, while the chart is at rest under the
	 * pointer: in frames of its own (#encodePrep), with no chart drawn and no
	 * canvas texture taken. `next` −1: its cull; then a slice a frame (or the
	 * whole, with no slices).
	 */
	#prep: { chart: ChartConfig; face: ImageFace; next: number; slices: number } | null = null;

	/**
	 * Draw the chart's pan image ahead of a pan, if a pan could show it: the
	 * chart at rest under the pointer, its layer allowing it, both axes panning,
	 * and its image not already holding all a drag from here can reach with
	 * nothing changed. Into the back face, swapped in when whole: a pan that
	 * starts before then shows the front, or draws one.
	 */
	#startPrep(chart: ChartConfig): void {
		if (!chart.reachKnown || chart.panning || chart.imageActive || this.#prep) return;
		const layer = this.#imageLayer(chart);
		const x = chart.xScaleId ? this.#scaleIdToInstance.get(chart.xScaleId) : undefined;
		const y = chart.yScaleId ? this.#scaleIdToInstance.get(chart.yScaleId) : undefined;
		if (
			!layer ||
			!x ||
			!y ||
			!chart.scalesKnown ||
			!IMAGE_PANS.has(x.type) ||
			!IMAGE_PANS.has(y.type) ||
			!x.isAtRest() ||
			!y.isAtRest() ||
			chart.entranceClock !== null ||
			chart.entranceFadeClock !== null ||
			!chart.frameUniformData ||
			!chart.viewport.drawable
		) {
			return;
		}
		let image = chart.image;
		if (!image || image.layer !== layer) {
			if (image) this.#dropImage(chart);
			image = chart.image = this.#newImage(layer);
		}
		const now = chart.immediates;
		const content = (layer.renderer as { contentVersion?: number }).contentVersion ?? 0;
		const shared = this.#shared;
		const vp = chart.viewport;
		const front = image.front;
		if (
			front &&
			front.drawn &&
			front.typeX === x.type &&
			front.typeY === y.type &&
			front.rect.w === vp.width &&
			front.rect.h === vp.height &&
			front.plotX === vp.x &&
			front.plotY === vp.y &&
			front.content === content &&
			front.shared === shared &&
			isTranslation(front.base, now) &&
			imageHolds(imageMap(front.scales, now, front.rect), front.rect, this.#reachBoxFor(chart, now))
		) {
			return;
		}
		this.#count('prep');
		// Into a face not shown (at rest: any but the front).
		let into: ImageFace | null = null;
		for (const f of image.faces) {
			if (f !== front && (!into || (into.drawn && !f.drawn))) into = f;
		}
		if (!into && image.faces.length >= IMAGE_FACES) return;
		const face = (image.back = this.#faceInto(chart, image, into, now, 0, 0));
		face.content = content;
		face.shared = shared;
		face.typeX = x.type;
		face.typeY = y.type;
		image.next = -1;
		this.#prep = {
			chart,
			face,
			next: -1,
			slices: this.#canSliceDraws ? (layer.imageSlices?.() ?? 0) : 0
		};
		this.#wake();
	}

	/**
	 * A frame of the image drawn ahead of a pan: its cull (the layer's
	 * placement, at the image's frame and scales), then a slice (or the whole),
	 * swapped in as the front when whole. It stops if the chart drew this
	 * frame (its own placement took the cull's list), its scales moved, or its
	 * layer or the shared resources changed: started again when the pointer
	 * next rests.
	 */
	#encodePrep(encoder: GPUCommandEncoder): void {
		const prep = this.#prep;
		if (!prep) return;
		const chart = prep.chart;
		const image = chart.image;
		const face = prep.face;
		const layer = image?.layer;
		const content = (layer?.renderer as { contentVersion?: number } | undefined)?.contentVersion;
		let moved = false;
		for (let i = 0; i < 8 && !moved; i++) moved = !Object.is(chart.immediates[i], face.base[i]);
		if (
			!image ||
			!layer ||
			image.back !== face ||
			chart._lastRenderFrame === this.#frameId ||
			moved ||
			content !== face.content ||
			this.#shared !== face.shared
		) {
			this.#count('prep:stopped');
			this.#prep = null;
			return;
		}
		if (prep.next < 0) {
			const list = this.#placementByChart.get(chart.chartId);
			this.#placementEncoder = encoder;
			if (list) {
				for (let j = 0; j < list.length; j++) {
					const work = list[j];
					if (work.owner !== layer.renderer) continue;
					this.#placementFrameGroup = face.frameGroup;
					// Counted from the layer's own origins where it said others than
					// its scales' (a time origin that moved since its rows were read),
					// as the image's draw and its placement while shown are.
					const immediates = this.#immediatesFor(chart, work.owner, face.scales, false);
					const rows = immediates !== face.scales ? this.#layerImmediateRows : face.scalesRows;
					work.fn(this.#openPlacement, immediates, rows, this.#imageViewport(face));
				}
			}
			this.#closePlacement();
			if (prep.slices > 0) {
				prep.next = 0;
				return;
			}
		}
		const whole = prep.slices === 0;
		const imagePass = this.#beginImagePass(encoder, chart, face, whole || prep.next === 0);
		const bound = bindLayerData(imagePass, layer.renderer, null);
		const drew =
			bound !== null &&
			(whole
				? (layer.draw(imagePass), true)
				: (layer.drawImageSlice?.(imagePass, prep.next) ?? false));
		imagePass.end();
		// As drawn: see #contentAsDrawn.
		if (drew && (whole || prep.next === 0)) face.content = this.#contentAsDrawn(layer);
		if (!drew) {
			this.#count('prep:stopped');
			this.#prep = null;
			return;
		}
		if (!whole && ++prep.next < prep.slices) return;
		// Whole: the front, for the next pan.
		face.drawn = true;
		face.serial = ++image.serial;
		face.forTime = performance.now();
		image.front = face;
		image.back = null;
		image.landing = null;
		this.#prep = null;
		this.#count('prep:done');
	}

	/**
	 * A pan gesture on the chart started or ended (ChartCell, from the handlers
	 * that tell ChartHover). While it lasts, and until the chart's scales rest
	 * after it, a layer that allows it is shown as its image.
	 */
	setPanning(chartId: string, active: boolean): void {
		const chart = this.#registeredCharts.get(chartId);
		if (chart) chart.panning = active;
	}

	/** Whether the device draws from an indirect record's first instance: pan images in slices. */
	#canSliceDraws = false;
	get canSliceDraws(): boolean {
		return this.#canSliceDraws;
	}

	/**
	 * What this frame does with the chart's pan image. One layer a chart: the
	 * first in the plan that allows it (LayerConfig.image), in a run of one
	 * sample, in the plot. Shown while a pan or a zoom moves the chart's scales
	 * (on this chart or on one that shares a scale with it), while they
	 * settle, and at rest until it is exact again; while both axes pan, no
	 * morph moved the chart's rows and no entrance runs.
	 *
	 * - Up to three faces, each usable while it is compatible with the frame's
	 *   scales (isCompatible: the same directions and symlog constant) and its
	 *   layer and the shared resources are as it was drawn. Shown through the
	 *   frame's scales, moved and stretched (imageMap maps any span), by their
	 *   weights (imageWeights, #mixWeights): the face at the view's zoom alone,
	 *   else the two the view is between. The plot none covers is empty.
	 * - Renewed in slices across frames: a frame for the cull, then a slice a
	 *   frame into a face not shown, brought into the mix over a few frames
	 *   when whole. A renewal goes on while the view moves, and stops only if
	 *   its layer, the shared resources or its scales' kind change.
	 * - In a pan, a renewal is due when the image no longer covers the data in
	 *   view, or no longer holds what the gesture can reach (or by margin and
	 *   speed without a pointer).
	 * - In a zoom, or when no face is exact, the next face is drawn ahead:
	 *   where the scales say the view will be a while after it reaches the
	 *   face already ahead, at the zoom's end when that is near, at the view
	 *   as it is once the zoom rests (zoomLead, zoomAhead). A far zoom out to a
	 *   fixed end has its end's face first, kept and shown under the mix.
	 * - With no image to show: drawn whole now (a full-cost frame), then shown
	 *   from the next; live when one was drawn whole a moment ago, or in a zoom
	 *   with no slices to renew it.
	 * - Given up at rest when no pointer is over the chart.
	 */
	#decideImage(chart: ChartConfig): void {
		chart.imageUse = null;
		chart.imageCull = null;
		chart.imageWhole = false;
		chart.imageSlice = -1;
		// The motion this frame, per axis, in the scale's units.
		const now = chart.immediates;
		const vx = now[0] - chart.lastP1[0];
		const vy = now[4] - chart.lastP1[1];
		chart.lastP1[0] = now[0];
		chart.lastP1[1] = now[4];
		// A zoom under way: a span that changed since the last frame.
		const zooming =
			Math.abs(now[2] - chart.lastP3[0]) > Math.abs(now[2]) * 1e-6 ||
			Math.abs(now[6] - chart.lastP3[1]) > Math.abs(now[6]) * 1e-6;
		const zx = Math.log(now[2] / chart.lastP3[0]);
		const zy = Math.log(now[6] / chart.lastP3[1]);
		const rate = Math.abs(zx) >= Math.abs(zy) ? zx : zy;
		chart.zoomRate = zooming && Number.isFinite(rate) ? rate : 0;
		chart.lastP3[0] = now[2];
		chart.lastP3[1] = now[6];
		if (zooming) chart.zoomedFrame = this.#frameId;
		const x = chart.xScaleId ? this.#scaleIdToInstance.get(chart.xScaleId) : undefined;
		const y = chart.yScaleId ? this.#scaleIdToInstance.get(chart.yScaleId) : undefined;
		// A band scale is here too (dots on a category axis), and has no spring
		// to rest: its chart shows no image (IMAGE_PANS, below).
		const rests = (s: ScaleInstance) => typeof s.isAtRest !== 'function' || s.isAtRest();
		const resting = !!x && !!y && rests(x) && rests(y);
		const image0 = chart.image;
		// Shown through a pan, a zoom (when there is an image to stretch), their
		// settling, and at rest until the image is exact again (a renewal lands).
		const settling =
			chart.imageActive &&
			(!resting ||
				chart.imageStretched ||
				(image0?.next ?? -1) >= 0 ||
				(image0?.landing ?? null) !== null);
		// Its scales moved by a pan or a zoom, whoever makes it: a gesture on
		// the chart, or on another chart that shares a scale with it (a linked
		// chart pans and zooms as its image too). Not a scale moved by its data
		// (a column switch, a new extent): its rows are moving with it.
		const moving = !!x && !!y && !resting && (x.userDriven === true || y.userDriven === true);
		const active =
			chart.panning ||
			settling ||
			moving ||
			(zooming && !!image0?.front?.drawn) ||
			this.panImageAtRest;
		if (!active) {
			chart.imageActive = false;
			chart.pressKnown = false;
			chart.imageStretched = false;
			// At rest with no pointer over it (a linked chart, or one the pointer
			// left while it moved): its image is given up. The hovered chart's
			// goes when the pointer leaves (clearPointer).
			if (image0 && !chart.reachKnown && this.#prep?.chart !== chart) this.#dropImage(chart);
			return;
		}
		// The image drawn ahead (at rest) stops here; what is whole of it is the front.
		if (this.#prep?.chart === chart) this.#prep = null;
		// The frames' interval, for a lead in frames as the scales' seconds.
		const clock = performance.now();
		const since = clock - chart.decidedAt;
		if (since > 2 && since < 50) chart.frameMs += (since - chart.frameMs) * 0.1;
		chart.decidedAt = clock;
		// Whether the zoom's end moved (input goes on): for the next image's lead.
		const end = x && y ? this.#zoomEndFor(chart, x, y) : null;
		if (end) {
			const last = chart.lastEndP3;
			if (
				!(Math.abs(end[2] - last[0]) <= Math.abs(end[2]) * 1e-9) ||
				!(Math.abs(end[5] - last[1]) <= Math.abs(end[5]) * 1e-9)
			) {
				chart.endMovedBefore = chart.endMovedFrame;
				chart.endMovedFrame = this.#frameId;
			}
			// The input's speed: a step of the end counts for no more than a
			// fast zoom's frame (a reset's jump is not a speed).
			const ex = Math.abs(Math.log(end[2] / last[0]));
			const ey = Math.abs(Math.log(end[5] / last[1]));
			const moved = Math.max(Number.isFinite(ex) ? ex : 0, Number.isFinite(ey) ? ey : 0);
			chart.endRate += (Math.min(moved, IMAGE_INPUT_RATE_MOST) - chart.endRate) * 0.25;
			last[0] = end[2];
			last[1] = end[5];
		}
		const layer = this.#imageLayer(chart);
		const live = !layer
			? 'live:nolayer'
			: !x || !y || !chart.scalesKnown
				? 'live:scales'
				: !IMAGE_PANS.has(x.type) || !IMAGE_PANS.has(y.type)
					? 'live:axes'
					: chart.morphedFrame === this.#frameId
						? 'live:morph'
						: chart.entranceClock !== null || chart.entranceFadeClock !== null
							? 'live:entrance'
							: !chart.frameUniformData || !chart.viewport.drawable
								? 'live:frame'
								: null;
		if (live !== null || !layer) {
			this.#count(live ?? 'live:nolayer');
			this.#endImage(chart);
			return;
		}
		let image = chart.image;
		if (!image || image.layer !== layer) {
			if (image) this.#dropImage(chart);
			image = chart.image = this.#newImage(layer);
		}
		const vp = chart.viewport;
		const content = (layer.renderer as { contentVersion?: number }).contentVersion ?? 0;
		const shared = this.#shared;
		const slices = this.#canSliceDraws ? (layer.imageSlices?.() ?? 0) : 0;
		// Each face that can be shown this frame (whole, of this layout, these
		// kinds of scale and this content): how far it is zoomed from the view.
		const faces = image.faces;
		const z = this.#faceZoom;
		const serial = this.#faceSerial;
		let usable = 0;
		let atView = false;
		for (let i = 0; i < IMAGE_FACES; i++) {
			const f = i < faces.length ? faces[i] : null;
			const ok =
				!!f &&
				f.drawn &&
				f.typeX === x.type &&
				f.typeY === y.type &&
				f.rect.w === vp.width &&
				f.rect.h === vp.height &&
				f.plotX === vp.x &&
				f.plotY === vp.y &&
				f.content === content &&
				f.shared === shared &&
				isCompatible(f.base, now);
			z[i] = ok ? zoomBetween(now, f.base) : NaN;
			image.floor[i] = ok ? 1 : 0;
			serial[i] = f ? f.serial : 0;
			if (ok) {
				usable++;
				if (Math.abs(z[i]) <= IMAGE_AT_VIEW) atView = true;
			}
		}
		if (usable === 0) {
			const f = image.front;
			const same =
				!!f &&
				f.drawn &&
				f.typeX === x.type &&
				f.typeY === y.type &&
				f.rect.w === vp.width &&
				f.rect.h === vp.height &&
				f.plotX === vp.x &&
				f.plotY === vp.y;
			const why = !same
				? 'drawn:none'
				: !isCompatible(f.base, now)
					? 'drawn:scale'
					: f.content !== content
						? 'drawn:content'
						: 'drawn:shared';
			for (let i = 0; i < faces.length; i++) faces[i].drawn = false;
			// No image to show: drawn whole, now (a full-cost frame, as a live
			// frame is; from the next the image is shown, and a zoom's are drawn
			// ahead of it). Not when one was drawn whole a moment ago (what makes
			// the faces unusable may do so each frame), and not in or just after
			// a zoom with no slices to renew it: drawn live.
			if (
				slices === 0 &&
				(zooming ||
					(!this.panImageAtRest && this.#frameId - chart.zoomedFrame < IMAGE_AFTER_ZOOM_FRAMES))
			) {
				this.#count(zooming ? 'live:zoom' : 'live:afterzoom');
				this.#endImage(chart);
				return;
			}
			if (!this.panImageAtRest && this.#frameId - chart.wholeFrame < IMAGE_WHOLE_APART_FRAMES) {
				this.#count('live:again');
				this.#endImage(chart);
				return;
			}
			chart.wholeFrame = this.#frameId;
			this.#count(why);
			this.#setPress(chart, now);
			this.#drawWhole(chart, image, layer, now, clock, content, shared, x.type, y.type);
			return;
		}
		// The face that became whole last comes into the mix over a few frames:
		// the weights without it, then with.
		let landing = image.landing ? faces.indexOf(image.landing) : -1;
		if (landing >= 0) {
			image.admit += 1 / IMAGE_FADE_FRAMES;
			if (Number.isNaN(z[landing]) || image.admit >= 1) {
				image.landing = null;
				landing = -1;
			}
		}
		const w = this.#mixWeights(image, landing);
		// Under the mix only in a zoom (a pan's image is shown alone, its edge
		// its own), the face coming in by how far in it is.
		for (let i = 0; i < IMAGE_FACES; i++) {
			if (!zooming && atView) image.floor[i] = 0;
			else if (i === landing) image.floor[i] *= image.admit;
		}
		let fi = 0;
		for (let i = 1; i < faces.length; i++) if (w[i] > w[fi]) fi = i;
		const front = (image.front = faces[fi]);
		const map = imageMap(front.scales, now, front.rect);
		// What must be shown: the plot where there is data.
		const covered = imageCovers(map, front.rect, this.#dataBoxFor(chart, now));
		if (!covered && slices === 0) {
			// Past it, and no slices to renew it with: drawn whole (or live in a zoom).
			if (zooming) {
				this.#count('live:zoom');
				this.#endImage(chart);
				return;
			}
			this.#count('drawn:cover');
			this.#drawWhole(chart, image, layer, now, clock, content, shared, x.type, y.type);
			return;
		}
		if (slices === 0 && !atView) {
			// Not exact, and no slices to renew it with. In a zoom and just
			// after: drawn live (stretched, its dots would grow without end, and
			// a whole image is stale the next step). Else drawn whole, now.
			if (zooming || this.#frameId - chart.zoomedFrame < IMAGE_AFTER_ZOOM_FRAMES) {
				this.#count(zooming ? 'live:zoom' : 'live:afterzoom');
				this.#endImage(chart);
				if (!zooming) this.invalidateChart(chart.chartId);
				return;
			}
			this.#count('drawn:stretched');
			this.#drawWhole(chart, image, layer, now, clock, content, shared, x.type, y.type);
			return;
		}
		// A zoom is not a drag: what a drag can reach is from where the zoom leaves the view.
		if (zooming || !chart.imageActive || !chart.pressKnown) this.#setPress(chart, now);
		chart.imageUse = layer;
		chart.imageActive = true;
		chart.imageStretched = !atView;
		const mixed = w[fi] < 0.999;
		this.#count(
			!covered ? 'shown:outrun' : mixed ? 'shown:mixed' : atView ? 'shown' : 'shown:stretched'
		);
		// At rest nothing else draws the chart: the frames it needs until exact.
		if (!atView || landing >= 0) this.invalidateChart(chart.chartId);

		// A renewal under way: its next slice. It goes on while the view moves
		// (a zoom moves it each frame), and stops only if what it was drawn
		// for changed: its layer, the shared resources, its scales' kind.
		if (image.next >= 0) {
			const back = image.back!;
			if (
				slices !== image.slices ||
				back.content !== content ||
				back.shared !== shared ||
				back.typeX !== x.type ||
				back.typeY !== y.type ||
				!isCompatible(back.base, now)
			) {
				this.#count('renew:stopped');
				image.next = -1;
				image.back = null;
			} else {
				chart.imageSlice = image.next;
				this.invalidateChart(chart.chartId);
				return;
			}
		}
		if (slices === 0) return;

		// A renewal. Drawn for where the view will be:
		// - In a zoom, or not exact: ahead of the zoom (zoomLead, zoomAhead), a
		//   while after it reaches the image already ahead, so that it is
		//   between two whole images all the way; at the zoom's end when that is
		//   near; at rest, the view as it is. None while two are ahead, or the
		//   one ahead is at the end.
		// - In a pan: where it is when the renewal lands; when the image is
		//   past the data in view, or a pan's reach (with a pointer) or its
		//   margin and speed (without) want it.
		const ahead = slices + 1;
		let at: Float32Array | null = null;
		let forTime = clock;
		let reason = 'due:stretch';
		let endFace = -1;
		const zoom = zooming || !atView;
		if (zoom && end && x.gpuAheadInto && y.gpuAheadInto) {
			const zx = Math.log(end[2] / now[2]);
			const zy = Math.log(end[5] / now[6]);
			const toEnd = Math.abs(zx) >= Math.abs(zy) ? zx : zy;
			if (!Number.isFinite(toEnd)) return;
			// How far the zoom still has to go, for a saved log (fixed keys: no
			// allocation a frame).
			const left = Math.abs(toEnd);
			this.#count(
				left <= IMAGE_AT_VIEW
					? 'end:at'
					: left < Math.log(1.05)
						? 'end:<1.05x'
						: left < Math.log(1.5)
							? 'end:<1.5x'
							: left < Math.log(2.5)
								? 'end:<2.5x'
								: 'end:far'
			);
			if (Math.abs(toEnd) <= IMAGE_AT_VIEW) {
				// The zoom is where it ends: the view as it is, unless an image is.
				if (atView) return;
				at = zoomAhead(this.#aheadScratch, now, end, Math.abs(toEnd));
			} else {
				const dir = Math.sign(toEnd);
				// Input goes on: the end moved lately, and not for the first time.
				const moving =
					this.#frameId - chart.endMovedFrame < IMAGE_END_MOVING_FRAMES &&
					chart.endMovedFrame - chart.endMovedBefore < 2 * IMAGE_END_MOVING_FRAMES;
				// The image at the zoom's end, if there is one: kept.
				for (let i = 0; i < faces.length; i++) {
					if (Math.abs(z[i] - toEnd) <= IMAGE_AT_VIEW) endFace = i;
				}
				if (endFace < 0 && !(zooming && moving) && toEnd < -Math.log(IMAGE_END_FIRST)) {
					// A far zoom out to a fixed end (a reset): its end first. It is
					// what the zoom rests on, and it reaches all the zoom will show,
					// so around images the zoom outruns there is this, not nothing.
					at = zoomAhead(this.#aheadScratch, now, end, Math.abs(toEnd));
					reason = 'due:end';
				} else {
					let count = 0;
					let far = 0;
					let farFace: ImageFace | null = null;
					// A face past where the input can take the zoom (drawn ahead of
					// input that then stopped, or turned): not one the view will
					// reach, so not one to wait for, nor to keep when not shown.
					const past = Math.abs(toEnd) + chart.endRate * ahead + IMAGE_AT_VIEW;
					for (let i = 0; i < faces.length; i++) {
						const zi = z[i] * dir;
						if (i === endFace || !(zi > IMAGE_AT_VIEW)) continue;
						if (zi > past) {
							if (w[i] < 0.05) {
								faces[i].drawn = false;
								z[i] = NaN;
								image.floor[i] = 0;
							}
							continue;
						}
						count++;
						if (zi > far) {
							far = zi;
							farFace = faces[i];
						}
					}
					if (count >= 2) {
						this.#count('wait:ahead');
						return;
					}
					const ms =
						(farFace ? Math.max(0, farFace.forTime - clock) : 0) +
						ahead * IMAGE_ZOOM_AHEAD * chart.frameMs;
					const to = chart.zoomAhead;
					x.gpuAheadInto(to, 0, ms / 1000);
					y.gpuAheadInto(to, 3, ms / 1000);
					// While input goes on the prediction falls short: at least what
					// the zoom covers at its speed, the view's or the input's (the
					// view lags the input, most as a zoom begins), and no further
					// than the input can take it while this image is drawn.
					const lead = zoomLead(
						this.#zoomTo(now, to),
						toEnd,
						Math.min(
							far +
								Math.max(Math.abs(chart.zoomRate), chart.endRate) * ahead * IMAGE_ZOOM_AHEAD_INPUT,
							past
						),
						zooming && moving,
						this.#leadScratch
					);
					// At the end, which has its image: no other.
					if (lead.atEnd && endFace >= 0) {
						this.#count('wait:end');
						return;
					}
					// Not yet far enough past the image ahead to be another: later.
					if (farFace && !lead.atEnd && lead.lead - far < Math.log(IMAGE_END_NEAR) / 2) {
						this.#count('wait:near');
						return;
					}
					at = zoomAhead(this.#aheadScratch, now, lead.atEnd ? end : to, lead.lead);
					forTime = clock + ms;
					// An image further on than this one, of an earlier zoom, is not
					// one to be between: not shown again. (One the view is well into
					// the mix with stays until this one is whole.)
					let dropped = false;
					for (let i = 0; i < faces.length; i++) {
						if (i !== endFace && z[i] * dir > lead.lead + IMAGE_AT_VIEW && w[i] < 0.05) {
							faces[i].drawn = false;
							z[i] = NaN;
							image.floor[i] = 0;
							dropped = true;
						}
					}
					if (dropped) this.#mixWeights(image, landing);
				}
			}
		} else if (zoom) {
			// No scale says where the zoom goes: the view as it is, when not exact.
			if (atView) return;
		} else {
			// A face still coming in: the one it renews is judged when it is.
			if (landing >= 0) return;
			let due = !covered;
			if (due) reason = 'due:cover';
			else {
				if (chart.reachKnown) {
					due = !imageHolds(map, front.rect, this.#reachBoxFor(chart, now));
				} else {
					// No pointer over it (a linked chart): when the image no longer
					// holds half the margin an image drawn now would have, as far as
					// there is data, on the side the pan moves toward; on the others,
					// the plot. (Not by how much of its own margin is used: where the
					// data ends the margin is a few pixels, used at once, with nothing
					// beyond it to draw. And not on the side left behind: a renewal
					// is drawn ahead by the pan's lead, which takes that much off its
					// margin there, so one drawn for a small chart was short of half
					// as it became whole. Either way every renewal asked for the
					// next.)
					const m = this.#marginsFor(chart, now);
					const box = chart.reachBox;
					// The side the pan moves toward, on the screen: where the domain's
					// start moves, by the span's sign (a span that ran the other way
					// would put its higher values on the left, or at the bottom, as
					// the cull's grid and isCompatible allow for too).
					const sx = vx * now[2];
					const sy = vy * now[6];
					box.x0 = sx < 0 ? -m.left / 2 : 0;
					box.x1 = vp.width + (sx > 0 ? m.right / 2 : 0);
					box.y0 = sy > 0 ? -m.top / 2 : 0;
					box.y1 = vp.height + (sy < 0 ? m.bottom / 2 : 0);
					// Only where there is data (and a dot's width past it): a pan
					// past the data's end shows nothing there, and an image cannot
					// hold what is not drawn (it asked for a renewal every time the
					// view passed the last one's lead).
					const data = this.#dataBoxFor(chart, now);
					if (data) {
						const pad = IMAGE_PAD_PX * (window.devicePixelRatio || 1);
						box.x0 = Math.max(box.x0, data.x0 - pad);
						box.x1 = Math.min(box.x1, data.x1 + pad);
						box.y0 = Math.max(box.y0, data.y0 - pad);
						box.y1 = Math.min(box.y1, data.y1 + pad);
					}
					due = !imageHolds(map, front.rect, box);
				}
				reason = 'due:reach';
			}
			if (!due) return;
		}
		// Into a face not shown, and not the zoom's end's: one that cannot be
		// shown, else the furthest from the view.
		let into: ImageFace | null = null;
		let intoZ = 0;
		for (let i = 0; i < faces.length; i++) {
			if (w[i] > 0 || faces[i] === image.landing || i === endFace) continue;
			const zi = Number.isNaN(z[i]) ? Infinity : Math.abs(z[i]);
			if (!into || zi > intoZ) {
				into = faces[i];
				intoZ = zi;
			}
		}
		// All three shown or coming in: the next frame.
		if (!into && faces.length >= IMAGE_FACES) {
			this.#count('wait:faces');
			return;
		}
		this.#count('renew');
		this.#count(reason);
		const back = (image.back = this.#faceInto(
			chart,
			image,
			into,
			at ?? now,
			!zoom && Number.isFinite(vx) ? vx * ahead : 0,
			!zoom && Number.isFinite(vy) ? vy * ahead : 0,
			!zoom
		));
		back.content = content;
		back.shared = shared;
		back.typeX = x.type;
		back.typeY = y.type;
		back.drawn = false;
		back.forTime = forTime;
		image.floor[faces.indexOf(back)] = 0;
		image.slices = slices;
		image.next = 0;
		chart.imageCull = back;
		this.invalidateChart(chart.chartId);
	}

	#fadeScratch = new Float32Array(4);
	#faceZoom = new Float64Array(IMAGE_FACES);
	#faceSerial = new Float64Array(IMAGE_FACES);
	#weightScratch = new Float32Array(4);

	#newImage(layer: LayerConfig): ChartImage {
		return {
			layer,
			faces: [],
			front: null,
			back: null,
			next: -1,
			slices: 0,
			serial: 0,
			landing: null,
			admit: 1,
			weights: new Float32Array(4),
			floor: new Float32Array(4),
			written: new Float32Array(4).fill(NaN),
			fade: null,
			group: null,
			groupFaces: []
		};
	}

	/**
	 * This frame's weights of the image's faces (imageWeights, from #faceZoom
	 * and #faceSerial), into image.weights: with a face coming in (`landing`,
	 * its index; −1: none), the weights without it and with it, by how far in
	 * it is.
	 */
	#mixWeights(image: ChartImage, landing: number): Float32Array {
		const w = imageWeights(image.weights, this.#faceZoom, this.#faceSerial, -1);
		if (landing < 0) return w;
		const o = imageWeights(this.#weightScratch, this.#faceZoom, this.#faceSerial, landing);
		if (o[0] + o[1] + o[2] <= 0) return w;
		const a = image.admit;
		for (let i = 0; i < IMAGE_FACES; i++) w[i] = o[i] * (1 - a) + w[i] * a;
		return w;
	}

	/** A face made ready (#prepareFace) in place of `old` among the image's faces, or as one more. */
	#faceInto(
		chart: ChartConfig,
		image: ChartImage,
		old: ImageFace | null,
		now: Float32Array,
		dx: number,
		dy: number,
		gesture = false
	): ImageFace {
		const face = this.#prepareFace(chart, old, now, dx, dy, gesture);
		if (face !== old) {
			const i = old ? image.faces.indexOf(old) : -1;
			if (i >= 0) image.faces[i] = face;
			else image.faces.push(face);
			if (old && image.front === old) image.front = face;
			if (old && image.landing === old) image.landing = null;
		}
		return face;
	}

	/** The image drawn whole this frame, and shown alone: with none to show (a full-cost frame). */
	#drawWhole(
		chart: ChartConfig,
		image: ChartImage,
		layer: LayerConfig,
		now: Float32Array,
		clock: number,
		content: number,
		shared: number,
		typeX: string,
		typeY: string
	): void {
		for (let i = 0; i < image.faces.length; i++) image.faces[i].drawn = false;
		image.next = -1;
		image.back = null;
		image.landing = null;
		const face = this.#faceInto(chart, image, image.front ?? image.faces[0] ?? null, now, 0, 0);
		face.content = content;
		face.shared = shared;
		face.typeX = typeX;
		face.typeY = typeY;
		face.serial = ++image.serial;
		face.forTime = clock;
		image.front = face;
		image.weights.fill(0);
		image.floor.fill(0);
		image.weights[image.faces.indexOf(face)] = 1;
		chart.imageUse = layer;
		chart.imageActive = true;
		chart.imageStretched = false;
		chart.imageCull = face;
		chart.imageWhole = true;
	}

	#aheadScratch = new Float32Array(16);

	/** How far `to` ([p1, p2, p3] for x then y) is zoomed from `now`, in logs of the span on the axis where that is more. */
	#zoomTo(now: Float32Array, to: Float64Array): number {
		const z = Math.max(Math.abs(Math.log(to[2] / now[2])), Math.abs(Math.log(to[5] / now[6])));
		return Number.isFinite(z) ? z : 0;
	}
	#leadScratch = { lead: 0, atEnd: false };

	/** Where the chart's scales are moving to (gpuTargetInto), into chart.zoomEnd; null when a scale does not say. */
	#zoomEndFor(chart: ChartConfig, x: ScaleInstance, y: ScaleInstance): Float64Array | null {
		if (!x.gpuTargetInto || !y.gpuTargetInto) return null;
		x.gpuTargetInto(chart.zoomEnd, 0);
		y.gpuTargetInto(chart.zoomEnd, 3);
		return chart.zoomEnd;
	}

	/** The chart's image not shown from this frame: the layer drawn live. */
	#endImage(chart: ChartConfig): void {
		chart.imageUse = null;
		chart.imageActive = false;
		chart.pressKnown = false;
		chart.imageStretched = false;
		if (chart.image) {
			chart.image.next = -1;
			chart.image.back = null;
			chart.image.landing = null;
		}
	}

	/** The gesture's reach, fixed at its first frame (#reachBoxFor). */
	#setPress(chart: ChartConfig, now: Float32Array): void {
		chart.pressScales.set(now);
		const m = this.#marginsFor(chart, now);
		chart.pressMargins.left = m.left;
		chart.pressMargins.right = m.right;
		chart.pressMargins.top = m.top;
		chart.pressMargins.bottom = m.bottom;
		chart.pressKnown = true;
	}

	/** The first layer of the chart's plan that may be shown as its image, in a 1-sample run, in the plot. */
	#imageLayer(chart: ChartConfig): LayerConfig | null {
		const plan = chart.renderPlan;
		let run = 0;
		for (let i = 0; i < plan.length; i++) {
			while (run < chart.runEnds.length - 1 && i >= chart.runEnds[run]) run++;
			const layer = plan[i];
			if (!layer.image?.() || layer.space === 'cell' || !layer.cachedPipeline) continue;
			if (chart.runSamples[run] !== 1) continue;
			return layer;
		}
		return null;
	}

	/**
	 * A face made ready to be drawn for the chart's scales `now`, its x and y
	 * domains moved on by `dx` and `dy` (a renewal's lead): its texture (made,
	 * or made again for another size), its frame uniforms, its widened
	 * scales, the composite's uniform. `face` is reused when it fits.
	 */
	#prepareFace(
		chart: ChartConfig,
		face: ImageFace | null,
		now: Float32Array,
		dx: number,
		dy: number,
		gesture = false
	): ImageFace {
		const device = this.#device!;
		const vp = chart.viewport;
		// A renewal's lead: the domains where the view will be (a span in its
		// own units, the end moved with the start).
		const base = this.#baseScratch;
		base.set(now);
		base[0] += dx;
		base[1] += dx;
		base[4] += dy;
		base[5] += dy;
		// A pan's renewal (`gesture`) with a pointer over the chart: what the
		// gesture can reach (fixed at its start), which is what it is asked to
		// hold. (With none, a linked chart, the pan has no such limit: a margin
		// around where it is.) Else what the pointer can
		// reach: a zoom's image is of more than the view it is drawn for, since
		// it is shown while the view is wider than it (a zoom out leaves it
		// behind), and an image short of the view shows where it ends.
		const margins =
			gesture && chart.pressKnown && chart.reachKnown
				? boxMargins(
						this.#reachBoxFor(chart, base),
						vp.width,
						vp.height,
						this.#maxTextureSize(),
						chart.margins
					)
				: this.#marginsFor(chart, base);
		const rect = imageRect(vp.width, vp.height, margins);
		if (!face || face.texture.width < rect.texW || face.texture.height < rect.texH) {
			// Grown, never shrunk (rounded up a little): a size that moves with
			// the pointer does not make a texture a frame.
			const texW = Math.min(this.#maxTextureSize(), Math.ceil(rect.texW / 256) * 256);
			const texH = Math.min(this.#maxTextureSize(), Math.ceil(rect.texH / 256) * 256);
			if (face) this.#dropFace(face);
			const texture = device.createTexture({
				label: `pan-image-${chart.chartId}`,
				size: [Math.max(texW, face?.texture.width ?? 0), Math.max(texH, face?.texture.height ?? 0)],
				format: this.#presentationFormat!,
				usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING
			});
			const view = texture.createView();
			const frameBuffer = device.createBuffer({
				label: `pan-image-frame-${chart.chartId}`,
				size: FRAME_UNIFORM_BYTES,
				usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
			});
			const atlas = this.#atlasStandIns();
			const frameGroup = device.createBindGroup({
				label: `pan-image-frame-${chart.chartId}`,
				layout: this.#getOrCreateFrameLayout(),
				entries: [
					{ binding: 0, resource: { buffer: frameBuffer } },
					{ binding: ATLAS_TEXTURE_BINDING, resource: atlas.view },
					{ binding: ATLAS_SAMPLER_BINDING, resource: this.#atlasSampler() },
					{ binding: ATLAS_ENTRIES_BINDING, resource: { buffer: atlas.entries } }
				]
			});
			const params = device.createBuffer({
				label: `pan-image-params-${chart.chartId}`,
				size: IMAGE_PARAMS_BYTES,
				usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
			});
			this.#ensureImagePipeline();
			const scales = new Float32Array(now.length);
			face = {
				rect,
				texture,
				view,
				frameBuffer,
				frameGroup,
				params,
				base: new Float32Array(now.length),
				scales,
				scalesRows: new Uint32Array(scales.buffer),
				plotX: vp.x,
				plotY: vp.y,
				content: -1,
				shared: -1,
				drawn: false,
				typeX: '',
				typeY: '',
				serial: 0,
				forTime: 0
			};
		}
		face.rect = rect;
		face.plotX = vp.x;
		face.plotY = vp.y;
		face.drawn = false;
		face.base.set(base);
		widenScales(face.scales, face.base, rect);
		// Its frame: the chart's, its size the image's and its range the whole
		// of it, no cell around it.
		const frame = this.#imageFrameScratch;
		frame.set(chart.frameUniformData!);
		frame[0] = frame[4] = rect.texW;
		frame[1] = frame[5] = rect.texH;
		frame[2] = frame[3] = 0;
		frame[16] = frame[17] = 0;
		frame[18] = rect.texW;
		frame[19] = rect.texH;
		device.queue.writeBuffer(face.frameBuffer, 0, frame);
		device.queue.writeBuffer(
			face.params,
			0,
			imageParams(
				this.#imageParamsScratch,
				face.scales,
				rect,
				vp.x,
				vp.y,
				face.texture.width,
				face.texture.height
			)
		);
		return face;
	}

	#baseScratch = new Float32Array(16);

	#maxTextureSize(): number {
		return this.#device?.limits.maxTextureDimension2D ?? 8192;
	}

	/**
	 * Where the chart's data lies in plot px under `scales` (the x and y
	 * scales' extents, gpuExtentInto), into chart.dataBox; null when a scale
	 * does not say.
	 */
	#dataBoxFor(chart: ChartConfig, scales: Float32Array): DataBox | null {
		const x = chart.xScaleId ? this.#scaleIdToInstance.get(chart.xScaleId) : undefined;
		const y = chart.yScaleId ? this.#scaleIdToInstance.get(chart.yScaleId) : undefined;
		if (!x?.gpuExtentInto || !y?.gpuExtentInto) return null;
		x.gpuExtentInto(chart.extentX);
		y.gpuExtentInto(chart.extentY);
		const vp = chart.viewport;
		return dataBox(scales, chart.extentX, chart.extentY, vp.width, vp.height, chart.dataBox);
	}

	/**
	 * The margins of an image drawn at `scales`: what the pointer can still
	 * drag into view, as far as there is data (reachMargins), within the
	 * device's texture size. Into chart.margins.
	 */
	#marginsFor(chart: ChartConfig, scales: Float32Array): Margins {
		const vp = chart.viewport;
		const dpr = window.devicePixelRatio || 1;
		const r = chart.reach;
		return reachMargins(
			vp.width,
			vp.height,
			dpr,
			chart.reachKnown ? this.#reachOf(r) : null,
			this.#dataBoxFor(chart, scales),
			this.#maxTextureSize(),
			chart.margins
		);
	}

	/**
	 * What a drag from where the pointer is can bring into view, in plot px
	 * under this frame's scales: the plot and the margins an image would
	 * need now. Into chart.reachBox.
	 */
	#reachBoxFor(chart: ChartConfig, now: Float32Array): DataBox {
		const vp = chart.viewport;
		const box = chart.reachBox;
		if (!chart.pressKnown) {
			const m = this.#marginsFor(chart, now);
			box.x0 = -m.left;
			box.x1 = vp.width + m.right;
			box.y0 = -m.top;
			box.y1 = vp.height + m.bottom;
			return box;
		}
		// The gesture's reach, fixed at its start, where the view is now: its
		// ends in the scales' units at the press, in plot px under `now`.
		const p = chart.pressScales;
		const m = chart.pressMargins;
		const w = vp.width;
		const h = vp.height;
		const xLo = p[0] - m.left / (w * p[2]);
		const xHi = p[0] + (w + m.right) / (w * p[2]);
		const yLo = p[4] - m.bottom / (h * p[6]);
		const yHi = p[4] + (h + m.top) / (h * p[6]);
		const kx = now[2] * w;
		const ky = now[6] * h;
		const a = (xLo - now[0]) * kx;
		const b = (xHi - now[0]) * kx;
		const c = h - (yLo - now[4]) * ky;
		const d = h - (yHi - now[4]) * ky;
		box.x0 = Math.min(a, b);
		box.x1 = Math.max(a, b);
		box.y0 = Math.min(c, d);
		box.y1 = Math.max(c, d);
		return box;
	}

	/** A chart's reach (left, right, up, down) as reachMargins takes it, in one held object. */
	#reachOf(r: Float64Array): Reach {
		const reach = this.#reachScratch;
		reach.left = r[0];
		reach.right = r[1];
		reach.up = r[2];
		reach.down = r[3];
		return reach;
	}
	#reachScratch: Reach = { left: 0, right: 0, up: 0, down: 0 };

	#imageFrameScratch = new Float32Array(FRAME_UNIFORM_BYTES / 4);
	#imageParamsScratch = new Float32Array(IMAGE_PARAMS_BYTES / 4);

	/** A face as a plot, for the placement of the layer it is of (its size; its range is the whole). */
	#imageViewport(face: ImageFace): PlotViewport {
		const v = this.#imageViewportScratch;
		v.width = face.rect.texW;
		v.height = face.rect.texH;
		v.scissorWidth = face.rect.texW;
		v.scissorHeight = face.rect.texH;
		return v;
	}
	#imageViewportScratch: PlotViewport = {
		x: 0,
		y: 0,
		width: 0,
		height: 0,
		scissorX: 0,
		scissorY: 0,
		scissorWidth: 0,
		scissorHeight: 0,
		drawable: true
	};

	/**
	 * This frame's drawing of the chart's image, after its placement ran for
	 * it: the front whole, or a renewal's slice into the back (the first
	 * clears it; the last swaps the faces). A renewal's first frame (its cull)
	 * draws nothing.
	 */
	#drawImage(encoder: GPUCommandEncoder, chart: ChartConfig): void {
		const image = chart.image!;
		const layer = image.layer;
		if (chart.imageWhole) {
			const front = image.front!;
			const pass = this.#beginImagePass(encoder, chart, front, true);
			const bound = bindLayerData(pass, layer.renderer, null);
			if (bound !== null) layer.draw(pass);
			pass.end();
			front.drawn = bound !== null;
			front.content = this.#contentAsDrawn(layer);
			// Not drawable now (a buffer given up): the layer is drawn instead.
			if (!front.drawn) chart.imageUse = null;
			return;
		}
		// A renewal's first frame: its cull ran; its slices from the next.
		if (chart.imageCull === image.back) return;
		const slice = chart.imageSlice;
		if (slice < 0) return;
		const back = image.back!;
		const pass = this.#beginImagePass(encoder, chart, back, slice === 0);
		const bound = bindLayerData(pass, layer.renderer, null);
		const drew = bound !== null && (layer.drawImageSlice?.(pass, slice) ?? false);
		pass.end();
		if (drew && slice === 0) back.content = this.#contentAsDrawn(layer);
		if (!drew) {
			this.#count('renew:stopped');
			image.next = -1;
			image.back = null;
			return;
		}
		this.#count('slice');
		if (slice + 1 < image.slices) {
			image.next = slice + 1;
			return;
		}
		// Whole: in the mix from the next frame (#mixWeights), by where the
		// view is among the faces, brought in over IMAGE_FADE_FRAMES.
		back.drawn = true;
		back.serial = ++image.serial;
		image.landing = back;
		image.admit = 0;
		image.back = null;
		image.next = -1;
	}

	/**
	 * The layer's content version once an image's first draw has bound its
	 * data: what the image is of. Taken then, not when the image was decided
	 * on: the draw itself binds what it draws from, and a binding made new by
	 * it is the image's own.
	 */
	#contentAsDrawn(layer: LayerConfig): number {
		return (layer.renderer as { contentVersion?: number }).contentVersion ?? 0;
	}

	/** A pass drawing into a face, under its frame and widened scales; cleared, or onto what it holds. */
	#beginImagePass(
		encoder: GPUCommandEncoder,
		chart: ChartConfig,
		face: ImageFace,
		clear: boolean
	): GPURenderPassEncoder {
		const pass = encoder.beginRenderPass({
			label: `${chart.chartId} pan image`,
			colorAttachments: [
				{
					view: face.view,
					clearValue: { r: 0, g: 0, b: 0, a: 0 },
					loadOp: clear ? 'clear' : 'load',
					storeOp: 'store'
				}
			]
		});
		pass.setViewport(0, 0, face.rect.texW, face.rect.texH, 0, 1);
		pass.setScissorRect(0, 0, face.rect.texW, face.rect.texH);
		pass.setImmediates(
			0,
			this.#immediatesFor(chart, chart.image!.layer.renderer, face.scales, false)
		);
		pass.setBindGroup(0, face.frameGroup);
		pass.setBindGroup(2, this.#scaleResourcesBindGroup!);
		pass.setPipeline(chart.image!.layer.cachedPipeline!);
		return pass;
	}

	/** Give up the chart's image: both faces, after the frame under way. */
	#dropImage(chart: ChartConfig): void {
		const image = chart.image;
		if (!image) return;
		chart.image = null;
		chart.imageUse = null;
		chart.imageCull = null;
		for (const face of image.faces) this.#dropFace(face);
		if (image.fade) this.retire(image.fade);
	}

	#dropFace(face: ImageFace): void {
		this.retire(face.frameBuffer);
		this.retire(face.params);
		const texture = face.texture;
		this.#device?.queue.onSubmittedWorkDone().then(() => texture.destroy());
	}

	/**
	 * The composite's group for the image's faces (a face missing stands as
	 * the first, at no weight), and this frame's weights written: only when
	 * they moved. The group is made again when a face is (a texture grown).
	 */
	#compositeGroup(image: ChartImage): GPUBindGroup {
		const device = this.#device!;
		const faces = image.faces;
		image.fade ??= device.createBuffer({
			label: 'pan-image-mix',
			size: IMAGE_FADE_BYTES,
			usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
		});
		// Each face's weight; for one with none, how much it lies under the mix,
		// as a negative weight (shown only where those in the mix do not reach).
		const w = this.#fadeScratch;
		for (let i = 0; i < IMAGE_FACES; i++) {
			w[i] = image.weights[i] > 0 ? image.weights[i] : -image.floor[i];
		}
		const last = image.written;
		if (w[0] !== last[0] || w[1] !== last[1] || w[2] !== last[2]) {
			device.queue.writeBuffer(image.fade, 0, w);
			last.set(w);
		}
		const made = image.groupFaces;
		let same = image.group !== null;
		for (let i = 0; i < IMAGE_FACES; i++) {
			const f = i < faces.length ? faces[i] : null;
			if (made[i] !== f) same = false;
			made[i] = f;
		}
		if (same) return image.group!;
		const a = faces[0];
		const b = faces[1] ?? a;
		const c = faces[2] ?? a;
		image.group = device.createBindGroup({
			label: 'pan-image-composite',
			layout: this.#imageLayout!,
			entries: [
				{ binding: 0, resource: { buffer: a.params } },
				{ binding: 1, resource: a.view },
				{ binding: 2, resource: this.#imageSampler! },
				{ binding: 3, resource: { buffer: b.params } },
				{ binding: 4, resource: b.view },
				{ binding: 5, resource: { buffer: image.fade } },
				{ binding: 6, resource: { buffer: c.params } },
				{ binding: 7, resource: c.view }
			]
		});
		return image.group;
	}

	#imagePipeline: GPURenderPipeline | null = null;
	#imageLayout: GPUBindGroupLayout | null = null;
	#imageSampler: GPUSampler | null = null;

	/**
	 * The composite of a pan image (IMAGE_COMPOSITE_WGSL): one triangle over
	 * the plot, at one sample, reading the chart's immediates for this
	 * frame's scales. Premultiplied over what is beneath.
	 */
	#ensureImagePipeline(): GPURenderPipeline {
		if (this.#imagePipeline) return this.#imagePipeline;
		const device = this.#device!;
		const module = device.createShaderModule({
			label: 'pan-image-composite',
			code: IMAGE_COMPOSITE_WGSL
		});
		this.#imageLayout = device.createBindGroupLayout({
			label: 'pan-image-composite',
			entries: [
				{ binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
				{ binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: {} },
				{ binding: 2, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
				{ binding: 3, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
				{ binding: 4, visibility: GPUShaderStage.FRAGMENT, texture: {} },
				{ binding: 5, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
				{ binding: 6, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
				{ binding: 7, visibility: GPUShaderStage.FRAGMENT, texture: {} }
			]
		});
		this.#imageSampler = device.createSampler({
			label: 'pan-image',
			magFilter: 'linear',
			minFilter: 'linear'
		});
		this.#imagePipeline = device.createRenderPipeline({
			label: 'pan-image-composite',
			layout: device.createPipelineLayout({
				label: 'pan-image-composite',
				bindGroupLayouts: [this.#imageLayout],
				immediateSize: CHART_SCALE_IMMEDIATE_SIZE
			}),
			vertex: { module, entryPoint: 'imageVertex' },
			fragment: {
				module,
				entryPoint: 'imageFragment',
				targets: [
					{
						format: this.#presentationFormat!,
						blend: {
							color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
							alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' }
						}
					}
				]
			},
			primitive: { topology: 'triangle-list' }
		});
		return this.#imagePipeline;
	}

	#compositePipeline: GPURenderPipeline | null = null;

	/**
	 * Lays a chart's scratch texture over the canvas: one triangle over the
	 * whole target, each fragment its texel. Premultiplied, as every layer
	 * draws: a multisampled run resolved over transparent and then laid over
	 * the canvas is that run drawn on the canvas.
	 */
	#ensureCompositePipeline(): GPURenderPipeline {
		if (this.#compositePipeline) return this.#compositePipeline;
		const module = this.#device!.createShaderModule({
			label: 'chart-scratch-composite',
			code: /* wgsl */ `
@group(0) @binding(0) var scratch: texture_2d<f32>;

@vertex
fn vertexMain(@builtin(vertex_index) index: u32) -> @builtin(position) vec4<f32> {
	// (0,0), (2,0), (0,2): a triangle that covers the clip square.
	let corner = vec2<f32>(f32((index << 1u) & 2u), f32(index & 2u));
	return vec4<f32>(corner * 2.0 - 1.0, 0.0, 1.0);
}

@fragment
fn fragmentMain(@builtin(position) position: vec4<f32>) -> @location(0) vec4<f32> {
	return textureLoad(scratch, vec2<i32>(position.xy), 0);
}
`
		});
		this.#compositePipeline = this.#device!.createRenderPipeline({
			label: 'chart-scratch-composite',
			layout: 'auto',
			vertex: { module, entryPoint: 'vertexMain' },
			fragment: {
				module,
				entryPoint: 'fragmentMain',
				targets: [
					{
						format: this.#presentationFormat!,
						blend: {
							color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
							alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' }
						}
					}
				]
			},
			primitive: { topology: 'triangle-list' }
		});
		return this.#compositePipeline;
	}

	// =========================================================================
	// GETTERS
	// =========================================================================

	get device(): GPUDevice | null {
		return this.#device;
	}
	/**
	 * The tables' resident columns: one buffer a column, shared by the marks
	 * that draw it (TableColumns). Made when first asked for.
	 */
	get tableColumns(): TableColumns {
		return (this.#tableColumns ??= new TableColumns(this));
	}
	#tableColumns: TableColumns | null = null;

	/**
	 * Move each time scale's GPU origin to where its marks count from
	 * (TimeScaleState.queryOrigin, which moves when the view is 64 of its
	 * widths away). What it is is the chart's: its params are the domain less
	 * it. Every mark and guide layer on a time scale says the origins of its
	 * own values (RendererCommit.originX) and is drawn through params counted
	 * from those, so nothing waits for anything: the origin moves at once, and
	 * a layer re-based later draws right meanwhile.
	 *
	 * After the frame's submit, never inside a frame: a layer that says no
	 * origin is drawn through the chart's params as they are, and a frame must
	 * see one origin throughout. The scale joins the loop, so the next frame
	 * draws its charts.
	 * A pan image made at the old origin is given up: the composite compares
	 * its params with the chart's.
	 */
	#stepTimeOrigins(): void {
		const scales = this.#timeScales;
		for (let i = 0; i < scales.length; i++) {
			const scale = scales[i];
			if (!scale.setGpuOrigin(scale.queryOriginNow)) continue;
			this.timeOriginSteps++;
			const charts = scale._affectedChartsArray;
			if (!charts) continue;
			for (let c = 0; c < charts.length; c++) {
				const chart = this.#registeredCharts.get(charts[c]);
				if (!chart) continue;
				this.#dropImage(chart);
				this.invalidateChart(chart.chartId);
			}
		}
	}
	/** GPU origin steps taken: for a test page's count. */
	timeOriginSteps = 0;

	/**
	 * The masks over the tables' resident rows: a bit a row a set of clauses,
	 * shared by the marks under that set (TableMasks). Made when first asked
	 * for; from then on a frame computes whichever of them changed, in one
	 * compute pass, before its draws.
	 */
	get tableMasks(): TableMasks {
		if (!this.#tableMasks) {
			const masks = new TableMasks(this);
			this.#tableMasks = masks;
			this.registerComputeWork('table-masks', (encoder) => masks.encode(encoder));
		}
		return this.#tableMasks;
	}
	#tableMasks: TableMasks | null = null;

	/**
	 * Rows set in a bit a row, as their indices in order and an indirect
	 * draw's arguments (BitsetCompactor): one scratch for every mark that
	 * draws a list of rows. Made when first asked for.
	 */
	get bitsetCompactor(): BitsetCompactor {
		return (this.#bitsetCompactor ??= new BitsetCompactor(this));
	}
	#bitsetCompactor: BitsetCompactor | null = null;

	/**
	 * A grid of slots over a plot, for a front end that keeps rows a cell
	 * (a scatter's culling): one scratch for every mark, as the compactor's,
	 * since its reader clears it. Made when first asked for.
	 */
	get cullGrid(): ScratchBuffer {
		return (this.#cullGrid ??= new ScratchBuffer(this, 'cull grid'));
	}
	#cullGrid: ScratchBuffer | null = null;

	/**
	 * Resident rows from which a scatter not faceted draws only the rows each
	 * cell of its plot keeps (DotsDriver's culling). Below it every row is
	 * drawn. Read when a mark sets up: a test page sets 0 before mounting to
	 * cull every scatter.
	 */
	cullFrom = 50_000;
	/**
	 * A measurement switch, not a mode: a chart at rest is shown as its pan
	 * image too (drawn whole, exact), for a test page to compare with the live
	 * draw pixel by pixel (/test/column-morph?capture=1).
	 */
	panImageAtRest = false;
	/**
	 * A measurement switch, not a mode: every chart renders into a texture of
	 * its own, kept between frames, in place of its canvas's current texture,
	 * so nothing is shown. Everything else a frame does stays, a view per chart
	 * per frame included. A test page sets it to measure what taking a canvas
	 * texture every frame costs (Blink's collector finalizes each one).
	 */
	offscreenFrames = false;
	#offscreenTextures = new WeakMap<ChartConfig, GPUTexture>();

	/**
	 * The chart's canvas texture for this frame, destroying the one it rendered
	 * into last.
	 *
	 * Chrome counts each canvas texture's pixels against the garbage collector
	 * and frees what it holds only when Blink finalizes its wrapper, on the main
	 * thread: with every chart redrawing at 120 Hz, major GCs follow one another
	 * and their sweeps run 20 to 160 ms (dropped frames). Presenting a frame
	 * already destroys its texture by spec (WebGPU §21.2, "expire the current
	 * texture", without touching the drawing buffer that is shown), but Chrome's
	 * expiry leaves the expensive part to the finalizer; a script's destroy()
	 * does it at once. Measured on a standalone page with 26 canvases: sweep time
	 * 358 to 43 ms, longest slice 84 to 6.8 ms, no dropped frames.
	 *
	 * Destroyed only when the canvas hands out a DIFFERENT texture: the canvas
	 * returns the same object until it expires, so a different one proves the
	 * last has been presented. Work already submitted with it is safe: destroy()
	 * frees memory only after that work completes (§6.1.4).
	 */
	#acquireCanvasTexture(chart: ChartConfig): GPUTexture {
		const texture = chart.context.getCurrentTexture();
		const last = chart.lastCanvasTexture;
		if (last !== null && last !== texture) last.destroy();
		chart.lastCanvasTexture = texture;
		return texture;
	}

	/** The chart's kept texture at its canvas's size (offscreenFrames). */
	#offscreenTexture(chart: ChartConfig): GPUTexture {
		const { width, height } = chart.canvas;
		let texture = this.#offscreenTextures.get(chart);
		if (!texture || texture.width !== width || texture.height !== height) {
			texture?.destroy();
			texture = this.#device!.createTexture({
				label: `offscreen-${chart.chartId}`,
				size: [Math.max(1, width), Math.max(1, height)],
				format: this.#presentationFormat!,
				usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC
			});
			this.#offscreenTextures.set(chart, texture);
		}
		return texture;
	}
	/**
	 * Rows a cell keeps and the cell's side in CSS pixels, in place of what
	 * each scatter's look says (dots-cull.ts: cullK, cullCell): for measuring
	 * the rules on a test page. null: the rules. Read when a mark sets up.
	 */
	cullK: number | null = null;
	cullCell: number | null = null;
	/** Rows a culled cell counts at most, in place of the rule's (cullSaturation). */
	cullSaturate: number | null = null;
	/**
	 * Where a culled scatter's cells sit against the rule's cell: each is
	 * `cullLadder` to 2 × `cullLadder` times it (dots-cull.ts, CULL_LADDER).
	 * null: CULL_LADDER. For measuring on a test page; read every frame.
	 */
	cullLadder: number | null = null;
	/**
	 * Encode each M4 decimation dispatch in a compute pass of its own,
	 * labelled `m4:<dispatch>`, so a page's pass timer times them apart
	 * (/test/m4-decimation?m4split=1). Off: one pass, `m4`. For measuring
	 * only: a pass boundary is a cost of its own.
	 */
	m4SplitPasses = false;

	get presentationFormat(): GPUTextureFormat | null {
		return this.#presentationFormat;
	}
	get msaaSampleCount(): number {
		return this.#msaaSampleCount;
	}
	get isInitialized(): boolean {
		return this.#initialized;
	}

	/**
	 * Promise that resolves when WebGPU initialization completes.
	 * Use this instead of polling isInitialized.
	 * @returns {Promise<boolean>}
	 */
	get ready(): Promise<boolean> {
		return this.#readyPromise;
	}

	get colorConfigBuffer(): GPUBuffer | null {
		return this.#colorConfigBuffer;
	}

	get colorRampBuffer(): GPUBuffer | null {
		return this.#colorRampBuffer;
	}

	get colorPaletteBuffer(): GPUBuffer | null {
		return this.#colorPaletteBuffer;
	}

	/**
	 * Keep a mark's scale block filled on frames its chart draws. Register
	 * again with new ids, after removing the old one, when the list changes.
	 */
	registerScaleBlock(chartId: string, block: ScaleBlock): { remove(): void } {
		const n = block.scaleIds.length * 4;
		const entry: ScaleBlockEntry = {
			...block,
			view: new Float32Array(n),
			last: new Float32Array(n).fill(NaN)
		};
		let blocks = this.#scaleBlocks.get(chartId);
		if (!blocks) this.#scaleBlocks.set(chartId, (blocks = new Set()));
		blocks.add(entry);
		this.invalidateChart(chartId);
		return {
			remove: () => {
				blocks.delete(entry);
				if (blocks.size === 0 && this.#scaleBlocks.get(chartId) === blocks)
					this.#scaleBlocks.delete(chartId);
			}
		};
	}

	// =========================================================================
	// PRE-RENDER COMPUTE WORK
	// =========================================================================

	/**
	 * Register a compute function to run before the render passes.
	 *
	 * With a `chartId`, only on frames that chart draws: M4 decimation, whose
	 * output only its own chart reads, and which otherwise re-binned on every
	 * frame any chart on the page drew. Without one, every rendered frame.
	 */
	registerComputeWork(key: string, computeFn: ComputeWorkFn, chartId: string | null = null): void {
		this.#computeWork.set(key, { fn: computeFn, chartId });
	}

	removeComputeWork(key: string): void {
		this.#computeWork.delete(key);
	}

	// =========================================================================
	// STAGED WRITES
	// =========================================================================

	#staged: StagedWriter[] = [];

	/**
	 * A renderer has writes to apply: its `flush` is called at the start of
	 * the next frame one of its charts draws (`drawsThisFrame`), and it is
	 * then forgotten until it asks again. Until then its buffers hold what the
	 * last frame drew. The renderer invalidates its charts itself.
	 */
	stageWrites(writer: StagedWriter): void {
		this.#staged.push(writer);
	}

	/** A renderer that asked and is going away. */
	unstageWrites(writer: StagedWriter): void {
		const at = this.#staged.indexOf(writer);
		if (at >= 0) this.#staged.splice(at, 1);
	}

	#flushStaged(): void {
		const staged = this.#staged;
		const count = staged.length;
		if (count === 0) return;
		const registered = this.#registeredCharts;
		const frameId = this.#frameId;
		let kept = 0;
		for (let i = 0; i < count; i++) {
			const writer = staged[i];
			const charts = writer.flushCharts();
			if (!drawsThisFrame(charts, registered, frameId)) {
				staged[kept++] = writer;
				continue;
			}
			writer.flush();
			// The flush asks for no redraw of its own (this frame draws it). Its
			// charts that are not in this frame still need one: a facet's cells.
			for (let j = 0; j < charts.length; j++) {
				const chart = registered.get(charts[j]);
				if (chart && chart._lastRenderFrame !== frameId) this.invalidateChart(charts[j]);
			}
		}
		// Anything that asked during the loop waits for the next frame.
		for (let i = count; i < staged.length; i++) staged[kept++] = staged[i];
		staged.length = kept;
	}

	// =========================================================================
	// RETIRED BUFFERS
	// =========================================================================

	#retiredBuffers: GPUBuffer[] = [];

	/**
	 * Give up a buffer that commands not yet submitted may still read: it is
	 * destroyed right after the next frame's submit, not now. Destroying a
	 * buffer that submitted work uses is allowed; destroying one that a
	 * command only recorded, or that the coming frame is about to read (a
	 * remap's old rows, a decimator's last output), invalidates that frame.
	 *
	 * For a buffer being REPLACED while its owner lives on. With no frame to
	 * come it waits for one, or for `destroy()`: retire what a frame follows.
	 */
	retire(buffer: GPUBuffer): void {
		this.#retiredBuffers.push(buffer);
	}

	#destroyRetired(): void {
		const retired = this.#retiredBuffers;
		for (let i = 0; i < retired.length; i++) retired[i].destroy();
		retired.length = 0;
	}

	#morphWork = new StagedWork('morph');
	#entityWork = new StagedWork('entities');

	/**
	 * Register a mark's morph work: its folds, remaps and resolves, before
	 * placement and the render passes, which read what it resolves. It runs on
	 * the frames one of `charts` draws (`drawsThisFrame`): `charts` is asked
	 * each frame and must return a held array. One compute pass for every mark
	 * that morphs this frame (StagedWork).
	 */
	registerMorphWork(key: string, work: MorphWork, charts: () => readonly string[]): void {
		this.#morphWork.register(key, work, charts);
	}

	removeMorphWork(key: string): void {
		this.#morphWork.remove(key);
	}

	/**
	 * Register a mark's entity step (EntityColumns): after the masks, whose bits
	 * it reads, and before the morphs, which copy what it gathers. A place of its
	 * own in the frame, not compute work: that runs in the order it was
	 * registered, and the mask store registers itself when first asked for.
	 */
	registerEntityWork(key: string, work: MorphWork, charts: () => readonly string[]): void {
		this.#entityWork.register(key, work, charts);
	}

	removeEntityWork(key: string): void {
		this.#entityWork.remove(key);
	}

	/** A morph's rows moved: no pan image of its charts this frame. */
	#noteMorphed = (ids: readonly string[]): void => {
		for (let c = 0; c < ids.length; c++) {
			const chart = this.#registeredCharts.get(ids[c]);
			if (chart) chart.morphedFrame = this.#frameId;
		}
	};

	#placementWork = new Map<string, PlacementWork>();
	/**
	 * The same, per chart: what #encodePlacement walks, by index, every frame.
	 * Kept beside the keyed map so registering stays a lookup and encoding
	 * allocates nothing (no iterator per chart, no scan of every chart's work).
	 */
	#placementByChart = new Map<string, PlacementWork[]>();
	#placementPassDescriptor: GPUComputePassDescriptor = { label: 'placement' };

	/**
	 * Register a renderer's placement for one chart: its kernels, encoded into
	 * the frame's one placement pass on frames that chart draws, after the
	 * slot and morph resolves and before the render passes. A faceted mark
	 * registers once per cell chart, each with its own key.
	 */
	registerPlacement(key: string, chartId: string, fn: PlacementWorkFn, owner?: unknown): void {
		this.removePlacement(key);
		const work = { fn, chartId, owner: owner ?? null };
		this.#placementWork.set(key, work);
		let list = this.#placementByChart.get(chartId);
		if (!list) this.#placementByChart.set(chartId, (list = []));
		list.push(work);
	}

	removePlacement(key: string): void {
		const work = this.#placementWork.get(key);
		if (!work) return;
		this.#placementWork.delete(key);
		const list = this.#placementByChart.get(work.chartId);
		if (!list) return;
		const at = list.indexOf(work);
		if (at >= 0) list.splice(at, 1);
		if (list.length === 0) this.#placementByChart.delete(work.chartId);
	}

	/**
	 * One compute pass for every placement this frame, as the slot resolve is
	 * one pass for every block: a pass per mark would cost a pass's overhead per
	 * mark on a dashboard. Per chart, groups 0 and 2 are set here, so a kernel
	 * reads the same frame uniforms and scale resources as the chart's draws.
	 */
	#encodePlacement(encoder: GPUCommandEncoder, charts: ChartConfig[]): void {
		if (this.#placementWork.size === 0) return;
		this.#placementEncoder = encoder;
		for (let i = 0; i < charts.length; i++) {
			const chart = charts[i];
			const list = this.#placementByChart.get(chart.chartId);
			if (!list || list.length === 0) continue;
			if (!chart.perFrameBindGroup || !chart.viewport.drawable || !chart.scalesKnown) continue;
			const imaged = chart.imageUse?.renderer ?? null;
			for (let j = 0; j < list.length; j++) {
				const work = list[j];
				// A layer shown as its image: its placement runs only to draw the
				// image (with the image's frame and widened scales), else not at all.
				const forImage = imaged !== null && work.owner === imaged;
				if (forImage && !chart.imageCull) continue;
				const image = forImage ? chart.imageCull : null;
				this.#placementFrameGroup = image ? image.frameGroup : chart.perFrameBindGroup;
				const given = image ? image.scales : chart.immediates;
				const immediates = this.#immediatesFor(chart, work.owner, given, !image);
				const rows =
					immediates !== given
						? this.#layerImmediateRows
						: image
							? image.scalesRows
							: chart.immediateRows;
				work.fn(
					this.#openPlacement,
					immediates,
					rows,
					image ? this.#imageViewport(image) : chart.viewport
				);
			}
		}
		this.#closePlacement();
	}

	#placementEncoder: GPUCommandEncoder | null = null;
	#placementPass: GPUComputePassEncoder | null = null;

	/**
	 * The frame's placement pass, begun by the first work that has something to
	 * dispatch: an empty pass is a pass's overhead, and its timestamps (a test
	 * page's timer) are never written. With the chart's groups each time: work
	 * that ran other pipelines before (a compactor's, with groups of their own)
	 * leaves the next its chart's all the same.
	 */
	#openPlacement = (): GPUComputePassEncoder => {
		const pass = (this.#placementPass ??= this.#placementEncoder!.beginComputePass(
			this.#placementPassDescriptor
		));
		this.rebindPlacement(pass);
		return pass;
	};

	#closePlacement(): void {
		this.#placementPass?.end();
		this.#placementPass = null;
		this.#placementEncoder = null;
		this.#placementFrameGroup = null;
	}

	/** The chart whose placement is being encoded: its frame bind group. */
	#placementFrameGroup: GPUBindGroup | null = null;

	/**
	 * Groups 0 and 2 of the chart whose placement is being encoded, set again:
	 * for placement work that dispatched a pipeline of another layout (the
	 * BitsetCompactor's own group 0) and then dispatches one of the chart's.
	 */
	rebindPlacement(pass: GPUComputePassEncoder): void {
		if (!this.#placementFrameGroup) return;
		pass.setBindGroup(0, this.#placementFrameGroup);
		pass.setBindGroup(2, this.#scaleResourcesBindGroup!);
	}

	// =========================================================================
	// CLEANUP
	// =========================================================================

	#destroyColorScaleBuffers(): void {
		this.#colorConfigBuffer?.destroy();
		this.#colorRampBuffer?.destroy();
		this.#colorPaletteBuffer?.destroy();
		this.#sizeConfigBuffer?.destroy();
		// The slot tables and their resolve inputs and output.
		this.#identitySlotBuffer?.destroy();
		this.#identitySlotBufferTo?.destroy();
		this.#identitySlotResolved?.destroy();

		this.#colorConfigBuffer = null;
		this.#colorRampBuffer = null;
		this.#colorPaletteBuffer = null;
		this.#sizeConfigBuffer = null;
		this.#identitySlotBuffer = null;
		this.#identitySlotBufferTo = null;
		this.#identitySlotResolved = null;
		this.#slotResolveBindGroup = null;
		this.#identitySlots = null;
	}

	destroy(): void {
		this.#destroyed = true;

		// Stop animation loop
		this.#animationLoop?.destroy();
		this.#animationLoop = null;

		// Both hold this coordinator: the listener from `document`, the observer
		// through the canvases it watches.
		if (this.#boundPageVisibilityHandler) {
			document.removeEventListener('visibilitychange', this.#boundPageVisibilityHandler);
			this.#boundPageVisibilityHandler = null;
		}
		this.#visibilityObserver?.disconnect();
		this.#visibilityObserver = null;
		this.#chartIOVisible.clear();

		// Before the retired buffers go: their buffers are retired into them.
		// The masks first: they hold columns.
		if (this.#tableMasks) this.removeComputeWork('table-masks');
		this.#tableMasks?.destroy();
		this.#tableMasks = null;
		this.#tableColumns?.destroy();
		this.#tableColumns = null;
		this.#bitsetCompactor?.destroy();
		this.#bitsetCompactor = null;
		this.#cullGrid?.destroy();
		this.#cullGrid = null;
		this.#compositePipeline = null;
		if (this.#prepTimer !== null) clearTimeout(this.#prepTimer);
		this.#prepTimer = null;
		this.#prep = null;
		this.#prepChart = null;
		this.#imagePipeline = null;
		this.#imageLayout = null;
		this.#imageSampler = null;

		// Destroy retained and pending-release renderers
		for (const retained of this.#retainedRenderers.values()) {
			retained.destroy();
		}
		this.#retainedRenderers.clear();
		for (let i = 0; i < this.#pendingReleases.length; i++) {
			this.#pendingReleases[i].destroy();
		}
		this.#pendingReleases.length = 0;

		// Force release all renderer resources
		for (const rendererId of this.#rendererRegistry.keys()) {
			this.releaseRenderer(rendererId);
		}
		this.#rendererRegistry.clear();

		this.#animatedSources.clear();
		this.#animatedSourcesArray.length = 0;
		this.#hoveredCharts.clear();

		// Cleanup MSAA textures
		// for (const msaa of this.#msaaCache.values()) {
		// 	msaa.texture?.destroy();
		// }
		// this.#msaaCache.clear();

		this.#scaleResourcesLayout = null;
		this.#scaleResourcesBindGroup = null;

		this.#destroyColorScaleBuffers();

		// Cleanup charts
		for (const [, chartConfig] of this.#registeredCharts) {
			chartConfig.frameUniformsBuffer?.destroy();
		}
		this.#registeredCharts.clear();
		this.#dirtyChartsArray.length = 0;

		// Cleanup layouts
		this.#dataLayouts.clear();
		this.#frameLayout = null;
		this.#pendingScaleMappings.clear();
		this.#scaleBlocks.clear();
		this.#pendingLayers.clear();
		this.#morphWork.clear();
		this.#entityWork.clear();
		this.#staged.length = 0;
		this.#destroyRetired();

		// Destroy device
		this.#device?.destroy();
		this.#device = null;

		this.#initialized = false;
	}
}

// =============================================================================
// CONTEXT HELPERS
// =============================================================================

export function setGPUCoordinator(config: GPUCoordinatorConfig = {}): GPUCoordinator {
	const coordinator = new GPUCoordinator(config);

	if (typeof window !== 'undefined') {
		coordinator.initialize().catch((error) => {
			console.error('Failed to initialize GPU coordinator:', error);
		});
	}

	return setContext('gpu-coordinator', coordinator);
}

export function getGPUContext(): GPUCoordinator | null {
	const coordinator = getContext<GPUCoordinator>('gpu-coordinator');

	if (!coordinator) {
		console.error(
			'GPU Coordinator context missing. Make sure to call setGPUCoordinator() in a parent component.'
		);
		return null;
	}

	return coordinator;
}
