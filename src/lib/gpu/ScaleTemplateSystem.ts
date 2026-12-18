// src/lib/gpu/ScaleTemplateSystem.ts

/**
 * Template-based shader generation for scale combinations
 * Supports linear, band, and color scales
 */

interface BufferLayout {
	size: number;
	fields: string[];
}

interface ScaleFragment {
	declaration: () => string;
	functionCall: (value: string, suffix: string) => string;
	implementation: (suffix: string, axis: string) => string;
	bufferLayout: BufferLayout;
}

export interface AxisDefinition {
	concept: string;
	channels: string[];
}

export interface RendererDefinition {
	x?: AxisDefinition;
	y?: AxisDefinition;
	placeholders?: { x?: string; y?: string };
}

interface SemanticLogicDef {
	inputs: number;
	generate: (axis: string, ...channels: string[]) => string;
}

interface ShaderResult {
	shaderCode: string;
	bufferLayouts: Record<string, BufferLayout & { type: string }>;
	cacheKey: string;
}

import {
	COLOR_SCALE_STRUCTS,
	COLOR_SCALE_BINDINGS,
	COLOR_SCALE_FUNCTIONS
} from './ColorScaleShaderLib';

import {
	SIZE_SCALE_STRUCTS,
	SIZE_SCALE_BINDINGS,
	SIZE_SCALE_FUNCTIONS
} from './SizeScaleShaderLib';
import { NO_GROUP } from './identity-slot-packing';
import { isNanExpr } from './NanShaderLib';
import { normalizeExpr } from './ScaleNormalize';
import { DEFAULT_INACTIVE_OPACITY } from '$lib/scales/ActivityTable';

/**
 * Scale fragment definitions
 * Each scale type provides: declaration, function call, and implementation
 */
// Time scales use identical GPU math to linear (data is float offsets from t0)
const TIME_SCALE_ALIAS = 'linear';

const SCALE_FRAGMENTS: Record<string, ScaleFragment> = {
	linear: {
		declaration: () => {
			return `
        struct ScaleParam {
          p1: f32, // domainMin
          p2: f32, // domainMax
          p3: f32, // domainScale
          p4: f32, // padding
        };
      `;
		},

		functionCall: (value, suffix) => `scaleLinear${suffix}(${value})`,

		implementation: (suffix, axis) => `
      fn scaleLinear${suffix}From(value: f32, scale: ScaleParam) -> f32 {
        // The domain step shared with the fold (ScaleNormalize).
        let normalized = ${normalizeExpr('linear', 'value', 'scale')};

        let rangeMin = frameUniforms.rangeMin.${axis};
        let rangeMax = frameUniforms.rangeMax.${axis};
        let rangeSize = rangeMax - rangeMin;

				${
					axis === 'y'
						? `// Y axis: values increase upward (domain max at top)
						// normalized=0 (domain min) → rangeMax (bottom of screen)
						// normalized=1 (domain max) → rangeMin (top of screen)
						return rangeMax - normalized * rangeSize;`
						: `// X axis: values increase rightward (normal screen direction)
						// normalized=0 (domain min) → rangeMin (left)
						// normalized=1 (domain max) → rangeMax (right)
						return rangeMin + normalized * rangeSize;`
				}
      }
    `,

		bufferLayout: {
			size: 4 * 4, // 4 f32 values = 16 bytes
			fields: ['domainMin', 'domainMax', 'domainScale', '_pad']
		}
	},

	log: {
		declaration: () => {
			return `
        struct ScaleParam {
          p1: f32, // logDomainMin (pre-computed)
          p2: f32, // logDomainMax (pre-computed)
          p3: f32, // logDomainScale = 1/(logMax - logMin)
          p4: f32, // unused
        };
      `;
		},

		functionCall: (value, suffix) => `scaleLog${suffix}(${value})`,

		implementation: (suffix, axis) => `
      fn scaleLog${suffix}From(value: f32, scale: ScaleParam) -> f32 {
        // The domain step shared with the fold (ScaleNormalize).
        let normalized = ${normalizeExpr('log', 'value', 'scale')};

        let rangeMin = frameUniforms.rangeMin.${axis};
        let rangeMax = frameUniforms.rangeMax.${axis};
        let rangeSize = rangeMax - rangeMin;

				${
					axis === 'y'
						? `return rangeMax - normalized * rangeSize;`
						: `return rangeMin + normalized * rangeSize;`
				}
      }
    `,

		bufferLayout: {
			size: 4 * 4,
			fields: ['logDomainMin', 'logDomainMax', 'logDomainScale', '_pad']
		}
	},

	symlog: {
		declaration: () => {
			return `
        struct ScaleParam {
          p1: f32, // symlogDomainMin (pre-computed)
          p2: f32, // symlogDomainMax (pre-computed)
          p3: f32, // symlogDomainScale = 1/(symlogMax - symlogMin)
          p4: f32, // constant C
        };
      `;
		},

		functionCall: (value, suffix) => `scaleSymlog${suffix}(${value})`,

		implementation: (suffix, axis) => `
      fn scaleSymlog${suffix}From(value: f32, scale: ScaleParam) -> f32 {
        // The domain step shared with the fold (ScaleNormalize).
        let normalized = ${normalizeExpr('symlog', 'value', 'scale')};

        let rangeMin = frameUniforms.rangeMin.${axis};
        let rangeMax = frameUniforms.rangeMax.${axis};
        let rangeSize = rangeMax - rangeMin;

				${
					axis === 'y'
						? `return rangeMax - normalized * rangeSize;`
						: `return rangeMin + normalized * rangeSize;`
				}
      }
    `,

		bufferLayout: {
			size: 4 * 4,
			fields: ['symlogDomainMin', 'symlogDomainMax', 'symlogDomainScale', 'constant']
		}
	},

	band: {
		declaration: () => {
			return `
        struct ScaleParam {
          p1: f32, // categoryCount
          p2: f32, // paddingInner
          p3: f32, // paddingOuter
          p4: f32, // base offset of this scale's block in identitySlots
        };
      `;
		},

		functionCall: (value, suffix) => `scaleBand${suffix}(${value})`,

		implementation: (suffix, axis) => `
			fn scaleBand${suffix}From(value: f32, scale: ScaleParam) -> f32 {
				// -1 = no identity (unmapped category), matching the COALESCE(-1)
				// the identity view emits and the value < 0.0 check in
				// getColorFromScale. Must be rejected before the cast below:
				// u32() of a negative f32 is an indeterminate value in WGSL, so
				// an unmapped row would otherwise land at an arbitrary band.
				// Off-screen rather than a true discard — a per-instance discard
				// belongs in each mark's vertex shader, alongside FACET_DISCARD.
				// A NaN likewise, by its bits (a float test of it is folded away
				// on Apple GPUs): u32() of it is as indeterminate.
				if (value < 0.0 || ${isNanExpr('value')}) {
					return -1.0e6;
				}

				// The value is an identity id from the dim, not a position. Resolve
				// it to a display slot; -1 means this id is not currently shown —
				// filtered out by a category-reducing transform, or belonging to
				// another table on a shared scale. Both must be discarded, and
				// leaving it to the scissor rect is not safe: a slot of -1 sits one
				// step outside the range only until padding, alignment or an
				// animating categoryCount moves the band layout.
				let slot = identitySlot(u32(scale.p4), u32(value));
				if (slot < 0.0) {
					return -1.0e6;
				}

				let categoryCount = scale.p1;
				let paddingInner = scale.p2;
				let paddingOuter = scale.p3;
				
				let rangeMin = frameUniforms.rangeMin.${axis};
				let rangeMax = frameUniforms.rangeMax.${axis};
				
				// Compute band layout - ranges are always normalized (min < max)
				let bandLayout = computeBandLayout(
					slot,
					categoryCount,
					paddingInner,
					paddingOuter,
					rangeMin,
					rangeMax
				);
				
				// Return center of band, slot 0 at the start of the range on both
				// axes: the left on x, the top on y, so a y band axis reads top-down
				// like a list and its exit (one past the last slot) is the list's end.
				return rangeMin + bandLayout.x + bandLayout.y * 0.5;
			}
  	`,

		bufferLayout: {
			size: 4 * 4, // 4 f32 values = 16 bytes
			fields: ['categoryCount', 'paddingInner', 'paddingOuter', '_pad']
		}
	}
};

// Time scales reuse linear GPU math — offsets from t0 are plain floats
SCALE_FRAGMENTS.time = SCALE_FRAGMENTS[TIME_SCALE_ALIAS];

/**
 * Semantic logic generators for mark rendering.
 * Maps [concept][scaleType] → { inputs, generate }
 *
 * Concepts:
 * - position: Single point coordinate (dots, text, rule endpoints)
 * - extent: Start and end coordinates (bars, rects, areas)
 *
 * Output variable naming contract:
 * - position: scaledX or scaledY
 * - extent: scaledX0, scaledX1 or scaledY0, scaledY1
 */
const SEMANTIC_LOGIC_MAP: Record<string, Record<string, SemanticLogicDef>> = {
	position: {
		linear: {
			inputs: 1,
			generate: (axis, channel) =>
				`let scaled${axis.toUpperCase()} = scale${axis.toUpperCase()}(${channel});`
		},
		band: {
			inputs: 1,
			generate: (axis, channel) =>
				`let scaled${axis.toUpperCase()} = scale${axis.toUpperCase()}(${channel});`
		},
		point: {
			inputs: 1,
			generate: (axis, channel) =>
				`let scaled${axis.toUpperCase()}= scale${axis.toUpperCase()}(${channel});`
		},
		time: {
			inputs: 1,
			generate: (axis, channel) =>
				`let scaled${axis.toUpperCase()} = scale${axis.toUpperCase()}(${channel});`
		},
		log: {
			inputs: 1,
			generate: (axis, channel) =>
				`let scaled${axis.toUpperCase()} = scale${axis.toUpperCase()}(${channel});`
		},
		symlog: {
			inputs: 1,
			generate: (axis, channel) =>
				`let scaled${axis.toUpperCase()} = scale${axis.toUpperCase()}(${channel});`
		}
	},

	extent: {
		linear: {
			inputs: 2,
			generate: (axis, channel0, channel1) => `
      let scaled${axis.toUpperCase()}0 = scale${axis.toUpperCase()}(${channel0});
      let scaled${axis.toUpperCase()}1 = scale${axis.toUpperCase()}(${channel1});`
		},
		time: {
			inputs: 2,
			generate: (axis, channel0, channel1) => `
      let scaled${axis.toUpperCase()}0 = scale${axis.toUpperCase()}(${channel0});
      let scaled${axis.toUpperCase()}1 = scale${axis.toUpperCase()}(${channel1});`
		},
		band: {
			inputs: 1,
			generate: (axis, channel) => `
      let bandCenter${axis.toUpperCase()} = scale${axis.toUpperCase()}(${channel});
      let bandWidth${axis.toUpperCase()} = getBandwidth${axis.toUpperCase()}();
      let scaled${axis.toUpperCase()}0 = bandCenter${axis.toUpperCase()} - bandWidth${axis.toUpperCase()} * 0.5;
      let scaled${axis.toUpperCase()}1 = bandCenter${axis.toUpperCase()} + bandWidth${axis.toUpperCase()} * 0.5;`
		},
		log: {
			inputs: 2,
			generate: (axis, channel0, channel1) => `
      let scaled${axis.toUpperCase()}0 = scale${axis.toUpperCase()}(${channel0});
      let scaled${axis.toUpperCase()}1 = scale${axis.toUpperCase()}(${channel1});`
		},
		symlog: {
			inputs: 2,
			generate: (axis, channel0, channel1) => `
      let scaled${axis.toUpperCase()}0 = scale${axis.toUpperCase()}(${channel0});
      let scaled${axis.toUpperCase()}1 = scale${axis.toUpperCase()}(${channel1});`
		}
	}
};

/** Map scale type → WGSL function base name */
const SCALE_FUNCTION_BASES: Record<string, string> = {
	linear: 'scaleLinear',
	time: 'scaleLinear',
	band: 'scaleBand',
	point: 'scaleBand',
	log: 'scaleLog',
	symlog: 'scaleSymlog'
};

function _scaleFunctionName(scaleType: string, axis: string): string {
	return `${SCALE_FUNCTION_BASES[scaleType] || 'scaleLinear'}${axis}`;
}

/**
 * Bytes of immediate data every render pipeline and every placement kernel
 * declares: the chart's x and y `ScaleParam`, 16 bytes each, its entrance (a
 * vec4), and the rows a placement dispatch covers (a vec4<u32>). Every layout
 * declares the same size because a draw or dispatch requires every declared
 * byte to have been set; a render pass sets them once, before its first draw.
 *
 * 64 bytes is WebGPU's default maxImmediateSize, and the most any device
 * offers today (`/test/gpu-limits`): nothing more fits here.
 *
 * The kernels and the draws read one struct, the same bytes written by the
 * coordinator once per chart per frame, so they cannot disagree about where a
 * mark is. A draw ignores `rows`.
 */
export const CHART_SCALE_IMMEDIATE_SIZE = 64;

/**
 * Main template system class
 */
export class ScaleTemplateSystem {
	shaderCache = new Map<string, ShaderResult>();
	bufferLayoutCache = new Map<string, unknown>();

	constructor() {}

	/**
	 * Generate shader code for a specific scale combination
	 * @param {Object} scaleTypes - { x: 'linear', y: 'linear' } or { x: 'linear', y: 'band' }
	 * @param {string} markShaderCode - Mark-specific shader code (dots, rects, etc.)
	 * @param {Object} [rendererDefinition] - Optional declarative renderer definition
	 * @param {string} [markType] - Mark type identifier (dots, rects, rule, etc.)
	 * @returns {Object} { shaderCode: string, bufferLayouts: Object }
	 */
	generateShader(
		scaleTypes: { x: string; y: string },
		markShaderCode: string,
		rendererDefinition: RendererDefinition,
		markType: string = 'unknown'
	): ShaderResult {
		if (!rendererDefinition) {
			throw new Error(
				'generateShader requires a rendererDefinition. ' +
					"Define the renderer's semantic concepts (position/extent) and placeholders."
			);
		}

		const defKey = `-${rendererDefinition.x?.concept || 'none'}-${rendererDefinition.y?.concept || 'none'}`;
		const cacheKey = `${markType}-${scaleTypes.x}-${scaleTypes.y}${defKey}`;

		// Return cached version if available
		if (this.shaderCache.has(cacheKey)) {
			return this.shaderCache.get(cacheKey)!;
		}

		// Generate new shader
		const result = this._buildShader(scaleTypes, markShaderCode, rendererDefinition);

		// Cache and return
		this.shaderCache.set(cacheKey, result);
		return result;
	}

	_buildShader(
		scaleTypes: { x: string; y: string },
		markShaderCode: string,
		rendererDefinition: RendererDefinition
	): ShaderResult {
		// Validate scale types exist
		this._validateScaleTypes(scaleTypes);

		// Get scale fragments
		const xFragment = SCALE_FRAGMENTS[scaleTypes.x];
		const yFragment = SCALE_FRAGMENTS[scaleTypes.y];

		// Build shader sections
		const declarations = this._buildDeclarations(xFragment, yFragment);
		const bandHelpers = this._buildBandHelpers(scaleTypes);
		const implementations = this._buildImplementations(scaleTypes, xFragment, yFragment);
		const scaleFunctions = this._buildScaleFunctions(
			scaleTypes,
			xFragment,
			yFragment,
			rendererDefinition
		);

		// Process mark shader using declarative renderer definition
		const processedMarkShader = this._processMarkShader(
			markShaderCode,
			scaleTypes,
			rendererDefinition
		);

		// Generate complete shader
		// WGSL ordering: structs → bindings → functions → entry points
		const shaderCode = `
      requires immediate_address_space;

      // Generated shader for scales: ${scaleTypes.x}-x, ${scaleTypes.y}-y
      // Auto-generated - do not edit directly
      
      // ===== 1. STRUCT DEFINITIONS =====
      ${declarations}
      
      // Color scale structs
      ${COLOR_SCALE_STRUCTS}

      // Size scale structs
      ${SIZE_SCALE_STRUCTS}

      // ===== 2. UNIFORM & STORAGE BINDINGS =====
      
			// Per-frame uniforms (@group(0))
			struct FrameUniforms {
				resolution: vec2<f32>,        // bytes 0-8
				rangeMin: vec2<f32>,          // bytes 8-16
				rangeMax: vec2<f32>,          // bytes 16-24
				devicePixelRatio: f32,        // bytes 24-28
				_pad0: f32,                   // bytes 28-32
				_pad1: u32,                   // bytes 32-36 (were the scale indices)
				_pad2: u32,                   // bytes 36-40
				activeFacetIdx: u32,          // bytes 40-44 (facet cell index for shader filtering)
				_pad3: u32,                   // bytes 44-48
				nullColor: vec4<f32>,         // bytes 48-64
				plotOrigin: vec2<f32>,        // bytes 64-72: the plot's top left on the canvas, device px
				cellSize: vec2<f32>,          // bytes 72-80: the canvas (the whole chart cell), device px
				otherColor: vec4<f32>,        // bytes 80-96: an Other bucket's, a pinned-out category's
			};
			@group(0) @binding(0) var<uniform> frameUniforms: FrameUniforms;

			// A point in plot pixels (where the scales put it) on the whole canvas:
			// for layers that draw in the margins (axes), whose viewport is the cell.
			fn plotToCell(p: vec2<f32>) -> vec2<f32> {
				return p + frameUniforms.plotOrigin;
			}
			// Cell pixels to clip space, under a cell-space layer's viewport.
			fn cellToClip(p: vec2<f32>) -> vec4<f32> {
				let ndc = (p / frameUniforms.cellSize) * 2.0 - 1.0;
				return vec4<f32>(ndc.x, -ndc.y, 0.0, 1.0);
			}
      
      // Color scale bindings (@group(2) bindings 1-3)
      ${COLOR_SCALE_BINDINGS}

      // Size scale bindings (@group(2) binding 4)
      ${SIZE_SCALE_BINDINGS}
      
      // ===== 3. HELPER FUNCTIONS =====
      
      ${this._buildSlotTableHelpers()}
      ${this._buildEntranceHelpers(scaleTypes)}
      ${this._buildBandActivityHelpers(scaleTypes)}
      ${bandHelpers}
      ${implementations}
      ${scaleFunctions}
      ${this._buildProjectHelpers(rendererDefinition)}

      // Color scale helper functions
      ${COLOR_SCALE_FUNCTIONS}

      // Size scale helper functions
      ${SIZE_SCALE_FUNCTIONS}
      
      // ===== 4. MARK-SPECIFIC CODE =====
      ${processedMarkShader}
    `;

		// Build buffer layout information
		const bufferLayouts = this._buildBufferLayouts(scaleTypes, xFragment, yFragment);

		return {
			shaderCode: shaderCode.trim(),
			bufferLayouts,
			cacheKey: `${scaleTypes.x}-${scaleTypes.y}-${rendererDefinition.x?.concept || 'none'}-${rendererDefinition.y?.concept || 'none'}`
		};
	}

	/**
	 * Build declarations section for scale uniforms
	 * @private
	 */
	_buildDeclarations(xFragment: ScaleFragment, yFragment: ScaleFragment): string {
		// We can just use the one from xFragment since they are identical.
		const structDef = xFragment.declaration();

		const chartScaleDeclaration = `
      // The chart's own x and y scale params, pushed into the pass before its
      // first draw. Pass state rather than a buffer: no upload, no index into a
      // table that can be renumbered, and nothing to go stale.
      struct ChartScales {
        x: ScaleParam,
        y: ScaleParam,
        // The chart's entrance, written per pass from its entrance clock:
        // x = how far a growing mark has grown, y = a growing mark's opacity,
        // z = a fading mark's opacity. All 1 once the chart has entered.
        entrance: vec4<f32>,
        // A placement dispatch's rows: x = how many, y = the first. Zero in a
        // render pass, which does not read them.
        rows: vec4<u32>,
      };
      var<immediate> chartScales: ChartScales;

      // Selection dimming: a mark's activity mapped to an opacity, with
      // inactive categories at DEFAULT_INACTIVE_OPACITY. selectionOpacity in
      // ActivityTable.ts is its CPU twin, for band labels and legend entries,
      // and both read the same constant so they cannot drift apart.
      const SELECTION_DIM_STRENGTH: f32 = ${(1 - DEFAULT_INACTIVE_OPACITY).toFixed(6)};
      fn selectionDim(activity: f32) -> f32 {
        return 1.0 - SELECTION_DIM_STRENGTH * (1.0 - activity);
      }

      // A mark's activities combined: colour, and band for marks on band axes.
      // The least active wins rather than the product, so a bar whose colour
      // and band are the same field fades on the same curve as its label
      // instead of twice as fast. At rest every activity is 0 or 1, where the
      // two agree.
      fn markActivity(color: f32, bandX: f32, bandY: f32) -> f32 {
        return min(color, min(bandX, bandY));
      }

      // The ONE place that says where a chart's scales come from. Every
      // consumer reads through these — scaleX/scaleY, the bandwidth helpers,
      // and mark code that needs the raw params. A mark with scales of its own
      // (parallel coordinates) passes them to the ...From functions directly.
      fn chartScaleX() -> ScaleParam {
        return chartScales.x;
      }

      fn chartScaleY() -> ScaleParam {
        return chartScales.y;
      }
    `;

		return `${structDef}\n${chartScaleDeclaration}`;
	}

	/**
	 * The chart's entrance, for marks to apply in the vertex stage.
	 *
	 * A mark either GROWS along one axis (bars, histograms and areas, from the
	 * value 0 on their measure axis) or FADES (everything else). Which one is
	 * the mark's to say, as `axis`: 0 fades, 1 grows along x, 2 along y. The
	 * chart's mode is already folded into the immediates, so a chart set to
	 * fade hands a growing mark g = 1 and its opacity instead.
	 *
	 * The base a mark grows from is where 0 sits on screen, clamped to the plot:
	 * a domain that leaves 0 out grows from the edge, which is where its bars
	 * visibly start anyway. A log axis has no 0 and grows from its low edge.
	 * Decided per scale type here, so no shader evaluates log(0).
	 */
	_buildEntranceHelpers(scaleTypes: { x: string; y: string }): string {
		const base = (axis: 'X' | 'Y', type: string) => {
			const a = axis.toLowerCase();
			const lo = `frameUniforms.rangeMin.${a}`;
			const hi = `frameUniforms.rangeMax.${a}`;
			if (type === 'band' || type === 'point') return '0.0';
			// Screen y runs downward: the low edge of a y axis is rangeMax.
			if (type === 'log') return axis === 'X' ? lo : hi;
			return `clamp(${_scaleFunctionName(type, axis)}From(0.0, chartScale${axis}()), ${lo}, ${hi})`;
		};
		return `
    // ===== ENTRANCE =====
    fn entranceBaseX() -> f32 {
      return ${base('X', scaleTypes.x)};
    }
    fn entranceBaseY() -> f32 {
      return ${base('Y', scaleTypes.y)};
    }
    // A screen position as it is during the entrance: pulled toward the base
    // on the growing axis, untouched otherwise.
    fn entrancePosition(p: vec2<f32>, axis: u32) -> vec2<f32> {
      let g = chartScales.entrance.x;
      if (axis == 1u) {
        return vec2<f32>(mix(entranceBaseX(), p.x, g), p.y);
      }
      if (axis == 2u) {
        return vec2<f32>(p.x, mix(entranceBaseY(), p.y, g));
      }
      return p;
    }
    fn entranceAlpha(axis: u32) -> f32 {
      return select(chartScales.entrance.z, chartScales.entrance.y, axis != 0u);
    }
    `;
	}

	/**
	 * `bandActivityX(value, group)` and `bandActivityY(value, group)`: how
	 * selected a band or point axis's category is in the mark's filter group,
	 * 0..1, for selection dimming.
	 *
	 * Emitted for every shader, so a renderer can call both without knowing its
	 * scale types: an axis that is not band or point returns 1.0. On a band or
	 * point axis the value is an identity id and the chart's scale carries its
	 * block base in p4, as for the slot lookup. A missing category (-1) or a NaN
	 * is fully active, checked before the cast, since u32() of a negative or NaN
	 * float is indeterminate in WGSL.
	 */
	_buildBandActivityHelpers(scaleTypes: { x: string; y: string }): string {
		const helper = (axis: 'X' | 'Y', type: string) => {
			if (type !== 'band' && type !== 'point') {
				return `fn bandActivity${axis}(value: f32, group: u32) -> f32 {
      return 1.0;
    }
    fn bandFreeActivity${axis}(group: u32) -> f32 {
      return 1.0;
    }`;
			}
			return `fn bandActivity${axis}(value: f32, group: u32) -> f32 {
      if (value < 0.0 || ${isNanExpr('value')}) {
        return 1.0;
      }
      return identityActivity(u32(chartScale${axis}().p4), group, u32(value));
    }
    fn bandFreeActivity${axis}(group: u32) -> f32 {
      return identityFreeActivity(u32(chartScale${axis}().p4), group);
    }`;
		};
		return `
    // ===== BAND SELECTION ACTIVITY =====
    ${helper('X', scaleTypes.x)}

    ${helper('Y', scaleTypes.y)}
    `;
	}

	/**
	 * The shared slot table, and the lookup into it.
	 *
	 * Emitted ALWAYS, not only for band axes. It started band-only because band
	 * axes were the only channel carrying identity ids; ordinal colour carries
	 * them too now, and resolves in the FRAGMENT stage, so the declaration has
	 * to be present even in a shader with no band scale at all.
	 *
	 * One read-only storage binding, visible to both stages, written by the
	 * resolve pass whenever the tables or a t moved.
	 *
	 * Each scale's block is [count, slot0, slot1, ...] — the layout
	 * identity-slot-packing.ts owns. The count is what makes
	 * the lookup safe: ids and the slot table can disagree for a moment while a
	 * dim appends, and without a per-scale bound an id past this scale's end
	 * reads the NEXT scale's slots — a plausible wrong answer rather than a
	 * visible failure. Index 0 is a permanent zero-length block, which is where
	 * a scale that did not fit in the buffer points.
	 */
	_buildSlotTableHelpers(): string {
		return `
    // ===== SHARED SLOT TABLE (identity id -> display slot) =====
    //
    // ONE buffer, already resolved. A compute pass wrote
    // \`mix(from[i], to[i], t)\` for every float of the packed table before this
    // render pass was encoded, so the render stages do no interpolation and
    // never see the second table at all. That is what makes animating cost
    // this stage's binding budget nothing.
    //
    @group(2) @binding(5) var<storage, read> identitySlots: array<f32>;

    fn identitySlotAt(i: u32) -> f32 {
      return identitySlots[i];
    }

    fn identitySlot(base: u32, id: u32) -> f32 {
      // Block layout: [count, actRef, n, slot0, slot1, ...]. The count is what
      // makes a block self-describing, so an id past this scale's end is
      // discarded instead of reading into the next scale's slots. It survives
      // the resolve exactly because it holds the same value in both halves, and
      // the kernel returns equal ends as they are — u32() truncates, so an
      // inexact mix would drop the last id.
      let count = u32(identitySlots[base]);
      if (id >= count) {
        return -1.0;
      }
      // No sentinel case, deliberately. An id that is not displayed holds -1 in
      // both halves, so the resolve wrote -1 without a branch; one that is
      // leaving holds a real slot in both, which is what lets it travel. The
      // scale normalises that before packing, so nothing here re-derives it.
      return identitySlots[base + 3u + id];
    }

    fn identityActivity(base: u32, group: u32, id: u32) -> f32 {
      // How selected this id is in the mark's filter group, 1 active and 0
      // inactive, already resolved at that group's selection clock. The scale
      // block's header points at its field's activity block (actRef) and says
      // how many ids it covers (n); the block holds one run of n per group.
      // Header first, so this is two dependent reads. Past n, or in the empty
      // block where n is 0, an id is fully active.
      //
      // NO_GROUP (a mark whose selectionResponse is 'filter') is fully active,
      // checked before anything is read, so it never becomes an offset.
      if (group == ${NO_GROUP}u) {
        return 1.0;
      }
      let actRef = u32(identitySlots[base + 1u]);
      let n = u32(identitySlots[base + 2u]);
      if (id >= n) {
        return 1.0;
      }
      return identitySlots[actRef + n * group + id];
    }

    fn identityFreeActivity(base: u32, group: u32) -> f32 {
      // The last slot of the group's run, past every id: 1 while the group
      // selects nothing on the field, 0 while it selects anything, at the
      // selection clock (FieldActivity's FREE SLOT). 1 without a block.
      if (group == ${NO_GROUP}u) {
        return 1.0;
      }
      let actRef = u32(identitySlots[base + 1u]);
      let n = u32(identitySlots[base + 2u]);
      if (n == 0u) {
        return 1.0;
      }
      return identitySlots[actRef + n * group + n - 1u];
    }
    `;
	}

	_buildBandHelpers(scaleTypes: { x: string; y: string }): string {
		const needsBandHelpers = scaleTypes.x === 'band' || scaleTypes.y === 'band';

		if (!needsBandHelpers) {
			return '';
		}

		return `
    // ===== BAND SCALE HELPERS =====

    // THE band layout, and the only place the step expression lives. Every other
    // consumer goes through here: getBandwidth{X,Y} below, and scaleBand via the
    // offset. Its CPU twin is BandScaleState's #step, which the axis, the
    // tooltip and hit-testing share and which is asserted against d3's own
    // scaleBand — that pair is what keeps labels on their bars.
    //
    // Takes the DISPLAY SLOT, not the identity id. The two are separate:
    // the id is stable and comes from the dim, the slot says where that id
    // currently sits and changes on every reorder. scaleBand resolves one to
    // the other through identitySlots before calling this.
    fn computeBandLayout(
      slot: f32,
      categoryCount: f32,
      paddingInner: f32,
      paddingOuter: f32,
      rangeMin: f32,
      rangeMax: f32
    ) -> vec2<f32> {
      // Returns (offset from rangeMin, bandwidth)
      // Ranges are always normalized: rangeMin < rangeMax
      let rangeSize = rangeMax - rangeMin;
      let n = categoryCount;

      let step = rangeSize / max(1.0, n - paddingInner + paddingOuter * 2.0);
      let bandwidth = step * (1.0 - paddingInner);
      let offset = paddingOuter * step + slot * step;

      return vec2<f32>(offset, bandwidth);
    }
    
    // Bandwidth does not depend on the slot, so both of these are the layout at
    // slot 0 and take its second component. Spelled out separately until one of
    // the three copies of the step expression grew a padding term the others did
    // not — the same way align came to move the d3 scale and nothing else.
    // There is one formula here now, and a test asserts it appears once.
    fn getBandwidthX() -> f32 {
      let scale = chartScaleX();
      return computeBandLayout(
        0.0,
        scale.p1,
        scale.p2,
        scale.p3,
        frameUniforms.rangeMin.x,
        frameUniforms.rangeMax.x
      ).y;
    }

    fn getBandwidthY() -> f32 {
      let scale = chartScaleY();
      return computeBandLayout(
        0.0,
        scale.p1,
        scale.p2,
        scale.p3,
        frameUniforms.rangeMin.y,
        frameUniforms.rangeMax.y
      ).y;
    }
  `;
	}

	/**
	 * Process mark shader using declarative renderer definition.
	 * This is the new composable system that replaces scale-specific logic generation.
	 *
	 * @param {string} markShaderCode - Shader template with placeholders
	 * @param {object} scaleTypes - { x: 'linear'|'band'|etc, y: 'linear'|'band'|etc }
	 * @param {object} rendererDefinition - Declarative definition from renderer
	 * @param {object} rendererDefinition.x - X axis config { concept, channels }
	 * @param {object} rendererDefinition.y - Y axis config { concept, channels }
	 * @param {object} rendererDefinition.placeholders - { x: '{{X_...}}', y: '{{Y_...}}' }
	 * @returns {string} Processed shader code with placeholders replaced
	 * @private
	 */
	_processMarkShader(
		markShaderCode: string,
		scaleTypes: { x: string; y: string },
		rendererDefinition: RendererDefinition
	): string {
		let processedCode = markShaderCode;

		for (const axis of ['x', 'y']) {
			const axisDef = rendererDefinition[axis];
			if (!axisDef) continue;

			const concept = axisDef.concept;
			const scaleType = scaleTypes[axis];
			const availableChannels = axisDef.channels;
			const placeholder = rendererDefinition.placeholders?.[axis];

			if (!placeholder) {
				// No placeholder defined - this is valid for renderers that handle
				// scaling manually (e.g., Lines uses projectToPixels directly)
				continue;
			}

			// Look up the generator from the semantic logic map
			const logicDef = SEMANTIC_LOGIC_MAP[concept]?.[scaleType];

			if (!logicDef) {
				console.warn(
					`No logic generator found for concept: '${concept}', scale: '${scaleType}'. ` +
						`Available concepts: ${Object.keys(SEMANTIC_LOGIC_MAP).join(', ')}`
				);
				continue;
			}

			// Select channels based on what the generator needs
			const channelsToUse = availableChannels.slice(0, logicDef.inputs);

			if (channelsToUse.length < logicDef.inputs) {
				console.error(
					`Insufficient channels for ${axis} axis: need ${logicDef.inputs}, ` +
						`got ${channelsToUse.length} (${availableChannels.join(', ')})`
				);
				continue;
			}

			// Generate the WGSL snippet
			const snippet = logicDef.generate(axis, ...channelsToUse);

			// Replace placeholder in shader code
			processedCode = processedCode.replace(placeholder, snippet);
		}

		return processedCode;
	}

	/**
	 * Build scale function implementations
	 * Only generates the implementations needed for this scale combination
	 * @private
	 */
	_buildImplementations(
		scaleTypes: { x: string; y: string },
		xFragment: ScaleFragment,
		yFragment: ScaleFragment
	): string {
		const implementations = [];

		// Generate X axis implementation
		const xImpl = SCALE_FRAGMENTS[scaleTypes.x].implementation('X', 'x');
		implementations.push(xImpl);

		// Generate Y axis implementation (only if different from X)
		// This prevents duplicate function definitions
		if (scaleTypes.y !== scaleTypes.x) {
			const yImpl = SCALE_FRAGMENTS[scaleTypes.y].implementation('Y', 'y');
			implementations.push(yImpl);
		} else {
			// Same scale type for both axes, but need Y version
			const yImpl = SCALE_FRAGMENTS[scaleTypes.y].implementation('Y', 'y');
			implementations.push(yImpl);
		}

		return implementations.join('\n');
	}

	/**
	 * Build convenience scale functions (scaleX, scaleY)
	 * Directly calls the correct scale type function - no runtime branching!
	 * Conditionally generates only the functions needed by the renderer definition.
	 * @private
	 */
	_buildScaleFunctions(
		scaleTypes: { x: string; y: string },
		xFragment: ScaleFragment,
		yFragment: ScaleFragment,
		rendererDefinition: RendererDefinition
	): string {
		const functions = [];

		// Only generate scaleX if the renderer uses X axis
		if (rendererDefinition?.x) {
			const xFunctionName = _scaleFunctionName(scaleTypes.x, 'X');
			functions.push(`
      fn scaleX(value: f32) -> f32 {
        return ${xFunctionName}From(value, chartScaleX());
      }`);
		}

		// Only generate scaleY if the renderer uses Y axis
		if (rendererDefinition?.y) {
			const yFunctionName = _scaleFunctionName(scaleTypes.y, 'Y');
			functions.push(`
      fn scaleY(value: f32) -> f32 {
        return ${yFunctionName}From(value, chartScaleY());
      }`);
		}

		// Fallback: if no renderer definition, generate both (backward compatibility)
		if (functions.length === 0) {
			const xFunctionName = _scaleFunctionName(scaleTypes.x, 'X');
			const yFunctionName = _scaleFunctionName(scaleTypes.y, 'Y');
			functions.push(`
      fn scaleX(value: f32) -> f32 {
        return ${xFunctionName}From(value, chartScaleX());
      }
      fn scaleY(value: f32) -> f32 {
        return ${yFunctionName}From(value, chartScaleY());
      }`);
		}

		return `// Convenience functions - specialized at compile time${functions.join('\n')}`;
	}

	/**
	 * Build projection helper functions for connected topology marks (lines, areas).
	 * These helpers work in screen-space pixels for proper geometry expansion.
	 * @param {Object} rendererDefinition - Renderer definition to check if helpers are needed
	 * @private
	 */
	_buildProjectHelpers(rendererDefinition: RendererDefinition): string {
		// Only include if both X and Y axes are defined (connected marks need both)
		if (!rendererDefinition?.x || !rendererDefinition?.y) {
			return '';
		}

		return `
      // ===== PROJECTION HELPERS (for connected topology) =====

      // Project raw data values to screen pixels using axis scales
      fn projectToPixels(val: vec2<f32>) -> vec2<f32> {
        return vec2<f32>(scaleX(val.x), scaleY(val.y));
      }

      // Convert screen pixels to clip space for vertex output
      // WebGPU clip space: X [-1, 1] left-to-right, Y [-1, 1] bottom-to-top
      fn pixelsToClip(pixels: vec2<f32>) -> vec4<f32> {
        let ndc = (pixels / frameUniforms.resolution) * 2.0 - 1.0;
        // Flip Y: screen Y increases downward, clip Y increases upward
        return vec4<f32>(ndc.x, -ndc.y, 0.0, 1.0);
      }
    `;
	}

	/**
	 * Build buffer layout specifications for GPUCoordinator
	 * @private
	 */
	_buildBufferLayouts(
		scaleTypes: { x: string; y: string },
		xFragment: ScaleFragment,
		yFragment: ScaleFragment
	): Record<string, BufferLayout & { type: string }> {
		const layouts = {
			x: {
				type: scaleTypes.x,
				...xFragment.bufferLayout
			},
			y: {
				type: scaleTypes.y,
				...yFragment.bufferLayout
			}
		};

		return layouts;
	}

	/**
	 * Validate that scale types are supported
	 * @private
	 */
	_validateScaleTypes(scaleTypes: { x: string; y: string }): void {
		const supportedTypes = Object.keys(SCALE_FRAGMENTS);

		if (!supportedTypes.includes(scaleTypes.x)) {
			throw new Error(
				`Unsupported X scale type: ${scaleTypes.x}. Supported: ${supportedTypes.join(', ')}`
			);
		}

		if (!supportedTypes.includes(scaleTypes.y)) {
			throw new Error(
				`Unsupported Y scale type: ${scaleTypes.y}. Supported: ${supportedTypes.join(', ')}`
			);
		}
	}

	/**
	 * Get supported scale types
	 */
	getSupportedScaleTypes(): string[] {
		return Object.keys(SCALE_FRAGMENTS);
	}

	/**
	 * Clear shader cache (useful for development)
	 */
	clearCache(): void {
		this.shaderCache.clear();
		this.bufferLayoutCache.clear();
	}
}

// Export singleton instance
export const scaleTemplateSystem = new ScaleTemplateSystem();
