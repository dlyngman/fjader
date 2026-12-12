import { landingTracker } from './path-fold';
import { isNegativeOrNanExpr } from '$lib/gpu/NanShaderLib';
import { UNIFORM_BYTES } from './uniform-sizes';
import { RendererHost } from './RendererHost.svelte';
import type { GPUCoordinator } from '$lib/gpu';
import type { RendererCommit } from './BaseGPURenderer.svelte';
import type { DerivedTimeColumn } from '$lib/gpu/TimeColumns.svelte';
import { ATLAS_WGSL } from '$lib/gpu/text/atlas-bindings';
import { DEFAULT_STROKE_COLOR } from '$lib/scales/color-utils';
import type { ChartContext, WebGPUCanvasContext } from '$lib/types';
import { activityReads, markActivityWGSL } from './activity-reads';

/** What a texts driver draws from: the mark's state, each read through its getter. */
export interface TextsInputs {
	/**
	 * Each row's position: an array, or on a time axis gone deep a column
	 * derived on the GPU (TimeColumns), bound where it is.
	 */
	xData: Float32Array | DerivedTimeColumn;
	yData: Float32Array | DerivedTimeColumn;
	/** Each row's atlas slot; negative draws nothing (no text, no position, atlas full). */
	slotData: Float32Array;
	colorValueData: Float32Array | null;
	dataVersion: number;
	/** The data version whose first write lands without morphing, or 0 (see Dots). */
	landsFor?: number;
	zIndex?: number;
	colorMode?: number;
	colorScaleIndex?: number;
	groupIndex?: number;
	constantColor?: [number, number, number, number];
	opacity?: number;
	textAnchor?: 'start' | 'middle' | 'end';
	lineAnchor?: 'top' | 'middle' | 'bottom';
	/** Offsets in CSS pixels. */
	dx?: number;
	dy?: number;
	/** Degrees, clockwise, about the anchor. */
	rotate?: number;
	markId?: string;
	/** The band axis when rows are one per category, so the other axis morphs (see Dots). */
	bandAxis?: 'x' | 'y' | null;
	/**
	 * The band's rows by identity, where that is not their position as
	 * uploaded: a time bin's exact edges (MarkLifecycleV2.bandIds). Absent or
	 * null: the band channel's own array.
	 */
	bandIds?: ArrayLike<number> | null;
	/**
	 * What the GPU counts the positions on each axis from, where they were
	 * made less it (MarkLifecycleV2.gpuOrigins): put in the commit as it is
	 * (RendererCommit.originX, originY). Absent: 0 on both.
	 */
	origins?: { readonly x: number; readonly y: number };

	/** In a facet grid, each row's facet index: a cell draws its own rows (see Dots). */
	facetData?: Float32Array | null;
	/**
	 * In a facet grid, whether the rows carry a facet (a mark with a table).
	 * False for a fixed annotation, which every cell draws whole. Read once.
	 */
	rowsHaveFacets?: boolean;
}

/** What a driver is handed in place of a component's context. */
export interface TextsContext {
	chartContext: ChartContext;
	webGPUContext: WebGPUCanvasContext;
	gpuCoordinator: GPUCoordinator;
}

export interface TextsDriver {
	/** Its renderer's failure message, if bringing it up threw. */
	readonly error: string | null;
	/** As the component's destroy: the renderer is retained by mark id, or destroyed. */
	destroy(): void;
}

/**
 * Text on the GPU: one quad per row, over its string's rectangle in the
 * chart's text atlas (gpu/text/TextAtlas.svelte.ts).
 *
 * A row carries its position (x, y, through the chart's scales, exactly as
 * a dot's), its atlas slot and its colour value. Its size comes from the
 * atlas entry, in device pixels, so anchoring happens here in the vertex
 * stage, every frame, from wherever the scales put the row. That is what
 * lets a label travel with its bar through a morph or a reorder: it reads
 * the same resolved values the bar does.
 *
 * Unrotated quads snap to device pixels, so the atlas's whole-texel
 * rectangles map one texel to one pixel and the text stays as the browser
 * rasterized it.
 *
 * Make it inside an effect (its own effects are that effect's children) and
 * untracked: whether the rows carry a facet is compiled into its shader. One
 * commit a data version: the positions, the channel that travels on a band
 * axis, the slots, the colours, the facet index, the constants and the
 * count reach the GPU together, in the frame (BaseGPURenderer.commit).
 */
export function textsDriver(context: TextsContext, inputs: TextsInputs): TextsDriver {
	const { chartContext, webGPUContext, gpuCoordinator } = context;
	const textRendererDefinition = {
		x: { concept: 'position', channels: ['x'] },
		y: { concept: 'position', channels: ['y'] },
		placeholders: { x: '{{X_AXIS_LOGIC}}', y: '{{Y_AXIS_LOGIC}}' }
	};

	const BINDINGS = {
		X: 0,
		Y: 1,
		SLOT: 2,
		COLOR: 3,
		CONSTANTS: 4
	};

	const UNIFORM_OFFSETS = {
		COLOR_MODE: 0,
		COLOR_SCALE_INDEX: 4,
		GROUP_INDEX: 8,
		TEXT_ANCHOR: 12,
		CONSTANT_COLOR: 16,
		DX: 32,
		DY: 36,
		LINE_ANCHOR: 40,
		ROTATION: 44,
		OPACITY: 48,
		LAYER_ALPHA: 52
	};

	const TEXT_ANCHOR = { start: 0, middle: 1, end: 2 } as const;
	const LINE_ANCHOR = { top: 0, middle: 1, bottom: 2 } as const;

	// The inputs by the names the props had, each tracking its getter.
	const xData = $derived(inputs.xData);
	const yData = $derived(inputs.yData);
	const slotData = $derived(inputs.slotData);
	const colorValueData = $derived(inputs.colorValueData ?? null);
	const dataVersion = $derived(inputs.dataVersion);
	const landsFor = $derived(inputs.landsFor ?? 0);
	const colorMode = $derived(inputs.colorMode ?? 0);
	const colorScaleIndex = $derived(inputs.colorScaleIndex ?? 0);
	const groupIndex = $derived(inputs.groupIndex ?? 0);
	const constantColor = $derived(inputs.constantColor ?? DEFAULT_STROKE_COLOR);
	const opacity = $derived(inputs.opacity ?? 1);
	const textAnchor = $derived(inputs.textAnchor ?? 'middle');
	const lineAnchor = $derived(inputs.lineAnchor ?? 'middle');
	const dx = $derived(inputs.dx ?? 0);
	const dy = $derived(inputs.dy ?? 0);
	const rotate = $derived(inputs.rotate ?? 0);
	const bandAxis = $derived(inputs.bandAxis ?? null);
	const bandIds = $derived(inputs.bandIds ?? null);
	const originX = $derived(inputs.origins?.x ?? 0);
	const originY = $derived(inputs.origins?.y ?? 0);
	const facetData = $derived(inputs.facetData ?? null);
	// Read once: the renderer and its pipeline are made with them.
	const markId = inputs.markId ?? '';
	const zIndex = inputs.zIndex ?? 0;
	const rowsHaveFacets = inputs.rowsHaveFacets ?? true;

	// In a facet grid each cell draws this layer (perCell). Rows that carry a
	// facet are filtered to their own cell (filtered): the facet index arrives
	// in vertex slot 1, a per-instance attribute (not a storage buffer), as Dots
	// and Rects take it. A fixed annotation has none, and every cell draws it
	// whole. Read once, as the facet is.
	const perCell = !!chartContext.fx;
	const filtered = perCell && rowsHaveFacets;
	const FACET_VERTEX_SLOT = 1;

	const host = new RendererHost({
		markType: filtered ? 'texts-faceted' : 'texts',
		webGPUContext,
		gpuCoordinator,
		chartContext,
		markId,
		zIndex,
		label: 'Texts',
		layerAlpha: { binding: BINDINGS.CONSTANTS, offset: UNIFORM_OFFSETS.LAYER_ALPHA },
		// Destroyed by this driver's destroy, not with a component.
		detached: true
	});
	const renderer = $derived(host.renderer);
	const initializationError = $derived(host.error);
	let quadGeometryBuffer: GPUBuffer;

	const ACTIVITY_READS = activityReads('text');

	const textsShaderCode = `
    ${ATLAS_WGSL}

    struct MarkConstants {
      colorMode: u32,           // 0 = constant, 1 = scale
      colorScaleIndex: u32,
      groupIndex: u32,          // Page-wide filter group index, for activity reads
      textAnchor: u32,          // 0 start, 1 middle, 2 end
      constantColor: vec4<f32>,
      dx: f32,                  // CSS pixels
      dy: f32,
      lineAnchor: u32,          // 0 top, 1 middle, 2 bottom
      rotation: f32,            // radians, clockwise
      opacity: f32,             // Authored opacity; distinct from animated layerAlpha
      layerAlpha: f32,          // Animated presence/handoff alpha (BaseGPURenderer.fadeLayerTo)
      _pad1: u32,
      _pad2: u32,
    };
    @group(1) @binding(4) var<uniform> markConstants: MarkConstants;

    struct VertexOutput {
      @builtin(position) position: vec4<f32>,
      @location(0) uv: vec2<f32>,
      @location(1) colorValue: f32,
      @location(2) alpha: f32,
    };

    @group(1) @binding(0) var<storage, read> xValues: array<f32>;
    @group(1) @binding(1) var<storage, read> yValues: array<f32>;
    @group(1) @binding(2) var<storage, read> slotValues: array<f32>;
    @group(1) @binding(3) var<storage, read> colorValues: array<f32>;

    fn nothing() -> VertexOutput {
      var out: VertexOutput;
      out.position = vec4<f32>(0.0, 0.0, 0.0, 0.0);
      return out;
    }

    @vertex
    fn vertexMain(
      @location(0) corner: vec2<f32>,
      ${filtered ? '@location(1) facetIdx: f32,' : ''}
      @builtin(instance_index) instanceIdx: u32,
    ) -> VertexOutput {
      ${
				filtered
					? `// A cell draws its own rows. A negative or NaN facet (a NULL facet) is no cell; u32() would put it in cell 0.
      if (${isNegativeOrNanExpr('facetIdx')} || u32(facetIdx) != frameUniforms.activeFacetIdx) { return nothing(); }`
					: ''
			}
      let slot = slotValues[instanceIdx];
      if (slot < 0.0) { return nothing(); }
      let rect = textAtlasEntries.rects[u32(slot)];
      // Not rasterized yet (the atlas paints a frame after a string arrives).
      if (rect.z <= 0.0 || rect.w <= 0.0) { return nothing(); }

      let x = xValues[instanceIdx];
      let y = yValues[instanceIdx];
      let colorValue = colorValues[instanceIdx];

      {{X_AXIS_LOGIC}}
      {{Y_AXIS_LOGIC}}

      let dpr = frameUniforms.devicePixelRatio;
      let size = rect.zw;
      let anchorShift = vec2<f32>(
        -0.5 * f32(markConstants.textAnchor) * size.x,
        -0.5 * f32(markConstants.lineAnchor) * size.y
      );
      let at = vec2<f32>(scaledX, scaledY) + vec2<f32>(markConstants.dx, markConstants.dy) * dpr;

      var pos: vec2<f32>;
      if (markConstants.rotation == 0.0) {
        // Whole device pixels: one atlas texel per pixel.
        pos = round(at + anchorShift) + corner * size;
      } else {
        let local = anchorShift + corner * size;
        let c = cos(markConstants.rotation);
        let s = sin(markConstants.rotation);
        pos = at + vec2<f32>(local.x * c - local.y * s, local.x * s + local.y * c);
      }

      let atlasSize = vec2<f32>(textureDimensions(textAtlas));
      var out: VertexOutput;
      out.position = pixelsToClip(pos);
      out.uv = (rect.xy + corner * size) / atlasSize;
      out.colorValue = colorValue;
      out.alpha = markConstants.opacity * markConstants.layerAlpha * entranceAlpha(0u) * selectionDim(
        ${markActivityWGSL(ACTIVITY_READS, {
					color: 'markConstants.colorMode, markConstants.colorScaleIndex, colorValue',
					x: 'x',
					y: 'y',
					group: 'markConstants.groupIndex'
				})}
      );
      return out;
    }

    @fragment
    fn fragmentMain(input: VertexOutput) -> @location(0) vec4<f32> {
      // Coverage: strings rasterize white, so alpha alone carries the glyphs.
      let coverage = textureSample(textAtlas, textAtlasSampler, input.uv).a;
      var color: vec4<f32>;
      if (markConstants.colorMode == 0u) {
        color = markConstants.constantColor;
      } else {
        color = getColorFromScale(markConstants.colorScaleIndex, input.colorValue, frameUniforms.nullColor, frameUniforms.otherColor);
      }
      let a = color.a * coverage * input.alpha;
      return vec4<f32>(color.rgb * a, a);
    }
  `;

	const vertexBufferLayout: GPUVertexBufferLayout[] = [
		{
			arrayStride: 2 * 4,
			attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x2' as GPUVertexFormat }]
		},
		...(filtered
			? [
					{
						arrayStride: 4,
						stepMode: 'instance' as GPUVertexStepMode,
						attributes: [{ shaderLocation: 1, offset: 0, format: 'float32' as GPUVertexFormat }]
					}
				]
			: [])
	];

	const dataBindingConfig = [
		{ binding: BINDINGS.X, type: 'read-only-storage', visibility: GPUShaderStage.VERTEX },
		{ binding: BINDINGS.Y, type: 'read-only-storage', visibility: GPUShaderStage.VERTEX },
		{ binding: BINDINGS.SLOT, type: 'read-only-storage', visibility: GPUShaderStage.VERTEX },
		{ binding: BINDINGS.COLOR, type: 'read-only-storage', visibility: GPUShaderStage.VERTEX },
		{
			binding: BINDINGS.CONSTANTS,
			type: 'uniform',
			visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT
		}
	];

	// --- THE COMMIT --- (as Dots: see its comments on landing and morphing)

	// One effect hands the renderer one data version whole. On a band axis the
	// other axis's channel travels, as ONE write a data update; the band's own
	// channel is a category id, never interpolated. The renderer skips what it
	// already holds (BaseGPURenderer.commit), so this runs again whole when one
	// input changes and uploads only that.
	const lands = landingTracker();
	const SCALED_Y = [BINDINGS.Y];
	const SCALED_X = [BINDINGS.X];
	$effect(() => {
		if (!renderer?.resourcesCreated || !xData || !yData || !slotData) return;
		// Whole or not made: a colour by value whose column has not arrived would
		// draw from a buffer never written.
		if (colorMode === 1 && !colorValueData) return;

		const columns: RendererCommit['columns'][number][] = [];
		let morphed: RendererCommit['morphed'] = null;
		// Only a result's arrays travel: a derived column is never on a band.
		if (bandAxis && xData instanceof Float32Array && yData instanceof Float32Array) {
			const land = lands(dataVersion, landsFor) ? 'all' : undefined;
			morphed =
				bandAxis === 'x'
					? {
							bandAxis: 'x',
							bandIds: bandIds ?? xData,
							channels: [[BINDINGS.Y, yData]],
							land,
							scaled: SCALED_Y
						}
					: {
							bandAxis: 'y',
							bandIds: bandIds ?? yData,
							channels: [[BINDINGS.X, xData]],
							land,
							scaled: SCALED_X
						};
			columns.push(bandAxis === 'x' ? [BINDINGS.X, xData] : [BINDINGS.Y, yData]);
		} else {
			columns.push([BINDINGS.X, xData], [BINDINGS.Y, yData]);
		}
		columns.push([BINDINGS.SLOT, slotData]);
		if (colorValueData) columns.push([BINDINGS.COLOR, colorValueData]);

		const buffer = new ArrayBuffer(UNIFORM_BYTES.textsMarkConstants);
		const view = new DataView(buffer);
		const LE = true;
		view.setUint32(UNIFORM_OFFSETS.COLOR_MODE, colorMode, LE);
		view.setUint32(UNIFORM_OFFSETS.COLOR_SCALE_INDEX, colorScaleIndex, LE);
		view.setUint32(UNIFORM_OFFSETS.GROUP_INDEX, groupIndex, LE);
		view.setUint32(UNIFORM_OFFSETS.TEXT_ANCHOR, TEXT_ANCHOR[textAnchor], LE);
		view.setFloat32(UNIFORM_OFFSETS.CONSTANT_COLOR + 0, constantColor[0], LE);
		view.setFloat32(UNIFORM_OFFSETS.CONSTANT_COLOR + 4, constantColor[1], LE);
		view.setFloat32(UNIFORM_OFFSETS.CONSTANT_COLOR + 8, constantColor[2], LE);
		view.setFloat32(UNIFORM_OFFSETS.CONSTANT_COLOR + 12, constantColor[3], LE);
		view.setFloat32(UNIFORM_OFFSETS.DX, dx, LE);
		view.setFloat32(UNIFORM_OFFSETS.DY, dy, LE);
		view.setUint32(UNIFORM_OFFSETS.LINE_ANCHOR, LINE_ANCHOR[lineAnchor], LE);
		view.setFloat32(UNIFORM_OFFSETS.ROTATION, (rotate * Math.PI) / 180, LE);
		view.setFloat32(UNIFORM_OFFSETS.OPACITY, opacity, LE);
		view.setFloat32(UNIFORM_OFFSETS.LAYER_ALPHA, 1, LE);

		renderer.commit({
			binning: null,
			morphed,
			columns,
			// What each axis's positions were made less (MarkLifecycleV2.gpuOrigins).
			originX,
			originY,
			vertex: filtered && facetData ? [[FACET_VERTEX_SLOT, facetData]] : undefined,
			uniforms: [[BINDINGS.CONSTANTS, new Uint8Array(buffer)]],
			// A row a slot: a result with no rows still draws one (TextSlots keeps one).
			count: slotData.length
		});
	});
	// A facet grid's cells, as they resolve: one layer per cell.
	$effect(() => {
		if (!renderer?.resourcesCreated || !perCell) return;
		const ids = chartContext.facetChartIds;
		if (!ids?.length) return;
		renderer.registerFacetLayers(ids, drawTexts);
	});

	// A quad's corners in [0, 1]², two triangles.
	const corners = new Float32Array([0, 0, 1, 0, 0, 1, 1, 0, 1, 1, 0, 1]);

	function drawTexts(passEncoder: GPURenderPassEncoder) {
		if (!quadGeometryBuffer || renderer.instanceCount === 0) return;
		passEncoder.setVertexBuffer(0, quadGeometryBuffer);
		if (filtered) {
			// The faceted pipeline declares vertex slot 1: drawing without it is a
			// validation error that loses every mark in the submit (#193). Skip
			// until the facet data lands.
			// Nor while it holds fewer rows than are drawn: a result with no rows
			// still draws one instance (TextSlots keeps a slot).
			const facetBuffer = renderer.getVertexBuffer(FACET_VERTEX_SLOT);
			if (!facetBuffer || facetBuffer.size < renderer.instanceCount * 4) return;
			passEncoder.setVertexBuffer(FACET_VERTEX_SLOT, facetBuffer);
		}
		passEncoder.draw(6, renderer.instanceCount);
	}

	void host.mount({
		init: {
			markShaderCode: textsShaderCode,
			vertexBufferLayout,
			dataBindingConfig,
			rendererDefinition: textRendererDefinition
		},
		async ready(r) {
			const device = webGPUContext.getDevice()!;
			quadGeometryBuffer = device.createBuffer({
				size: corners.byteLength,
				usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
				label: 'texts-geometry'
			});
			device.queue.writeBuffer(quadGeometryBuffer, 0, corners);
			// Faceted: each cell's layer, registered as the cells resolve (above).
			if (!perCell) r.registerLayer(drawTexts);
		}
	});

	$effect(() => {
		if (renderer?.resourcesCreated && markId) gpuCoordinator?.releaseRetained(markId);
	});

	const destroy = () => {
		// From the host, not through this function's deriveds: it runs as the
		// effect that made the driver is torn down, after them.
		const r = host.renderer;
		const qgb = quadGeometryBuffer;
		host.destroy();
		const retained =
			r &&
			markId &&
			gpuCoordinator?.retainRenderer(markId, {
				destroy() {
					qgb?.destroy();
					r.destroy();
				}
			});
		if (retained) return;
		qgb?.destroy();
		r?.destroy();
	};

	return {
		get error() {
			return initializationError;
		},
		destroy
	};
}
