import { landingTracker } from './path-fold';
import { isNegativeOrNanExpr } from '$lib/gpu/NanShaderLib';
import { UNIFORM_BYTES } from './uniform-sizes';
import { RendererHost } from './RendererHost.svelte';
import type { GPUCoordinator } from '$lib/gpu';
import type { RendererCommit } from './BaseGPURenderer.svelte';
import type { TableColumn } from '$lib/gpu/TableColumns.svelte';
import type { TableMask } from '$lib/gpu/TableMasks.svelte';
import { DEFAULT_STROKE_COLOR } from '$lib/scales/color-utils';
import type { ChartContext, WebGPUCanvasContext } from '$lib/types';
import { activityReads, markActivityWGSL } from './activity-reads';

const dotRendererDefinition = {
	x: { concept: 'position', channels: ['x'] },
	y: { concept: 'position', channels: ['y'] },
	placeholders: { x: '{{X_AXIS_LOGIC}}', y: '{{Y_AXIS_LOGIC}}' }
};

const BINDINGS = {
	X: 0,
	Y: 1,
	RADIUS: 2,
	ALPHA: 3,
	COLOR: 4,
	CONSTANTS: 5,
	MASK: 6
};

// Facet uses vertex buffer slot 1 (not a storage binding)
const FACET_VERTEX_SLOT = 1;

// Uniform struct offsets (matching WGSL MarkConstants layout)
const UNIFORM_OFFSETS = {
	COLOR_MODE: 0,
	COLOR_SCALE_INDEX: 4,
	SIZE_MODE: 8,
	SIZE_SCALE_INDEX: 12,
	CONSTANT_COLOR: 16,
	GROUP_INDEX: 32,
	RADIUS_STRIDE: 36,
	ALPHA_STRIDE: 40,
	COLOR_STRIDE: 44,
	MASK_ON: 48
};

/** What a dots driver draws from: the mark's state, each read through its getter. */
export interface DotsInputs {
	/**
	 * Each channel is a query result's rows (an array, written to this
	 * renderer's own buffer) or a table's resident column (bound where it is,
	 * shared with every mark that draws it: TableColumns).
	 */
	xData: Float32Array | TableColumn | null;
	yData: Float32Array | TableColumn | null;
	colorValueData: Float32Array | TableColumn | null;
	/**
	 * Radius and alpha: a value a row, or ONE element for a constant, which the
	 * shader reads by stride 0. The same one-element array from result to
	 * result is not uploaded again.
	 */
	radiusData: Float32Array | TableColumn | null;
	alphaData: Float32Array | TableColumn | null;
	facetData?: Float32Array | TableColumn | null;
	/**
	 * The selection over the table's rows, a bit a row (TableMasks), for a
	 * mark drawn from resident columns: a row whose bit is clear is not
	 * drawn. null: every row is.
	 */
	mask?: TableMask | null;
	dataVersion?: number;
	/**
	 * The data version whose first write lands without morphing, or 0: a
	 * catch-up result (MarkLifecycleV2.landsFor). Later writes of that version
	 * animate as usual.
	 */
	landsFor?: number;
	zIndex?: number;
	colorMode?: number;
	colorScaleIndex?: number;
	/** The page-wide index of this mark's filter group: which run of a field's activity block it reads. */
	groupIndex?: number;
	constantColor?: [number, number, number, number];
	sizeMode?: number;
	sizeScaleIndex?: number;
	markId?: string;
	/**
	 * The band axis, when this mark's rows are one per category in category
	 * order and may therefore morph. null to morph nothing.
	 *
	 * The OTHER axis's channel morphs. The band's never does: it carries a
	 * category id that the shader resolves through the slot table, and
	 * interpolating an identity produces a fraction that resolves to some
	 * other category. That position already animates, which is exactly what
	 * made the gap visible here — a dot slid to its new rank while its value
	 * landed whole.
	 */
	bandAxis?: 'x' | 'y' | null;
}

/** What a driver is handed in place of a component's context. */
export interface DotsContext {
	chartContext: ChartContext;
	webGPUContext: WebGPUCanvasContext;
	gpuCoordinator: GPUCoordinator;
}

export interface DotsDriver {
	/** Its renderer's failure message, if bringing it up threw. */
	readonly error: string | null;
	/** As the component's destroy: the renderer is retained by mark id, or destroyed. */
	destroy(): void;
}

/**
 * Make a dots driver. Inside an effect (its own effects are that effect's
 * children) and untracked: whether the chart is faceted is compiled into
 * its shader.
 *
 * One commit a data version: the columns, the channel that travels on a
 * band axis, the facet index, the uniform and the count reach the GPU
 * together, in the frame (BaseGPURenderer.commit).
 */
export function dotsDriver(context: DotsContext, inputs: DotsInputs): DotsDriver {
	const { chartContext, webGPUContext, gpuCoordinator } = context;
	// The inputs by the names the props had, each tracking its getter.
	const xData = $derived(inputs.xData);
	const yData = $derived(inputs.yData);
	const colorValueData = $derived(inputs.colorValueData ?? null);
	const radiusData = $derived(inputs.radiusData ?? null);
	const alphaData = $derived(inputs.alphaData ?? null);
	const facetData = $derived(inputs.facetData ?? null);
	const mask = $derived(inputs.mask ?? null);
	const dataVersion = $derived(inputs.dataVersion ?? 0);
	const landsFor = $derived(inputs.landsFor ?? 0);
	const colorMode = $derived(inputs.colorMode ?? 0);
	const colorScaleIndex = $derived(inputs.colorScaleIndex ?? 0);
	const groupIndex = $derived(inputs.groupIndex ?? 0);
	const constantColor = $derived(inputs.constantColor ?? DEFAULT_STROKE_COLOR);
	const sizeMode = $derived(inputs.sizeMode ?? 0);
	const sizeScaleIndex = $derived(inputs.sizeScaleIndex ?? 0);
	const bandAxis = $derived(inputs.bandAxis ?? null);
	// Read once: the renderer is made with them.
	const markId = inputs.markId ?? '';
	const zIndex = inputs.zIndex ?? 0;

	const faceted = !!chartContext.fx;
	const effectiveMarkType = faceted ? 'dots-faceted' : 'dots';
	const host = new RendererHost({
		markType: effectiveMarkType,
		webGPUContext,
		gpuCoordinator,
		chartContext,
		markId,
		zIndex,
		label: 'Dots',
		// Destroyed by this driver's destroy, not with a component.
		detached: true
	});
	const renderer = $derived(host.renderer);
	const initializationError = $derived(host.error);
	let quadGeometryBuffer: GPUBuffer | undefined;

	const quadVertexCount = 6;

	// --- Facet compile-time specialization ---
	// Facet index arrives as a vertex attribute (stepMode: instance), not a storage buffer.
	const FACET_DISCARD_WGSL = `
      // Facet filtering: discard vertices not belonging to this cell
      // A negative or NaN facet (a NULL facet: -1 when padded, NaN when kept) is no cell; u32() would put it in cell 0.
      if ((${isNegativeOrNanExpr('facetIdx')} || u32(facetIdx) != frameUniforms.activeFacetIdx)) {
        var degen: VertexOutput;
        degen.position = vec4<f32>(0.0, 0.0, 0.0, 0.0);
        return degen;
      }`;

	/** The selection activities this shader reads; routing reads the same table. */
	const ACTIVITY_READS = activityReads('dots');

	const dotsShaderCode = `
    // MarkConstants uniform for per-mark configuration
    struct MarkConstants {
      colorMode: u32,           // 0 = constant, 1 = scale
      colorScaleIndex: u32,     // Index into colorConfigs
      sizeMode: u32,            // 0 = raw value, 1 = scale
      sizeScaleIndex: u32,      // Index into sizeConfigs
      constantColor: vec4<f32>, // Used when colorMode = 0
      groupIndex: u32,          // Page-wide filter group index, for activity reads
      // 1: a value a row. 0: one value for every row, at element 0.
      radiusStride: u32,
      alphaStride: u32,
      colorStride: u32,
      // 1: a row is drawn only when its bit in the mask is set.
      maskOn: u32,
      _pad0: u32,
      _pad1: u32,
      _pad2: u32,
    };
    @group(1) @binding(5) var<uniform> markConstants: MarkConstants;

    struct VertexOutput {
      @builtin(position) position: vec4<f32>,
      @location(0) colorValue: f32,   // Raw value for scale lookup
      @location(1) uv: vec2<f32>,
      @location(2) radius: f32,
      @location(3) alpha: f32,
    };

    // Data storage buffers in @group(1)
    @group(1) @binding(0) var<storage, read> xValues: array<f32>;
    @group(1) @binding(1) var<storage, read> yValues: array<f32>;
    @group(1) @binding(2) var<storage, read> radiusValues: array<f32>;
    @group(1) @binding(3) var<storage, read> alphaValues: array<f32>;
    @group(1) @binding(4) var<storage, read> colorValues: array<f32>;
    // The selection over the table's rows, a bit a row; a stand-in when maskOn is 0.
    @group(1) @binding(6) var<storage, read> maskBits: array<u32>;

    @vertex
    fn vertexMain(
      @location(0) quadPosition: vec2<f32>,
      @builtin(instance_index) instanceIdx: u32,
      {{FACET_PARAM}}
    ) -> VertexOutput {
      {{FACET_DISCARD}}
      // A row the selection leaves out is not drawn. By its bit: no float is compared.
      if (markConstants.maskOn != 0u &&
          ((maskBits[instanceIdx >> 5u] >> (instanceIdx & 31u)) & 1u) == 0u) {
        var unselected: VertexOutput;
        unselected.position = vec4<f32>(0.0, 0.0, 0.0, 0.0);
        return unselected;
      }
      let x = xValues[instanceIdx];
      let y = yValues[instanceIdx];
      let rawRadius = radiusValues[instanceIdx * markConstants.radiusStride];
      let alpha = alphaValues[instanceIdx * markConstants.alphaStride];
      let colorValue = colorValues[instanceIdx * markConstants.colorStride];

      // Size scale: when sizeMode == 1, map raw value through sqrt scale
      var radius: f32;
      if (markConstants.sizeMode == 1u) {
        radius = getSizeFromScale(markConstants.sizeScaleIndex, rawRadius);
      } else {
        radius = rawRadius;
      }

      // X axis scaling
      {{X_AXIS_LOGIC}}

      // Y axis scaling
      {{Y_AXIS_LOGIC}}

      let displayRadius = radius * frameUniforms.devicePixelRatio;
      // The quad is the dot and room for its edge's fade, in device pixels:
      // a fixed margin, since the fade is as wide for a small dot as for a
      // large one (a share of the radius left a 1 px dot none). The circle's
      // edge is at the RADIUS, inside the quad, so the fade ends before the
      // quad does on every side.
      // A dot of no radius (a size scale's 0, or a NaN) is no quad at all:
      // with the margin alone it would be a faint speck at its centre.
      let radiusWithPadding = select(
        0.0,
        displayRadius + max(1.5, frameUniforms.devicePixelRatio),
        displayRadius > 0.0
      );
      let worldPos = vec2<f32>(scaledX, scaledY) + quadPosition * radiusWithPadding;
      let normalizedPos = (worldPos / frameUniforms.resolution) * 2.0 - 1.0;

      var output: VertexOutput;
      output.position = vec4<f32>(normalizedPos.x, -normalizedPos.y, 0.0, 1.0);
      output.colorValue = colorValue;
      // From the dot's centre, in device pixels.
      output.uv = quadPosition * radiusWithPadding;
      output.radius = displayRadius;
      output.alpha = alpha * entranceAlpha(0u) * selectionDim(
        ${markActivityWGSL(ACTIVITY_READS, {
					color: 'markConstants.colorMode, markConstants.colorScaleIndex, colorValue',
					x: 'x',
					y: 'y',
					group: 'markConstants.groupIndex'
				})}
      );
      return output;
    }

    @fragment
    fn fragmentMain(input: VertexOutput) -> @location(0) vec4<f32> {
      // Get color based on mode
      var baseColor: vec4<f32>;
      if (markConstants.colorMode == 0u) {
        // Constant color
        baseColor = markConstants.constantColor;
      } else {
        // Scale-based color lookup
        baseColor = getColorFromScale(
          markConstants.colorScaleIndex,
          input.colorValue,
          frameUniforms.nullColor
        );
      }

      // SDF circle with anti-aliasing
      // The edge is at the radius the mark was given, faded over 0.6 CSS
      // pixels either side: the dot antialiases itself, with or without
      // multisampling.
      let sdf = length(input.uv) - input.radius;
      let fade = 0.6 * frameUniforms.devicePixelRatio;
      let alpha = 1.0 - smoothstep(-fade, fade, sdf);
      let finalAlpha = baseColor.a * alpha * input.alpha;

      return vec4<f32>(baseColor.rgb * finalAlpha, finalAlpha);
    }
  `
		.replace('{{FACET_PARAM}}', faceted ? '@location(1) facetIdx: f32,' : '')
		.replace('{{FACET_DISCARD}}', faceted ? FACET_DISCARD_WGSL : '');

	const vertexBufferLayout: GPUVertexBufferLayout[] = [
		{
			arrayStride: 2 * 4,
			attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x2' as GPUVertexFormat }]
		},
		// Facet index: per-instance f32 via vertex attribute (not a storage buffer)
		...(faceted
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
		{ binding: BINDINGS.RADIUS, type: 'read-only-storage', visibility: GPUShaderStage.VERTEX },
		{ binding: BINDINGS.ALPHA, type: 'read-only-storage', visibility: GPUShaderStage.VERTEX },
		{ binding: BINDINGS.COLOR, type: 'read-only-storage', visibility: GPUShaderStage.VERTEX },
		// The seventh storage buffer of this draw's vertex stage, of 8 (with
		// the slot table in group 2). The facet is a vertex attribute.
		{ binding: BINDINGS.MASK, type: 'read-only-storage', visibility: GPUShaderStage.VERTEX },
		{
			binding: BINDINGS.CONSTANTS,
			type: 'uniform',
			visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT
		}
	];

	// --- THE COMMIT ---

	// One effect hands the renderer one data version whole: its columns, the
	// channel that travels, the facet index, its uniform, its count. They reach
	// the GPU together, in the frame. The renderer skips what it already holds
	// (BaseGPURenderer.commit), so this runs again whole when one input changes
	// and uploads only that.
	//
	// On a band axis the OTHER axis's channel travels, as ONE write a data
	// update, so one update starts one transition; the band's ids go with it:
	// they are how a row set that is not the one being animated gets noticed
	// and snapped. Measured on the value axis: a folding snap of that scale
	// holds it on its pixels (MorphedChannels).
	//
	// Radius is deliberately left static. It is a quantity, so it could morph,
	// but whether a dot should resize on the same clock as it travels is a
	// design question rather than a consequence of this one.
	//
	// Whether a write lands: the first of the catch-up's data version
	// (landingTracker). Assumes a catch-up result is ONE morph write.
	const SCALED_Y = [BINDINGS.Y];
	const SCALED_X = [BINDINGS.X];
	const lands = landingTracker();
	/**
	 * Whether a channel can be drawn: an array, or a table's column whose rows
	 * are on the GPU. Reading a column's `version` is what runs the commit
	 * again when they land.
	 */
	const has = <T extends Float32Array | TableColumn>(data: T | null): data is T =>
		!!data && (data instanceof Float32Array || (data.version > 0 && !!data.buffer));
	/** 0 for a constant (one element), 1 for a value a row. */
	const strideOf = (data: Float32Array | TableColumn): number =>
		data instanceof Float32Array && data.length === 1 ? 0 : 1;
	const boundColumns = new Map<number, TableColumn>();
	/** The bindings a table's column is bound to, so one that is an array again is let go. */
	const bound = new Set<number>();
	/**
	 * The facet's column when it is a table's, for the draw: the column, not
	 * its buffer, so one given up since is never set as a vertex buffer.
	 */
	let facetColumn: TableColumn | null = null;
	/** The mask bound, so one that goes is let go of. */
	let boundMask: TableMask | null = null;
	$effect(() => {
		if (!renderer?.resourcesCreated) return;
		// Whole or not made: until the columns this mark uses are all there,
		// what was committed last stays drawn. A colour by value with no colour
		// column yet would draw from a buffer never written. A table's column
		// is there when its rows are on the GPU: reading `version` runs this
		// again when they land.
		if (!has(xData) || !has(yData) || !has(radiusData) || !has(alphaData)) return;
		if (colorMode === 1 && !has(colorValueData)) return;
		if (faceted && !has(facetData)) return;

		const columns: [number, Float32Array][] = [];
		// A table's column is bound where it is, not written: the renderer
		// looks its buffer up when it binds. An array is this renderer's own.
		const column = (binding: number, data: Float32Array | TableColumn) => {
			if (data instanceof Float32Array) {
				if (bound.delete(binding)) renderer.clearExternalBinding(binding);
				columns.push([binding, data]);
			} else if (!bound.has(binding) || boundColumns.get(binding) !== data) {
				bound.add(binding);
				boundColumns.set(binding, data);
				renderer.setExternalBinding(binding, () => data.buffer ?? undefined);
			}
		};
		let morphed: RendererCommit['morphed'] = null;
		// Only a result's rows travel: a table's rows are not on a band axis.
		if (bandAxis && xData instanceof Float32Array && yData instanceof Float32Array) {
			const land = lands(dataVersion, landsFor) ? 'all' : undefined;
			morphed =
				bandAxis === 'x'
					? {
							bandAxis: 'x',
							bandIds: xData,
							channels: [[BINDINGS.Y, yData]],
							land,
							scaled: SCALED_Y
						}
					: {
							bandAxis: 'y',
							bandIds: yData,
							channels: [[BINDINGS.X, xData]],
							land,
							scaled: SCALED_X
						};
			// The band's own channel: a category id, never interpolated.
			if (bandAxis === 'x') column(BINDINGS.X, xData);
			else column(BINDINGS.Y, yData);
		} else {
			column(BINDINGS.X, xData);
			column(BINDINGS.Y, yData);
		}
		column(BINDINGS.RADIUS, radiusData);
		column(BINDINGS.ALPHA, alphaData);
		if (colorValueData) column(BINDINGS.COLOR, colorValueData);
		else if (bound.delete(BINDINGS.COLOR)) renderer.clearExternalBinding(BINDINGS.COLOR);

		const buffer = new ArrayBuffer(UNIFORM_BYTES.dotsMarkConstants);
		const view = new DataView(buffer);
		const LE = true;
		view.setUint32(UNIFORM_OFFSETS.COLOR_MODE, colorMode, LE);
		view.setUint32(UNIFORM_OFFSETS.COLOR_SCALE_INDEX, colorScaleIndex, LE);
		view.setUint32(UNIFORM_OFFSETS.GROUP_INDEX, groupIndex, LE);
		view.setUint32(UNIFORM_OFFSETS.SIZE_MODE, sizeMode, LE);
		view.setUint32(UNIFORM_OFFSETS.SIZE_SCALE_INDEX, sizeScaleIndex, LE);
		view.setFloat32(UNIFORM_OFFSETS.CONSTANT_COLOR + 0, constantColor[0], LE);
		view.setFloat32(UNIFORM_OFFSETS.CONSTANT_COLOR + 4, constantColor[1], LE);
		view.setFloat32(UNIFORM_OFFSETS.CONSTANT_COLOR + 8, constantColor[2], LE);
		view.setFloat32(UNIFORM_OFFSETS.CONSTANT_COLOR + 12, constantColor[3], LE);
		// A one-element array is a constant. (One row of a per-row array reads
		// element 0 either way.) With no colour column the binding is a stand-in
		// shorter than the rows: stride 0 keeps the read, unused, inside it.
		view.setUint32(UNIFORM_OFFSETS.RADIUS_STRIDE, strideOf(radiusData), LE);
		view.setUint32(UNIFORM_OFFSETS.ALPHA_STRIDE, strideOf(alphaData), LE);
		view.setUint32(UNIFORM_OFFSETS.COLOR_STRIDE, colorValueData ? 1 : 0, LE);
		// The mask, once its bits are computed (`ready` is the one thing read
		// reactively: computing it again on a brush frame runs nothing here).
		// Bound where it is, as a column; its bits change under the binding.
		const masked = mask?.ready ? mask : null;
		if (masked !== boundMask) {
			boundMask = masked;
			if (masked) {
				bound.add(BINDINGS.MASK);
				renderer.setExternalBinding(BINDINGS.MASK, () => masked.buffer ?? undefined);
			} else if (bound.delete(BINDINGS.MASK)) {
				renderer.clearExternalBinding(BINDINGS.MASK);
			}
		}
		view.setUint32(UNIFORM_OFFSETS.MASK_ON, masked ? 1 : 0, LE);

		const facetRows = faceted && facetData instanceof Float32Array ? facetData : null;
		facetColumn = faceted && facetData && !facetRows ? (facetData as TableColumn) : null;
		renderer.commit({
			binning: null,
			morphed,
			columns,
			vertex: facetRows ? [[FACET_VERTEX_SLOT, facetRows]] : undefined,
			uniforms: [[BINDINGS.CONSTANTS, new Uint8Array(buffer)]],
			count: xData.length
		});
	});

	// Facet layer registration (reactive — fires when FacetCells resolve)
	$effect(() => {
		if (!renderer?.resourcesCreated || !faceted) return;
		const ids = chartContext.facetChartIds;
		if (!ids?.length) return;
		renderer.registerFacetLayers(ids, drawDots);
	});

	function createQuadGeometry() {
		return new Float32Array([-1, -1, 1, -1, -1, 1, 1, -1, 1, 1, -1, 1]);
	}

	function initializeDotsGeometry() {
		const device = webGPUContext.getDevice();
		const quadVertices = createQuadGeometry();
		quadGeometryBuffer = device.createBuffer({
			size: quadVertices.byteLength,
			usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
			label: 'dots-geometry'
		});
		device.queue.writeBuffer(quadGeometryBuffer, 0, quadVertices);
	}

	function drawDots(passEncoder: GPURenderPassEncoder) {
		if (!quadGeometryBuffer || renderer.instanceCount === 0) return;
		if (bound.size > 0) {
			// A table's column may have been given up or replaced since the bind
			// group was built: nothing is drawn until every one has its buffer,
			// and the group is set again after a rebuild (syncExternal).
			if (!renderer.syncExternal()) return;
			passEncoder.setBindGroup(1, renderer.perDataBindGroup!);
		}
		passEncoder.setVertexBuffer(0, quadGeometryBuffer);
		if (faceted) {
			// The faceted pipeline declares vertex slot 1, so drawing without it is
			// a validation error that invalidates the entire command buffer — every
			// other mark on the canvas disappears too, with an error naming only
			// the pipeline. Skip this mark's draw until the facet data lands. (#193)
			const facetBuffer = facetColumn
				? facetColumn.buffer
				: renderer.getVertexBuffer(FACET_VERTEX_SLOT);
			if (!facetBuffer) return;
			passEncoder.setVertexBuffer(FACET_VERTEX_SLOT, facetBuffer);
		}
		passEncoder.draw(quadVertexCount, renderer.instanceCount);
	}

	void host.mount({
		init: {
			markShaderCode: dotsShaderCode,
			vertexBufferLayout,
			dataBindingConfig,
			rendererDefinition: dotRendererDefinition
		},
		async ready(r) {
			initializeDotsGeometry();
			// Non-faceted: register with the single chart canvas.
			// Faceted: registration handled by the reactive $effect above.
			if (!faceted) r.registerLayer(drawDots);
		}
	});

	// Clean up retained renderer from a previous instance once this renderer has data
	$effect(() => {
		if (renderer?.resourcesCreated && markId) {
			gpuCoordinator?.releaseRetained(markId);
		}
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
		if (qgb) qgb.destroy();
		if (r) r.destroy();
	};

	return {
		get error() {
			return initializationError;
		},
		destroy
	};
}
