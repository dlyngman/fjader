import { isNegativeOrNanExpr } from '$lib/gpu/NanShaderLib';
import { UNIFORM_BYTES } from './uniform-sizes';
import { RendererHost } from './RendererHost.svelte';
import type { GPUCoordinator } from '$lib/gpu';
import type { RendererCommit } from './BaseGPURenderer.svelte';
import type { DerivedTimeColumn } from '$lib/gpu/TimeColumns.svelte';
import { DEFAULT_FILL_COLOR } from '$lib/scales/color-utils';
import type { ChartContext, WebGPUCanvasContext } from '$lib/types';
import { activityReads, markActivityWGSL } from './activity-reads';

/**
 * Rules: a line a row across the plot, at a position on one axis (`axis`),
 * spanning the other axis's whole range or a row's extent on it. A rule on
 * x is vertical, a rule on y horizontal: one driver, the two axes swapped.
 */

/** Named bindings: stable indices whether or not the rule has an extent. */
const BINDINGS = {
	/** The position on the rule's own axis: x for a vertical rule. */
	POSITION: 0,
	/** The extent on the other axis, its two ends (y0, y1 for a vertical rule). */
	EXTENT0: 1,
	EXTENT1: 2,
	COLOR: 3,
	ALPHA: 4,
	CONSTANTS: 6
};

// Facet uses vertex buffer slot 1 (not a storage binding)
const FACET_VERTEX_SLOT = 1;

// Uniform struct offsets (matching WGSL MarkConstants layout)
const UNIFORM_OFFSETS = {
	COLOR_MODE: 0,
	COLOR_SCALE_INDEX: 4,
	STROKE_WIDTH: 8,
	GROUP_INDEX: 12,
	CONSTANT_COLOR: 16,
	LAYER_ALPHA: 32
};

/** The rules' per-mark constants, as the shader reads them. 48 bytes. */
const MARK_CONSTANTS_WGSL = `
    struct MarkConstants {
      colorMode: u32,
      colorScaleIndex: u32,
      strokeWidth: f32,
      groupIndex: u32,
      constantColor: vec4<f32>,
      layerAlpha: f32,
      _pad2: f32,
      _pad3: f32,
      _pad4: f32,
    };`;

/** What a rules driver draws from: the mark's state, each read through its getter. */
export interface RulesInputs {
	/**
	 * Each row's position on the rule's axis: an array, or on a time axis gone
	 * deep a column derived on the GPU (TimeColumns), bound where it is.
	 */
	position: Float32Array | DerivedTimeColumn;
	/**
	 * Whether the rules have an extent on the other axis. Read once, when the
	 * driver is made: it picks the pipeline. Absent: whether `extent0` is
	 * there then (a derived extent may still be on its way: say it).
	 */
	hasExtent?: boolean;
	/** Each row's extent on the other axis, both ends; null to span the plot. */
	extent0?: Float32Array | DerivedTimeColumn | null;
	extent1?: Float32Array | DerivedTimeColumn | null;
	colorValueData: Float32Array | null;
	alphaData: Float32Array | null;
	facetData?: Float32Array | null;
	zIndex?: number;
	colorMode?: number;
	colorScaleIndex?: number;
	/** The page-wide index of this mark's filter group: which run of a field's activity block it reads. */
	groupIndex?: number;
	constantColor?: [number, number, number, number];
	strokeWidth?: number;
	markId?: string;
	/**
	 * What the GPU counts the positions on each axis from, where they were
	 * made less it (MarkLifecycleV2.gpuOrigins): put in the commit as it is
	 * (RendererCommit.originX, originY). Absent: 0 on both.
	 */
	origins?: { readonly x: number; readonly y: number };
}

/** What a driver is handed in place of a component's context. */
export interface RulesContext {
	chartContext: ChartContext;
	webGPUContext: WebGPUCanvasContext;
	gpuCoordinator: GPUCoordinator;
}

export interface RulesDriver {
	/** Its renderer's failure message, if bringing it up threw. */
	readonly error: string | null;
	/** As the component's destroy: the renderer is retained by mark id, or destroyed. */
	destroy(): void;
}

/**
 * Make a rules driver for rules on `axis` (vertical on x, horizontal on y).
 * Inside an effect (its own effects are that effect's children) and
 * untracked: whether the chart is faceted and whether the rules have an
 * extent are compiled into its shader.
 *
 * One commit a data version: the position, the extent, the colour and
 * opacity, the facet index, the constants and the count reach the GPU
 * together, in the frame (BaseGPURenderer.commit).
 */
export function rulesDriver(
	context: RulesContext,
	inputs: RulesInputs,
	axis: 'x' | 'y'
): RulesDriver {
	const { chartContext, webGPUContext, gpuCoordinator } = context;
	// The inputs by the names the props had, each tracking its getter.
	const position = $derived(inputs.position);
	const extent0 = $derived(inputs.extent0 ?? null);
	const extent1 = $derived(inputs.extent1 ?? null);
	const originX = $derived(inputs.origins?.x ?? 0);
	const originY = $derived(inputs.origins?.y ?? 0);
	const colorValueData = $derived(inputs.colorValueData ?? null);
	const alphaData = $derived(inputs.alphaData ?? null);
	const facetData = $derived(inputs.facetData ?? null);
	const colorMode = $derived(inputs.colorMode ?? 0);
	const colorScaleIndex = $derived(inputs.colorScaleIndex ?? 0);
	const groupIndex = $derived(inputs.groupIndex ?? 0);
	const constantColor = $derived(inputs.constantColor ?? DEFAULT_FILL_COLOR);
	const strokeWidth = $derived(inputs.strokeWidth ?? 1);
	// Read once: the renderer and its pipeline are made with them.
	const markId = inputs.markId ?? '';
	const zIndex = inputs.zIndex ?? 0;
	const hasExtent = inputs.hasExtent ?? !!inputs.extent0;

	const faceted = !!chartContext.fx;
	// The rule's own axis (P) and the other (Q): x and y for a vertical rule.
	const P = axis;
	const Q = axis === 'x' ? 'y' : 'x';
	const PU = P.toUpperCase();
	const QU = Q.toUpperCase();
	const effectiveMarkType = `rule${PU}${hasExtent ? '-extent' : ''}${faceted ? '-faceted' : ''}`;

	// --- Renderer definition (compile-time) ---
	const positionDef = { concept: 'position', channels: [P] };
	const extentDef = { concept: 'extent', channels: [`${Q}0`, `${Q}1`] };
	const rendererDefinition = hasExtent
		? {
				x: P === 'x' ? positionDef : extentDef,
				y: P === 'y' ? positionDef : extentDef,
				placeholders: { x: '{{X_AXIS_LOGIC}}', y: '{{Y_AXIS_LOGIC}}' }
			}
		: {
				x: P === 'x' ? positionDef : null,
				y: P === 'y' ? positionDef : null,
				placeholders: { [P]: `{{${PU}_AXIS_LOGIC}}` }
			};

	// --- Facet compile-time specialization ---
	const FACET_DISCARD_WGSL = `
      // Facet filtering: discard vertices not belonging to this cell
      // A negative or NaN facet (a NULL facet: -1 when padded, NaN when kept) is no cell; u32() would put it in cell 0.
      if ((${isNegativeOrNanExpr('facetIdx')} || u32(facetIdx) != frameUniforms.activeFacetIdx)) {
        var degen: VertexOutput;
        degen.position = vec4<f32>(0.0, 0.0, 0.0, 0.0);
        return degen;
      }`;

	const host = new RendererHost({
		markType: effectiveMarkType,
		webGPUContext,
		gpuCoordinator,
		chartContext,
		markId,
		zIndex,
		label: `Rule${PU} mark`,
		layerAlpha: { binding: BINDINGS.CONSTANTS, offset: UNIFORM_OFFSETS.LAYER_ALPHA },
		// Destroyed by this driver's destroy, not with a component.
		detached: true
	});
	const renderer = $derived(host.renderer);
	const initializationError = $derived(host.error);
	let lineGeometryBuffer: GPUBuffer | undefined;

	/** The selection activities this shader reads; routing reads the same table. */
	const ACTIVITY_READS = activityReads(`rule${P}`, hasExtent);

	const rulesShaderCode = `
    ${MARK_CONSTANTS_WGSL}
    @group(1) @binding(6) var<uniform> markConstants: MarkConstants;

    struct VertexOutput {
      @builtin(position) position: vec4<f32>,
      @location(0) colorValue: f32,
      @location(1) alpha: f32,
    };

    @group(1) @binding(0) var<storage, read> ${P}Values: array<f32>;
    ${hasExtent ? `@group(1) @binding(1) var<storage, read> ${Q}0Values: array<f32>;` : ''}
    ${hasExtent ? `@group(1) @binding(2) var<storage, read> ${Q}1Values: array<f32>;` : ''}
    @group(1) @binding(3) var<storage, read> colorValues: array<f32>;
    @group(1) @binding(4) var<storage, read> alphaValues: array<f32>;

    @vertex
    fn vertexMain(
      @location(0) lineVertex: vec2<f32>,
      @builtin(instance_index) instanceIdx: u32,
      ${faceted ? '@location(1) facetIdx: f32,' : ''}
    ) -> VertexOutput {
      ${faceted ? FACET_DISCARD_WGSL : ''}
      let ${P} = ${P}Values[instanceIdx];
      ${hasExtent ? `let ${Q}0 = ${Q}0Values[instanceIdx];` : ''}
      ${hasExtent ? `let ${Q}1 = ${Q}1Values[instanceIdx];` : ''}
      let colorValue = colorValues[instanceIdx];
      let alpha = alphaValues[instanceIdx];

      // ${PU} axis scaling — position concept
      {{${PU}_AXIS_LOGIC}}

      ${hasExtent ? `// ${QU} axis scaling — extent concept\n      {{${QU}_AXIS_LOGIC}}` : ''}

      // The rule as a thin quad, across its axis
      let halfWidth = markConstants.strokeWidth * 0.5 * frameUniforms.devicePixelRatio;

      // ${PU}: position + pixel-space width expansion
      let offset${PU} = (lineVertex.${P} - 0.5) * 2.0 * halfWidth;
      let screen${PU} = scaled${PU} + offset${PU};

      // ${QU}: extent or full frame span
      ${
				hasExtent
					? `let screen${QU} = mix(scaled${QU}0, scaled${QU}1, lineVertex.${Q});`
					: `let screen${QU} = mix(0.0, frameUniforms.resolution.${Q}, lineVertex.${Q});`
			}

      let worldPos = vec2<f32>(screenX, screenY);
      let normalizedPos = (worldPos / frameUniforms.resolution) * 2.0 - 1.0;

      var output: VertexOutput;
      output.position = vec4<f32>(normalizedPos.x, -normalizedPos.y, 0.0, 1.0);
      output.colorValue = colorValue;
      output.alpha = alpha * markConstants.layerAlpha * entranceAlpha(0u) * selectionDim(
        ${markActivityWGSL(ACTIVITY_READS, {
					color: 'markConstants.colorMode, markConstants.colorScaleIndex, colorValue',
					x: P === 'x' ? 'x' : 'x0',
					y: P === 'y' ? 'y' : 'y0',
					group: 'markConstants.groupIndex'
				})}
      );
      return output;
    }

    @fragment
    fn fragmentMain(input: VertexOutput) -> @location(0) vec4<f32> {
      var baseColor: vec4<f32>;
      if (markConstants.colorMode == 0u) {
        baseColor = markConstants.constantColor;
      } else {
        baseColor = getColorFromScale(
          markConstants.colorScaleIndex,
          input.colorValue,
          frameUniforms.nullColor,
          frameUniforms.otherColor
        );
      }

      let finalAlpha = baseColor.a * input.alpha;
      return vec4<f32>(baseColor.rgb * finalAlpha, finalAlpha);
    }
  `;

	const vertexBufferLayout: GPUVertexBufferLayout[] = [
		{
			arrayStride: 2 * 4,
			attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x2' as GPUVertexFormat }]
		},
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
		{ binding: BINDINGS.POSITION, type: 'read-only-storage', visibility: GPUShaderStage.VERTEX },
		...(hasExtent
			? [
					{
						binding: BINDINGS.EXTENT0,
						type: 'read-only-storage',
						visibility: GPUShaderStage.VERTEX
					},
					{
						binding: BINDINGS.EXTENT1,
						type: 'read-only-storage',
						visibility: GPUShaderStage.VERTEX
					}
				]
			: []),
		{ binding: BINDINGS.COLOR, type: 'read-only-storage', visibility: GPUShaderStage.VERTEX },
		{ binding: BINDINGS.ALPHA, type: 'read-only-storage', visibility: GPUShaderStage.VERTEX },
		{
			binding: BINDINGS.CONSTANTS,
			type: 'uniform',
			visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT
		}
	];

	// --- THE COMMIT ---

	// One effect hands the renderer one data version whole. The renderer skips
	// what it already holds (BaseGPURenderer.commit), so this runs again whole
	// when one input changes and uploads only that. Nothing travels.
	$effect(() => {
		if (!renderer?.resourcesCreated || !position) return;
		// Whole or not made: a colour by value, or an extent, whose column has not
		// arrived (a derived one on its way) would draw from a buffer never
		// written, or from the last version's rows.
		if (colorMode === 1 && !colorValueData) return;
		if (hasExtent && (!extent0 || !extent1)) return;

		const columns: RendererCommit['columns'][number][] = [[BINDINGS.POSITION, position]];
		if (hasExtent && extent0) columns.push([BINDINGS.EXTENT0, extent0]);
		if (hasExtent && extent1) columns.push([BINDINGS.EXTENT1, extent1]);
		if (colorValueData) columns.push([BINDINGS.COLOR, colorValueData]);
		if (alphaData) columns.push([BINDINGS.ALPHA, alphaData]);

		const buffer =
			axis === 'x'
				? new ArrayBuffer(UNIFORM_BYTES.ruleXMarkConstants)
				: new ArrayBuffer(UNIFORM_BYTES.ruleYMarkConstants);
		const view = new DataView(buffer);
		const LE = true;
		view.setUint32(UNIFORM_OFFSETS.COLOR_MODE, colorMode, LE);
		view.setUint32(UNIFORM_OFFSETS.COLOR_SCALE_INDEX, colorScaleIndex, LE);
		view.setUint32(UNIFORM_OFFSETS.GROUP_INDEX, groupIndex, LE);
		view.setFloat32(UNIFORM_OFFSETS.STROKE_WIDTH, strokeWidth, LE);
		view.setFloat32(UNIFORM_OFFSETS.CONSTANT_COLOR + 0, constantColor[0], LE);
		view.setFloat32(UNIFORM_OFFSETS.CONSTANT_COLOR + 4, constantColor[1], LE);
		view.setFloat32(UNIFORM_OFFSETS.CONSTANT_COLOR + 8, constantColor[2], LE);
		view.setFloat32(UNIFORM_OFFSETS.CONSTANT_COLOR + 12, constantColor[3], LE);
		view.setFloat32(UNIFORM_OFFSETS.LAYER_ALPHA, 1, LE);
		// padding at 36-47

		renderer.commit({
			binning: null,
			morphed: null,
			columns,
			// What each axis's positions were made less (MarkLifecycleV2.gpuOrigins).
			originX,
			originY,
			vertex: facetData ? [[FACET_VERTEX_SLOT, facetData]] : undefined,
			uniforms: [[BINDINGS.CONSTANTS, new Uint8Array(buffer)]],
			count: position.length
		});
	});

	// Facet layer registration
	$effect(() => {
		if (!renderer?.resourcesCreated || !faceted) return;
		const ids = chartContext.facetChartIds;
		if (!ids?.length) return;
		renderer.registerFacetLayers(ids, drawRules);
	});

	function initializeLineGeometry() {
		const device = webGPUContext.getDevice();
		const lineVertices = new Float32Array([0, 0, 1, 0, 0, 1, 1, 0, 1, 1, 0, 1]);
		lineGeometryBuffer = device.createBuffer({
			size: lineVertices.byteLength,
			usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
			label: `rule${PU}-mark-geometry`
		});
		device.queue.writeBuffer(lineGeometryBuffer, 0, lineVertices);
	}

	function drawRules(passEncoder: GPURenderPassEncoder) {
		const r = renderer;
		if (!lineGeometryBuffer || !r || r.instanceCount === 0) return;
		passEncoder.setVertexBuffer(0, lineGeometryBuffer);
		if (faceted) {
			// The faceted pipeline declares vertex slot 1, so drawing without it is
			// a validation error that invalidates the entire command buffer — every
			// other mark on the canvas disappears too, with an error naming only
			// the pipeline. Skip this mark's draw until the facet data lands. (#193)
			const facetBuffer = r.getVertexBuffer(FACET_VERTEX_SLOT);
			if (!facetBuffer) return;
			passEncoder.setVertexBuffer(1, facetBuffer);
		}
		passEncoder.draw(6, r.instanceCount);
	}

	void host.mount({
		init: {
			markShaderCode: rulesShaderCode,
			vertexBufferLayout,
			dataBindingConfig,
			rendererDefinition
		},
		async ready(r) {
			initializeLineGeometry();
			if (!faceted) r.registerLayer(drawRules);
		}
	});

	// Release retained renderer from a previous instance once this one has data
	$effect(() => {
		if (renderer?.resourcesCreated && markId) {
			gpuCoordinator?.releaseRetained(markId);
		}
	});

	const destroy = () => {
		// From the host, not through this function's deriveds: it runs as the
		// effect that made the driver is torn down, after them.
		const r = host.renderer;
		const lgb = lineGeometryBuffer;
		host.destroy();
		const retained =
			r &&
			markId &&
			gpuCoordinator?.retainRenderer(markId, {
				destroy() {
					lgb?.destroy();
					r.destroy();
				}
			});
		if (retained) return;
		if (lgb) lgb.destroy();
		if (r) r.destroy();
	};

	return {
		get error() {
			return initializationError;
		},
		destroy
	};
}
