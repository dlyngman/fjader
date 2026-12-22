import { ATLAS_WGSL } from '$lib/gpu/text/atlas-bindings';
import { SUB_BAND_WGSL } from '$lib/gpu/sub-band';
import { LABEL_ROW_HEIGHT } from '../axes/group-row';

/** What an axis layer binds: its ticks and its constants. */
export const AXIS_BINDINGS = { TICKS: 0, CONSTANTS: 1 };

/** Between a period's label and the next one, and the px over which one without room fades. */
const PERIOD_GAP = 8;
const PERIOD_FADE = 8;

/**
 * A period's label, in a time axis's second row, centred under the tick at the
 * period's start as that tick's own label is. One that began before the plot is
 * centred on the plot's left edge, as on a tick there, until the next label
 * pushes it out; it is cut off where it stood. From the two ends, so a pan
 * writes nothing. One with no room before the next label fades out: asked of
 * the period's whole width, so a narrow one is not taken for one being pushed.
 */
const PERIOD = `
      if (i > 2u * n) {
        let j = i - (2u * n + 1u);
        if (j >= axisConstants.periodCount) { return nothing(); }
        let period = ticks[n + j];
        if (period.z < 0.0) { return nothing(); }
        let fractions = vec2<f32>(frameUniforms.rangeMin.x) +
          period.xy * (frameUniforms.rangeMax.x - frameUniforms.rangeMin.x);
        let ends = select(
          vec2<f32>(scaleX(period.x), scaleX(period.y)), fractions, axisConstants.plotSpace != 0u);
        if (ends.y <= 0.0 || ends.x > plotW + 0.5) { return nothing(); }
        let width = textAtlasEntries.rects[u32(period.z)].z;
        // The next label's width: the last period, past the view, has its own.
        let next = ticks[n + min(j + 1u, axisConstants.periodCount - 1u)];
        let nextWidth = textAtlasEntries.rects[u32(max(next.z, 0.0))].z;
        // From this label's middle to the next one's, at the least.
        let apart = (width + nextWidth) * 0.5 + ${PERIOD_GAP.toFixed(1)} * dpr;
        let middle = select(min(0.0, ends.y - apart), ends.x, ends.x >= 0.0);
        let room = ends.y - ends.x - apart;
        let fade = clamp(room / (${PERIOD_FADE.toFixed(1)} * dpr) + 1.0, 0.0, 1.0);
        let top = plotH + (axisConstants.labelGap + ${LABEL_ROW_HEIGHT.toFixed(1)}) * dpr;
        return cutTextQuad(
          period.z, vec2<f32>(middle - width * 0.5, top), corner, period.w * fade, -width * 0.5);
      }`;

/**
 * The WGSL that draws one axis (AxisRenderer), for the scale templates to
 * complete: one source for every scale type, recompiled when the axis's changes.
 */
export function axisShader(axis: 'x' | 'y'): string {
	// Where a tick sits along the plot, in plot pixels, as GridLine places a line.
	const along =
		axis === 'x'
			? `
      let x = t.x;
      {{X_AXIS_LOGIC}}
      let plotPos = frameUniforms.rangeMin.x + x * (frameUniforms.rangeMax.x - frameUniforms.rangeMin.x);
      var at = select(scaledX, plotPos, axisConstants.plotSpace != 0u);`
			: `
      let y = t.x;
      {{Y_AXIS_LOGIC}}
      let plotPos = frameUniforms.rangeMax.y - y * (frameUniforms.rangeMax.y - frameUniforms.rangeMin.y);
      var at = select(scaledY, plotPos, axisConstants.plotSpace != 0u);`;

	return `
    ${ATLAS_WGSL}
    ${SUB_BAND_WGSL}

    struct AxisConstants {
      color: vec4<f32>,
      tickCount: u32,
      plotSpace: u32,      // 1: positions are plot fractions (a crossfade)
      titleSlot: f32,      // -1: no title
      titleMode: u32,      // bottom: 0 centre, 1 start, 2 end; left: 3 beside, 4 above
      tickLength: f32,     // CSS pixels
      labelGap: f32,
      titleOffset: f32,
      lineWidth: f32,
      layerAlpha: f32,     // presence/handoff fade (BaseGPURenderer.fadeLayerTo)
      subBandCount: f32,   // sub-bands a band, where ticks name them
      outerShift: f32,     // CSS pixels: the axis's own labels, past those
      periodCount: u32,    // the time axis's second row, after the ticks
    };
    @group(1) @binding(${AXIS_BINDINGS.CONSTANTS}) var<uniform> axisConstants: AxisConstants;
    // Per tick: x = position, y = opacity, z = label slot, w = the sub-band it
    // names (-1: a tick of the axis).
    // Then per period (periodCount): x = start, y = end, z = label slot, w = opacity.
    @group(1) @binding(${AXIS_BINDINGS.TICKS}) var<storage, read> ticks: array<vec4<f32>>;

    struct VertexOutput {
      @builtin(position) position: vec4<f32>,
      @location(0) uv: vec2<f32>,
      @location(1) alpha: f32,
      @location(2) @interpolate(flat) isText: u32,
    };

    fn nothing() -> VertexOutput {
      var out: VertexOutput;
      out.position = vec4<f32>(0.0, 0.0, 0.0, 0.0);
      return out;
    }

    /** A text quad from atlas entry \`slot\` with its top left at \`origin\` (plot px), or nothing. */
    fn textQuad(slot: f32, origin: vec2<f32>, corner: vec2<f32>, alpha: f32, rotated: bool) -> VertexOutput {
      if (slot < 0.0) { return nothing(); }
      let rect = textAtlasEntries.rects[u32(slot)];
      if (rect.z <= 0.0 || rect.w <= 0.0) { return nothing(); }
      let size = rect.zw;
      // On the canvas, whole device pixels: rounded after the plot's offset,
      // so a texel lands on a pixel (rounding in plot pixels and then adding
      // a fractional offset left labels between pixels, blurred).
      var p: vec2<f32>;
      if (rotated) {
        // Read bottom to top: the text's x runs up the screen. origin is the
        // rotated box's centre; a whole-pixel corner keeps the rotated texels
        // on pixels too.
        let local = (corner - 0.5) * size;
        let centre = round(plotToCell(origin) - vec2<f32>(size.y, size.x) * 0.5) + vec2<f32>(size.y, size.x) * 0.5;
        p = centre + vec2<f32>(local.y, -local.x);
      } else {
        p = round(plotToCell(origin)) + corner * size;
      }
      let atlasSize = vec2<f32>(textureDimensions(textAtlas));
      var out: VertexOutput;
      out.position = cellToClip(p);
      out.uv = (rect.xy + corner * size) / atlasSize;
      out.alpha = alpha;
      out.isText = 1u;
      return out;
    }

    /** textQuad, cut off left of \`edge\` (plot px). */
    fn cutTextQuad(slot: f32, origin: vec2<f32>, corner: vec2<f32>, alpha: f32, edge: f32) -> VertexOutput {
      let size = textAtlasEntries.rects[u32(slot)].zw;
      if (size.x <= 0.0) { return nothing(); }
      let cut = clamp(round(plotToCell(vec2<f32>(edge, 0.0)).x) - round(plotToCell(origin).x), 0.0, size.x);
      return textQuad(slot, origin, vec2<f32>(max(corner.x, cut / size.x), corner.y), alpha, false);
    }

    @vertex
    fn vertexMain(
      @location(0) corner: vec2<f32>,
      @builtin(instance_index) i: u32,
    ) -> VertexOutput {
      let n = axisConstants.tickCount;
      let dpr = frameUniforms.devicePixelRatio;
      let plotW = frameUniforms.resolution.x;
      let plotH = frameUniforms.resolution.y;
      let len = axisConstants.tickLength * dpr;

      if (i == 2u * n) {
        // The title.
        let slot = axisConstants.titleSlot;
        if (slot < 0.0) { return nothing(); }
        let size = textAtlasEntries.rects[u32(max(slot, 0.0))].zw;
        let mode = axisConstants.titleMode;
        let off = axisConstants.titleOffset * dpr;
        if (mode == 3u) {
          return textQuad(slot, vec2<f32>(-off - size.y * 0.5, plotH * 0.5), corner, 1.0, true);
        }
        if (mode == 4u) {
          return textQuad(slot, vec2<f32>(0.0, -off - size.y), corner, 1.0, false);
        }
        let x = select(select(plotW * 0.5 - size.x * 0.5, 0.0, mode == 1u), plotW - size.x, mode == 2u);
        return textQuad(slot, vec2<f32>(x, plotH + off), corner, 1.0, false);
      }
      ${axis === 'x' ? PERIOD : 'if (i >= 2u * n) { return nothing(); }'}

      let t = ticks[i % n];
      ${along}
      // A label of a sub-band stands at its middle, and has no tick mark.
      let inner = t.w >= 0.0;
      if (inner) {
        if (i < n) { return nothing(); }
        let halfBand = getBandwidth${axis.toUpperCase()}() * 0.5;
        let edges = subBandEdges(at - halfBand, at + halfBand, t.w, axisConstants.subBandCount);
        at = (edges.x + edges.y) * 0.5;
      }
      // A tick beyond the plot (a band category off its edge) is not drawn.
      let extent = ${axis === 'x' ? 'plotW' : 'plotH'};
      if (at < -0.5 || at > extent + 0.5) { return nothing(); }

      if (i >= n) {
        // A tick label.
        let slot = t.z;
        if (slot < 0.0) { return nothing(); }
        let size = textAtlasEntries.rects[u32(slot)].zw;
        let gap = (axisConstants.labelGap + select(axisConstants.outerShift, 0.0, inner)) * dpr;
        ${
					axis === 'x'
						? 'let origin = vec2<f32>(at - size.x * 0.5, plotH + gap);'
						: 'let origin = vec2<f32>(-gap - size.x, at - size.y * 0.5);'
				}
        return textQuad(slot, origin, corner, t.y, false);
      }

      // A tick mark waits for its label: a tick entering during a pan would
      // otherwise show its mark a frame or two before the atlas paints its string.
      if (t.z >= 0.0 && textAtlasEntries.rects[u32(t.z)].z <= 0.0) { return nothing(); }

      // A tick mark: a thin quad pointing out of the plot.
      let w = axisConstants.lineWidth * dpr;
      ${
				axis === 'x'
					? 'let p = vec2<f32>(at + (corner.x - 0.5) * w, plotH + corner.y * len);'
					: 'let p = vec2<f32>(-corner.x * len, at + (corner.y - 0.5) * w);'
			}
      var out: VertexOutput;
      out.position = cellToClip(plotToCell(p));
      out.alpha = t.y;
      out.isText = 0u;
      return out;
    }

    @fragment
    fn fragmentMain(input: VertexOutput) -> @location(0) vec4<f32> {
      // Sampled in uniform control flow, used only by text.
      let coverage = textureSample(textAtlas, textAtlasSampler, input.uv).a;
      let a = axisConstants.color.a * axisConstants.layerAlpha * input.alpha * select(1.0, coverage, input.isText == 1u);
      return vec4<f32>(axisConstants.color.rgb * a, a);
    }
  `;
}

/** How an axis places its ticks: positions on its own scale, and no other. */
export function axisDefinition(axis: 'x' | 'y') {
	return axis === 'x'
		? {
				x: { concept: 'position', channels: ['x'] },
				y: null,
				placeholders: { x: '{{X_AXIS_LOGIC}}' }
			}
		: {
				x: null,
				y: { concept: 'position', channels: ['y'] },
				placeholders: { y: '{{Y_AXIS_LOGIC}}' }
			};
}
