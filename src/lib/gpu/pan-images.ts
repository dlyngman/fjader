/**
 * A chart's pan image: one layer drawn into a texture of the plot plus a
 * margin, shown through each frame's scales while the chart pans or zooms
 * (GPUCoordinator's runs composite it). This holds the images' state and
 * their frames: what each frame does with a chart's image (decide), the
 * faces and their slices, the drawing ahead of a pan while the pointer rests,
 * and the composite. The maths is in pan-image.ts. The coordinator owns the
 * device, the charts, the scales and the placement, and lends them through
 * PanImagesHost, made once.
 */
import { CHART_SCALE_IMMEDIATE_SIZE } from './ScaleTemplateSystem';
import type { PlotViewport } from './plot-viewport';
import {
	ATLAS_ENTRIES_BINDING,
	ATLAS_SAMPLER_BINDING,
	ATLAS_TEXTURE_BINDING,
	type AtlasBinding
} from './text/atlas-bindings';
import { FRAME_UNIFORM_BYTES } from './frame-uniform-sync';
import { bindLayerData } from './bind-layer-data';
import type { ChartConfig, LayerConfig, ScaleInstance } from './GPUCoordinator.svelte';
import {
	IMAGE_COMPOSITE_WGSL,
	IMAGE_PANS,
	IMAGE_PARAMS_BYTES,
	imageCovers,
	imageMap,
	imageOnPixels,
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

/** Frames after a zoom in which no pan image is drawn whole (~250 ms at 120 Hz). */
const IMAGE_AFTER_ZOOM_FRAMES = 30;

/** Frames between two whole draws of a chart's image, at least. */
const IMAGE_WHOLE_APART_FRAMES = 30;

/** The most a frame's step of a zoom's end counts toward the input's speed (logs of the span). */
const IMAGE_INPUT_RATE_MOST = 0.08;

export /**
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
export interface ChartImage {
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
 * What the images borrow from the coordinator, made once with it: read and
 * called on the frame's path, so no object or closure is made per call.
 */
export interface PanImagesHost {
	device(): GPUDevice | null;
	format(): GPUTextureFormat | null;
	frameId(): number;
	/** The version of what every layer reads beyond its own (scale resources, slots, frames, columns, masks). */
	shared(): number;
	/** A measurement switch: a chart at rest is shown as its image too (GPUCoordinator.panImageAtRest). */
	atRest(): boolean;
	scaleResourcesBindGroup(): GPUBindGroup | null;
	chart(chartId: string): ChartConfig | undefined;
	scale(scaleId: string): ScaleInstance | undefined;
	wake(): void;
	invalidateChart(chartId: string): void;
	retire(buffer: GPUBuffer): void;
	frameLayout(): GPUBindGroupLayout;
	atlasStandIns(): AtlasBinding;
	atlasSampler(): GPUSampler;
	/** The immediates a layer is drawn with under `given` scales (GPUCoordinator's #immediatesFor). */
	immediatesFor(
		chart: ChartConfig,
		owner: unknown,
		given: Float32Array<ArrayBuffer>,
		exact: boolean
	): Float32Array<ArrayBuffer>;
	/** Run `owner`'s placement on the chart into an image's frame, scales and viewport. */
	placeLayer(
		encoder: GPUCommandEncoder,
		chart: ChartConfig,
		owner: LayerConfig['renderer'],
		frameGroup: GPUBindGroup,
		scales: Float32Array<ArrayBuffer>,
		scalesRows: Uint32Array<ArrayBuffer>,
		viewport: PlotViewport
	): void;
}

export class PanImages {
	readonly #host: PanImagesHost;

	constructor(host: PanImagesHost) {
		this.#host = host;
	}

	/**
	 * What decide() decided, counted by outcome and reason, for a test page
	 * to save and a script to read: `shown` (and `:mixed`, `:stretched`,
	 * `:outrun`), `drawn:<why>`, `live:<why>`, `renew` with `due:<why>`,
	 * `wait:<why>` (a renewal held back), `end:<how far>` (what a zoom has
	 * left), and what could make an image stale: `stale:<what>` (shared state
	 * written), `content:<why>` (the layer's own, from its renderer).
	 * Counting assigns to existing keys after the first time: no allocation a
	 * frame.
	 */
	readonly stats: Record<string, number> = {};
	#seenColumnWrites = 0;
	#seenMaskWrites = 0;
	count(what: string): void {
		this.stats[what] = (this.stats[what] ?? 0) + 1;
	}
	/**
	 * The pointer over a chart moved: how far it can still travel to the
	 * screen's left, right, top and bottom edges, CSS px (ChartCell). The
	 * chart's pan image reaches as far as a drag from here can (pan-image.ts
	 * reachMargins), and is drawn ahead of the pan once the pointer rests
	 * (#startPrep).
	 */
	setPointer(chartId: string, left: number, right: number, up: number, down: number): void {
		const chart = this.#host.chart(chartId);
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
		const chart = this.#host.chart(chartId);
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
		if (chart && this.#host.chart(chart.chartId) === chart) this.#startPrep(chart);
	};

	/**
	 * A pan image drawn ahead of a pan, while the chart is at rest under the
	 * pointer: in frames of its own (encodePrep), with no chart drawn and no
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
		if (chart.faulted || !chart.reachKnown || chart.panning || chart.imageActive || this.#prep)
			return;
		const layer = this.#imageLayer(chart);
		const x = chart.xScaleId ? this.#host.scale(chart.xScaleId) : undefined;
		const y = chart.yScaleId ? this.#host.scale(chart.yScaleId) : undefined;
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
		const shared = this.#host.shared();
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
		this.count('prep');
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
		this.#host.wake();
	}

	/**
	 * A frame of the image drawn ahead of a pan: its cull (the layer's
	 * placement, at the image's frame and scales), then a slice (or the whole),
	 * swapped in as the front when whole. It stops if the chart drew this
	 * frame (its own placement took the cull's list), its scales moved, or its
	 * layer or the shared resources changed: started again when the pointer
	 * next rests.
	 */
	encodePrep(encoder: GPUCommandEncoder): void {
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
			chart._lastRenderFrame === this.#host.frameId() ||
			moved ||
			content !== face.content ||
			this.#host.shared() !== face.shared
		) {
			this.count('prep:stopped');
			this.#prep = null;
			return;
		}
		if (prep.next < 0) {
			// The layer's placement at the image's frame and widened scales, counted
			// from the layer's own origins where it said others than its scales' (a
			// time origin that moved since its rows were read), as the image's draw
			// and its placement while shown are.
			this.#host.placeLayer(
				encoder,
				chart,
				layer.renderer,
				face.frameGroup,
				face.scales,
				face.scalesRows,
				this.viewportOf(face)
			);
			if (prep.slices > 0) {
				prep.next = 0;
				return;
			}
		}
		const whole = prep.slices === 0;
		if (!this.#drawFace(encoder, chart, face, whole, prep.next)) {
			this.count('prep:stopped');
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
		this.count('prep:done');
	}

	/**
	 * A pan gesture on the chart started or ended (ChartCell, from the handlers
	 * that tell ChartHover). While it lasts, and until the chart's scales rest
	 * after it, a layer that allows it is shown as its image.
	 */
	setPanning(chartId: string, active: boolean): void {
		const chart = this.#host.chart(chartId);
		if (chart) chart.panning = active;
	}

	/** Whether the device draws from an indirect record's first instance: pan images in slices. */
	#canSliceDraws = false;
	get canSliceDraws(): boolean {
		return this.#canSliceDraws;
	}
	/** Set once the device is made (GPUCoordinator's init). */
	set canSliceDraws(on: boolean) {
		this.#canSliceDraws = on;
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
	 * - At rest, only one that is the live draw to the pixel (#isLiveDraw) is at
	 *   the view: any other is renewed.
	 * - Given up at rest when no pointer is over the chart.
	 */
	decide(chart: ChartConfig): void {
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
		if (zooming) chart.zoomedFrame = this.#host.frameId();
		const x = chart.xScaleId ? this.#host.scale(chart.xScaleId) : undefined;
		const y = chart.yScaleId ? this.#host.scale(chart.yScaleId) : undefined;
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
			this.#host.atRest();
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
				chart.endMovedFrame = this.#host.frameId();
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
					: chart.morphedFrame === this.#host.frameId()
						? 'live:morph'
						: chart.entranceClock !== null || chart.entranceFadeClock !== null
							? 'live:entrance'
							: !chart.frameUniformData || !chart.viewport.drawable
								? 'live:frame'
								: null;
		if (live !== null || !layer) {
			this.count(live ?? 'live:nolayer');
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
		const shared = this.#host.shared();
		const slices = this.#canSliceDraws ? (layer.imageSlices?.() ?? 0) : 0;
		// Each face that can be shown this frame (whole, of this layout, these
		// kinds of scale and this content): how far it is zoomed from the view.
		const faces = image.faces;
		const z = this.#faceZoom;
		const serial = this.#faceSerial;
		let usable = 0;
		// At the view: its zoom, and once the chart is at rest its pixels too.
		const still = resting && !chart.panning && !this.#host.atRest();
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
				if (Math.abs(z[i]) <= IMAGE_AT_VIEW && (!still || this.#isLiveDraw(f, now))) atView = true;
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
					(!this.#host.atRest() &&
						this.#host.frameId() - chart.zoomedFrame < IMAGE_AFTER_ZOOM_FRAMES))
			) {
				this.count(zooming ? 'live:zoom' : 'live:afterzoom');
				this.#endImage(chart);
				return;
			}
			if (
				!this.#host.atRest() &&
				this.#host.frameId() - chart.wholeFrame < IMAGE_WHOLE_APART_FRAMES
			) {
				this.count('live:again');
				this.#endImage(chart);
				return;
			}
			chart.wholeFrame = this.#host.frameId();
			this.count(why);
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
				this.count('live:zoom');
				this.#endImage(chart);
				return;
			}
			this.count('drawn:cover');
			this.#drawWhole(chart, image, layer, now, clock, content, shared, x.type, y.type);
			return;
		}
		if (slices === 0 && !atView) {
			// Not exact, and no slices to renew it with. In a zoom and just
			// after: drawn live (stretched, its dots would grow without end, and
			// a whole image is stale the next step). Else drawn whole, now.
			if (zooming || this.#host.frameId() - chart.zoomedFrame < IMAGE_AFTER_ZOOM_FRAMES) {
				this.count(zooming ? 'live:zoom' : 'live:afterzoom');
				this.#endImage(chart);
				if (!zooming) this.#host.invalidateChart(chart.chartId);
				return;
			}
			this.count('drawn:stretched');
			this.#drawWhole(chart, image, layer, now, clock, content, shared, x.type, y.type);
			return;
		}
		// A zoom is not a drag: what a drag can reach is from where the zoom leaves the view.
		if (zooming || !chart.imageActive || !chart.pressKnown) this.#setPress(chart, now);
		chart.imageUse = layer;
		chart.imageActive = true;
		chart.imageStretched = !atView;
		const mixed = w[fi] < 0.999;
		this.count(
			!covered ? 'shown:outrun' : mixed ? 'shown:mixed' : atView ? 'shown' : 'shown:stretched'
		);
		// At rest nothing else draws the chart: the frames it needs until exact.
		if (!atView || landing >= 0) this.#host.invalidateChart(chart.chartId);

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
				this.count('renew:stopped');
				image.next = -1;
				image.back = null;
			} else {
				chart.imageSlice = image.next;
				this.#host.invalidateChart(chart.chartId);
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
			this.count(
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
					this.#host.frameId() - chart.endMovedFrame < IMAGE_END_MOVING_FRAMES &&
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
						this.count('wait:ahead');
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
						this.count('wait:end');
						return;
					}
					// Not yet far enough past the image ahead to be another: later.
					if (farFace && !lead.atEnd && lead.lead - far < Math.log(IMAGE_END_NEAR) / 2) {
						this.count('wait:near');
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
			this.count('wait:faces');
			return;
		}
		this.count('renew');
		this.count(reason);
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
		this.#host.invalidateChart(chart.chartId);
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

	/**
	 * Whether the face, shown at `now`, is the live draw to the pixel: a zoom back
	 * to where it was drawn, about another spot, leaves it part of a pixel off.
	 * One drawn for this very view always is: at a depth where an f32 cannot say
	 * the view to the pixel no other would be nearer, and it would be drawn again
	 * for ever.
	 */
	#isLiveDraw(face: ImageFace, now: Float32Array): boolean {
		let same = true;
		for (let i = 0; i < 8 && same; i++) same = Object.is(face.base[i], now[i]);
		return same || imageOnPixels(imageMap(face.scales, now, face.rect), face.rect);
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
		const device = this.#host.device()!;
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
				format: this.#host.format()!,
				usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING
			});
			const view = texture.createView();
			const frameBuffer = device.createBuffer({
				label: `pan-image-frame-${chart.chartId}`,
				size: FRAME_UNIFORM_BYTES,
				usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
			});
			const atlas = this.#host.atlasStandIns();
			const frameGroup = device.createBindGroup({
				label: `pan-image-frame-${chart.chartId}`,
				layout: this.#host.frameLayout(),
				entries: [
					{ binding: 0, resource: { buffer: frameBuffer } },
					{ binding: ATLAS_TEXTURE_BINDING, resource: atlas.view },
					{ binding: ATLAS_SAMPLER_BINDING, resource: this.#host.atlasSampler() },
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
		return this.#host.device()?.limits.maxTextureDimension2D ?? 8192;
	}

	/**
	 * Where the chart's data lies in plot px under `scales` (the x and y
	 * scales' extents, gpuExtentInto), into chart.dataBox; null when a scale
	 * does not say.
	 */
	#dataBoxFor(chart: ChartConfig, scales: Float32Array): DataBox | null {
		const x = chart.xScaleId ? this.#host.scale(chart.xScaleId) : undefined;
		const y = chart.yScaleId ? this.#host.scale(chart.yScaleId) : undefined;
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
	viewportOf(face: ImageFace): PlotViewport {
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
	draw(encoder: GPUCommandEncoder, chart: ChartConfig): void {
		const image = chart.image!;
		if (chart.imageWhole) {
			const front = image.front!;
			front.drawn = this.#drawFace(encoder, chart, front, true, 0);
			// Not drawable now (a buffer given up): the layer is drawn instead.
			if (!front.drawn) chart.imageUse = null;
			return;
		}
		// A renewal's first frame: its cull ran; its slices from the next.
		if (chart.imageCull === image.back) return;
		const slice = chart.imageSlice;
		if (slice < 0) return;
		const back = image.back!;
		if (!this.#drawFace(encoder, chart, back, false, slice)) {
			this.count('renew:stopped');
			image.next = -1;
			image.back = null;
			return;
		}
		this.count('slice');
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
	 * Draw the chart's image layer into `face`: `whole`, or its slice
	 * `slice` (drawn onto what the face holds, the first cleared), under the
	 * face's frame and widened scales. False when it drew nothing: its data
	 * could not be bound, or the slice was not drawn. The face's content is
	 * taken as drawn after its first draw (#contentAsDrawn). Every drawing of a
	 * face goes through here: whole at once, a renewal's slices in a pan, the
	 * drawing ahead while the pointer rests.
	 */
	#drawFace(
		encoder: GPUCommandEncoder,
		chart: ChartConfig,
		face: ImageFace,
		whole: boolean,
		slice: number
	): boolean {
		const layer = chart.image!.layer;
		const first = whole || slice === 0;
		const pass = this.#beginImagePass(encoder, chart, face, first);
		let drew: boolean;
		try {
			this.#setUpImagePass(pass, chart, face);
			drew =
				bindLayerData(pass, layer.renderer, null) !== null &&
				(whole ? (layer.draw(pass), true) : (layer.drawImageSlice?.(pass, slice) ?? false));
		} finally {
			// Left open by a throw, it would fail every chart's frame.
			pass.end();
		}
		if (drew && first) face.content = this.#contentAsDrawn(layer);
		return drew;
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

	/** A pass drawing into a face; cleared, or onto what it holds. */
	#beginImagePass(
		encoder: GPUCommandEncoder,
		chart: ChartConfig,
		face: ImageFace,
		clear: boolean
	): GPURenderPassEncoder {
		return encoder.beginRenderPass({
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
	}

	/** The face's frame and widened scales, and its layer's pipeline. */
	#setUpImagePass(pass: GPURenderPassEncoder, chart: ChartConfig, face: ImageFace): void {
		pass.setViewport(0, 0, face.rect.texW, face.rect.texH, 0, 1);
		pass.setScissorRect(0, 0, face.rect.texW, face.rect.texH);
		pass.setImmediates(
			0,
			this.#host.immediatesFor(chart, chart.image!.layer.renderer, face.scales, false)
		);
		pass.setBindGroup(0, face.frameGroup);
		pass.setBindGroup(2, this.#host.scaleResourcesBindGroup()!);
		pass.setPipeline(chart.image!.layer.cachedPipeline!);
	}

	/** Give up the chart's image: both faces, after the frame under way. */
	#dropImage(chart: ChartConfig): void {
		const image = chart.image;
		if (!image) return;
		chart.image = null;
		chart.imageUse = null;
		chart.imageCull = null;
		for (const face of image.faces) this.#dropFace(face);
		if (image.fade) this.#host.retire(image.fade);
	}

	#dropFace(face: ImageFace): void {
		this.#host.retire(face.frameBuffer);
		this.#host.retire(face.params);
		const texture = face.texture;
		this.#host
			.device()
			?.queue.onSubmittedWorkDone()
			.then(() => texture.destroy());
	}

	/**
	 * The composite's group for the image's faces (a face missing stands as
	 * the first, at no weight), and this frame's weights written: only when
	 * they moved. The group is made again when a face is (a texture grown).
	 */
	#compositeGroup(image: ChartImage): GPUBindGroup {
		const device = this.#host.device()!;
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
		const device = this.#host.device()!;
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
						format: this.#host.format()!,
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

	// ----- What the coordinator asks of the images -----

	/** An image is being drawn ahead of a pan: the loop keeps running for it. */
	get prepping(): boolean {
		return this.#prep !== null;
	}

	/** The chart whose image is being drawn ahead, or null. */
	get preppingChart(): ChartConfig | null {
		return this.#prep?.chart ?? null;
	}

	/**
	 * What made every pan image stale since the last frame, for a saved log:
	 * the column and mask stores' write counts, as they stand this frame.
	 */
	noteStoreWrites(columns: number, masks: number): void {
		if (columns !== this.#seenColumnWrites) {
			this.#seenColumnWrites = columns;
			this.count('stale:columns');
		}
		if (masks !== this.#seenMaskWrites) {
			this.#seenMaskWrites = masks;
			this.count('stale:masks');
		}
	}

	/**
	 * After the frame's draws: the chart under the pointer drew (a zoom
	 * settling, new data), so its image is drawn ahead once it rests again.
	 */
	afterFrame(frameId: number): void {
		const hovered = this.#prepChart;
		if (hovered && !hovered.panning && hovered._lastRenderFrame === frameId) this.#armPrep();
	}

	/** A layer added, gone or recompiled on the chart: its image is drawn again. */
	invalidate(chart: ChartConfig): void {
		const image = chart.image;
		if (!image) return;
		for (const face of image.faces) face.drawn = false;
		image.next = -1;
	}

	/** Give up the chart's image (both faces, after the frame under way). */
	drop(chart: ChartConfig): void {
		this.#dropImage(chart);
	}

	/** The chart is unregistered: its image goes, and any drawing of it ahead. */
	forget(chart: ChartConfig): void {
		this.#dropImage(chart);
		if (this.#prep?.chart === chart) this.#prep = null;
		if (this.#prepChart === chart) this.#prepChart = null;
	}

	/** The chart's image composited in its run: one triangle over the plot, through this frame's scales. */
	drawComposite(pass: GPURenderPassEncoder, chart: ChartConfig): void {
		pass.setPipeline(this.#ensureImagePipeline());
		pass.setBindGroup(0, this.#compositeGroup(chart.image!));
		pass.setImmediates(0, chart.immediates);
		pass.draw(3);
	}

	/** The coordinator is destroyed: no timer left, and pipelines made again on a new device. */
	destroy(): void {
		if (this.#prepTimer !== null) clearTimeout(this.#prepTimer);
		this.#prepTimer = null;
		this.#prep = null;
		this.#prepChart = null;
		this.#imagePipeline = null;
		this.#imageLayout = null;
		this.#imageSampler = null;
	}
}
