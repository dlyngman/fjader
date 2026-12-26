import { isNegativeOrNanExpr } from '$lib/gpu/NanShaderLib';
import { UNIFORM_BYTES } from './uniform-sizes';
import { RendererHost } from './RendererHost.svelte';
import type { GPUCoordinator } from '$lib/gpu';
import type { RendererCommit } from './BaseGPURenderer.svelte';
import { DEFAULT_FILL_COLOR } from '$lib/scales/color-utils';
import type { ChartContext, WebGPUCanvasContext } from '$lib/types';
import { activityReads, groupActivityWGSL, markActivityWGSL } from './activity-reads';
import { landingTracker } from './path-fold';
import { GROUPED_BAND_WGSL, type SubBands } from '$lib/gpu/sub-band';
import type { PickSource } from '$lib/gpu/Picks';
import { KernelPick } from './kernel-pick';
import { RULES_PICK, rulesPickKernel } from './rules-pick';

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

/** The bindings measured on the value axis, when they travel (a morph's `scaled`). */
const SCALED_EXTENT = [BINDINGS.EXTENT0, BINDINGS.EXTENT1];
const SCALED_POSITION = [BINDINGS.POSITION];

// Facet uses vertex buffer slot 1 (not a storage binding)
const FACET_VERTEX_SLOT = 1;

// Uniform struct offsets (matching WGSL MarkConstants layout)
const UNIFORM_OFFSETS = {
	COLOR_MODE: 0,
	COLOR_SCALE_INDEX: 4,
	STROKE_WIDTH: 8,
	GROUP_INDEX: 12,
	CONSTANT_COLOR: 16,
	LAYER_ALPHA: 32,
	OPACITY: 36,
	ALPHA_STRIDE: 40,
	EXTENT_SPAN: 44,
	SUB_BAND_COUNT: 48,
	GROUP_SCALE_INDEX: 52
};

/** The rules' per-mark constants, as the shader reads them. 64 bytes. */
const MARK_CONSTANTS_WGSL = `
    struct MarkConstants {
      colorMode: u32,
      colorScaleIndex: u32,
      strokeWidth: f32,
      groupIndex: u32,
      constantColor: vec4<f32>,
      layerAlpha: f32,
      opacity: f32,             // The mark's opacity, eased (RendererHost's opacity)
      alphaStride: u32,         // 0: one alpha for every rule; 1: one a row
      extentSpan: f32,          // How much of the extent is drawn, about its middle (1: all)
      subBandCount: f32,        // How many sub-bands a band is split into (a grouped rule)
      groupScaleIndex: u32,     // The grouping field's colour scale: its sub-band slots
    };`;

/** What a rules driver draws from: the mark's state, each read through its getter. */
export interface RulesInputs {
	/** Each row's position on the rule's axis. */
	position: Float32Array;
	/**
	 * Whether the rules have an extent on the other axis. Read once, when the
	 * driver is made: it picks the pipeline. Absent: whether `extent0` is
	 * there then.
	 */
	hasExtent?: boolean;
	/** Each row's extent on the other axis, both ends; null to span the plot. */
	extent0?: Float32Array | null;
	extent1?: Float32Array | null;
	colorValueData: Float32Array | null;
	/**
	 * Each rule's alpha, multiplied into the opacity: a value a row, or ONE
	 * element for every rule alike, read by stride 0 (the same array from
	 * result to result is not uploaded again).
	 */
	alphaData: Float32Array | null;
	/** The mark's constant opacity: a renderer uniform, eased when it changes. Default 1. */
	opacity?: number;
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
	/**
	 * The band axis the rows are aligned on, a row a category whatever the
	 * filter: the values on the other axis then travel from one result to the
	 * next, as a bar's do, on the same clock. Null: each result lands.
	 */
	bandAxis?: 'x' | 'y' | null;
	dataVersion?: number;
	/** The data version that lands at once (MarkLifecycleV2.landsFor). */
	landsFor?: number;
	/** The part of the extent drawn, about its middle: a tick's share of its band. Default 1. */
	extentSpan?: number;
	/**
	 * Whether the rows are drawn in sub-bands of their band. Read once, when the
	 * driver is made: it picks the pipeline, which takes a category id a row as a vertex
	 * attribute, no storage buffer being left to spare.
	 */
	grouped?: boolean;
	/** Whether the extent is the band itself (a tick), not a range on the value axis. Read once. */
	extentIsBand?: boolean;
	/** Each row's sub-band, when grouped. */
	subBands?: SubBands | null;
	/** What a grouped mark's rows are of, for a pick to hand back (RendererCommit.rows). Absent or null: not picked from. */
	rows?: unknown;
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
	/** A grouped mark's lines, to pick a row from; null while nothing is drawn, and for one not grouped. */
	pickSource(): PickSource | null;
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
	const opacity = $derived(inputs.opacity ?? 1);
	const facetData = $derived(inputs.facetData ?? null);
	const colorMode = $derived(inputs.colorMode ?? 0);
	const colorScaleIndex = $derived(inputs.colorScaleIndex ?? 0);
	const groupIndex = $derived(inputs.groupIndex ?? 0);
	const constantColor = $derived(inputs.constantColor ?? DEFAULT_FILL_COLOR);
	const strokeWidth = $derived(inputs.strokeWidth ?? 1);
	const bandAxis = $derived(inputs.bandAxis ?? null);
	const dataVersion = $derived(inputs.dataVersion ?? 0);
	const landsFor = $derived(inputs.landsFor ?? 0);
	const extentSpan = $derived(inputs.extentSpan ?? 1);
	const subBands = $derived(inputs.subBands ?? null);
	const lands = landingTracker();
	// Read once: the renderer and its pipeline are made with them.
	const markId = inputs.markId ?? '';
	const zIndex = inputs.zIndex ?? 0;
	const hasExtent = inputs.hasExtent ?? !!inputs.extent0;
	const grouped = inputs.grouped ?? false;

	const faceted = !!chartContext.fx;
	// The rule's own axis (P) and the other (Q): x and y for a vertical rule.
	const P = axis;
	const Q = axis === 'x' ? 'y' : 'x';
	const PU = P.toUpperCase();
	const QU = Q.toUpperCase();
	const effectiveMarkType = `rule${PU}${hasExtent ? '-extent' : ''}${grouped ? '-grouped' : ''}${faceted ? '-faceted' : ''}`;
	/** The vertex slot a grouped rule's category ids are on: after the facet's. */
	const groupIdSlot = faceted ? FACET_VERTEX_SLOT + 1 : FACET_VERTEX_SLOT;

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
		opacity: { binding: BINDINGS.CONSTANTS, offset: UNIFORM_OFFSETS.OPACITY, value: () => opacity },
		// The renderer this one replaces and is kept as (RendererHost.end).
		retainId: markId || undefined,
		geometry: {
			vertices: () => new Float32Array([0, 0, 1, 0, 0, 1, 1, 0, 1, 1, 0, 1]),
			label: `rule${PU}-mark-geometry`
		},
		draw: (pass) => drawRules(pass),
		faceted: faceted,
		// Destroyed by this driver's destroy, not with a component.
		detached: true
	});
	const renderer = $derived(host.renderer);
	const initializationError = $derived(host.error);

	/** The selection activities this shader reads; routing reads the same table. */
	const ACTIVITY_READS = activityReads(`rule${P}`, hasExtent);

	// A grouped rule's part of the band: a whisker stands at its middle, a tick
	// spans it. Which axis is the band is the rule's shape: a tick's extent is
	// its band (extentIsBand), a whisker stands on one.
	const subBandWGSL = !grouped
		? ''
		: inputs.extentIsBand
			? `let sub = groupedBand(scaled${QU}0, scaled${QU}1, markConstants.groupScaleIndex, groupId, markConstants.subBandCount);
      let from${QU} = sub.x;
      let to${QU} = sub.y;
      let at${PU} = scaled${PU};`
			: `let halfBand = getBandwidth${PU}() * 0.5;
      let sub = groupedBand(scaled${PU} - halfBand, scaled${PU} + halfBand, markConstants.groupScaleIndex, groupId, markConstants.subBandCount);
      let at${PU} = (sub.x + sub.y) * 0.5;
      ${hasExtent ? `let from${QU} = scaled${QU}0;\n      let to${QU} = scaled${QU}1;` : ''}`;
	const wholeWGSL = `let at${PU} = scaled${PU};
      ${hasExtent ? `let from${QU} = scaled${QU}0;\n      let to${QU} = scaled${QU}1;` : ''}`;

	const rulesShaderCode = `
    ${MARK_CONSTANTS_WGSL}
    ${grouped ? GROUPED_BAND_WGSL : ''}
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
      ${grouped ? '@location(2) groupId: f32,' : ''}
    ) -> VertexOutput {
      ${faceted ? FACET_DISCARD_WGSL : ''}
      let ${P} = ${P}Values[instanceIdx];
      ${hasExtent ? `let ${Q}0 = ${Q}0Values[instanceIdx];` : ''}
      ${hasExtent ? `let ${Q}1 = ${Q}1Values[instanceIdx];` : ''}
      let colorValue = colorValues[instanceIdx];
      let alpha = alphaValues[instanceIdx * markConstants.alphaStride];

      // ${PU} axis scaling — position concept
      {{${PU}_AXIS_LOGIC}}

      ${hasExtent ? `// ${QU} axis scaling — extent concept\n      {{${QU}_AXIS_LOGIC}}` : ''}

      ${grouped ? subBandWGSL : wholeWGSL}

      // The rule as a thin quad, across its axis
      let halfWidth = markConstants.strokeWidth * 0.5 * frameUniforms.devicePixelRatio;

      // ${PU}: position + pixel-space width expansion
      let offset${PU} = (lineVertex.${P} - 0.5) * 2.0 * halfWidth;
      let screen${PU} = at${PU} + offset${PU};

      // ${QU}: extent or full frame span
      ${
				hasExtent
					? `let screen${QU} = mix(from${QU}, to${QU}, 0.5 + (lineVertex.${Q} - 0.5) * markConstants.extentSpan);`
					: `let screen${QU} = mix(0.0, frameUniforms.resolution.${Q}, lineVertex.${Q});`
			}

      let worldPos = vec2<f32>(screenX, screenY);
      let normalizedPos = (worldPos / frameUniforms.resolution) * 2.0 - 1.0;

      var output: VertexOutput;
      output.position = vec4<f32>(normalizedPos.x, -normalizedPos.y, 0.0, 1.0);
      output.colorValue = colorValue;
      let groupActivity = ${
				grouped
					? groupActivityWGSL(ACTIVITY_READS, {
							split: 'markConstants.subBandCount > 0.0',
							scaleIndex: 'markConstants.groupScaleIndex',
							id: 'groupId',
							group: 'markConstants.groupIndex'
						})
					: '1.0'
			};
      output.alpha = alpha * markConstants.opacity * markConstants.layerAlpha * entranceAlpha(0u) * selectionDim(
        min(groupActivity, ${markActivityWGSL(ACTIVITY_READS, {
					color: 'markConstants.colorMode, markConstants.colorScaleIndex, colorValue',
					x: P === 'x' ? 'x' : 'x0',
					y: P === 'y' ? 'y' : 'y0',
					group: 'markConstants.groupIndex'
				})})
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
			: []),
		...(grouped
			? [
					{
						arrayStride: 4,
						stepMode: 'instance' as GPUVertexStepMode,
						attributes: [{ shaderLocation: 2, offset: 0, format: 'float32' as GPUVertexFormat }]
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
	// when one input changes and uploads only that. On a band axis the values
	// travel (MorphedChannels); the band's own channels, category ids, never do.
	$effect(() => {
		if (!renderer?.resourcesCreated || !position) return;
		// Whole or not made: a colour by value whose column has not arrived would
		// draw from a buffer never written.
		if (colorMode === 1 && !colorValueData) return;
		// A rule's rows are a result's: an array, never a table's column.
		const groupIds = subBands?.ids instanceof Float32Array ? subBands.ids : null;
		if (grouped && !groupIds) return;

		const own: RendererCommit['columns'][number][] = [[BINDINGS.POSITION, position]];
		const across: RendererCommit['columns'][number][] = [];
		if (hasExtent && extent0) across.push([BINDINGS.EXTENT0, extent0]);
		if (hasExtent && extent1) across.push([BINDINGS.EXTENT1, extent1]);
		const columns: RendererCommit['columns'][number][] = [];
		let morphed: RendererCommit['morphed'] = null;
		// A whisker stands on the band and its ends travel; a tick spans the band
		// and its position does.
		const bandIds = bandAxis === P ? position : extent0;
		if (bandAxis && bandIds && across.length > 0) {
			const travels = bandAxis === P;
			morphed = {
				bandAxis,
				bandIds,
				channels: travels
					? [
							[BINDINGS.EXTENT0, extent0!],
							[BINDINGS.EXTENT1, extent1!]
						]
					: [[BINDINGS.POSITION, position]],
				land: lands(dataVersion, landsFor) ? 'all' : undefined,
				scaled: travels ? SCALED_EXTENT : SCALED_POSITION
			};
			columns.push(...(travels ? own : across));
		} else columns.push(...own, ...across);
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
		// The renderer's to keep (RendererHost `opacity`): written back over this.
		view.setFloat32(UNIFORM_OFFSETS.OPACITY, 1, LE);
		// A one-element array is a constant. (One row of a per-row array reads
		// element 0 either way.)
		view.setUint32(UNIFORM_OFFSETS.ALPHA_STRIDE, alphaData?.length === 1 ? 0 : 1, LE);
		view.setFloat32(UNIFORM_OFFSETS.EXTENT_SPAN, extentSpan, LE);
		view.setFloat32(UNIFORM_OFFSETS.SUB_BAND_COUNT, subBands?.count ?? 0, LE);
		view.setUint32(UNIFORM_OFFSETS.GROUP_SCALE_INDEX, subBands?.scaleIndex ?? 0, LE);

		const vertex: [number, Float32Array][] = [];
		if (facetData) vertex.push([FACET_VERTEX_SLOT, facetData]);
		if (grouped && groupIds) vertex.push([groupIdSlot, groupIds]);

		renderer.commit({
			binning: null,
			morphed,
			columns,
			// What each axis's positions were made less (MarkLifecycleV2.gpuOrigins).
			originX,
			originY,
			vertex: vertex.length > 0 ? vertex : undefined,
			uniforms: [[BINDINGS.CONSTANTS, new Uint8Array(buffer)]],
			count: position.length,
			rows: inputs.rows ?? undefined
		});
	});

	function drawRules(passEncoder: GPURenderPassEncoder) {
		const r = renderer;
		if (!host.geometry || !r || r.instanceCount === 0) return;
		passEncoder.setVertexBuffer(0, host.geometry);
		if (faceted) {
			// The faceted pipeline declares vertex slot 1, so drawing without it is
			// a validation error that invalidates the entire command buffer — every
			// other mark on the canvas disappears too, with an error naming only
			// the pipeline. Skip this mark's draw until the facet data lands. (#193)
			const facetBuffer = r.getVertexBuffer(FACET_VERTEX_SLOT);
			if (!facetBuffer) return;
			passEncoder.setVertexBuffer(1, facetBuffer);
		}
		if (grouped) {
			// As the facet's: declared, so never drawn without.
			const ids = r.getVertexBuffer(groupIdSlot);
			if (!ids) return;
			passEncoder.setVertexBuffer(groupIdSlot, ids);
		}
		passEncoder.draw(6, r.instanceCount);
	}

	// Which line of its band is under the pointer. No cell of a facet grid has a tooltip.
	const pickedBy =
		grouped && !faceted
			? rulesPickKernel({
					axis: P,
					hasExtent,
					bindings: {
						position: BINDINGS.POSITION,
						extent0: BINDINGS.EXTENT0,
						extent1: BINDINGS.EXTENT1,
						constants: BINDINGS.CONSTANTS
					},
					shared: MARK_CONSTANTS_WGSL + GROUPED_BAND_WGSL,
					place: subBandWGSL
				})
			: null;
	const pick =
		pickedBy &&
		new KernelPick({
			kernel: pickedBy,
			params: RULES_PICK.PARAMS,
			found: RULES_PICK.FOUND,
			device: () => gpuCoordinator.device,
			renderer: () => renderer ?? null,
			// A category id a row, which the draw takes as a vertex attribute.
			buffer: (binding, r) =>
				binding === RULES_PICK.GROUP ? r.getVertexBuffer(groupIdSlot) : r.bufferFor(binding)
		});

	void host.mount({
		init: {
			markShaderCode: rulesShaderCode,
			vertexBufferLayout,
			dataBindingConfig,
			rendererDefinition,
			kernels: pickedBy ? [pickedBy] : undefined
		}
	});

	// The renderer and its geometry: retained for a successor, or destroyed (RendererHost.end).
	const destroy = (): void => host.end();

	return {
		get error() {
			return initializationError;
		},
		pickSource: () => (pick && renderer?.pickSource(pick.search)) || null,
		destroy
	};
}
