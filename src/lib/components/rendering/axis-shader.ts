import { ATLAS_WGSL } from '$lib/gpu/text/atlas-bindings';
import { SUB_BAND_WGSL } from '$lib/gpu/sub-band';
import { LABEL_ROW_HEIGHT } from '../axes/group-row';

/** What an axis layer binds: its ticks and its constants. */
export const AXIS_BINDINGS = { TICKS: 0, CONSTANTS: 1 };

/** The least between two labels of the second row, in CSS px. */
const SECOND_ROW_GAP = 8;

/**
 * A label of the second row, centred: under its tick, or, for a period that
 * began before the plot, on the plot's left edge, as on a tick there; either as
 * near as the canvas lets a whole label be (withinCell). The next label pushes
 * that one out, cut off where it stood; one under a tick with no room before the
 * next is not drawn, as the later says what begins. Asked here, since a pan, a
 * zoom and a resize move them with no tick written.
 */
const SECOND_ROW = `
        if (second) {
          var last = 1.0e9;
          let k = i % n + 1u;
          if (k < n) {
            let next = ticks[k];
            let nextPlot = frameUniforms.rangeMin.x + next.x * (frameUniforms.rangeMax.x - frameUniforms.rangeMin.x);
            let nextAt = select(scaleX(next.x), nextPlot, axisConstants.plotSpace != 0u);
            let nextWidth = textAtlasEntries.rects[u32(max(next.z, 0.0))].z;
            // Where it is drawn: one past the plot is not, and is as far off as it is.
            let nextDrawn = select(nextAt, withinCell(nextAt, nextWidth, 0u), nextAt <= extent + 0.5);
            last = nextDrawn - (size.x + nextWidth) * 0.5 - ${SECOND_ROW_GAP.toFixed(1)} * dpr;
          }
          if (t.w < -2.5) {
            // Its place, and what is left of it cut off: pushed out, it goes past.
            let rest = withinCell(0.0, size.x, 0u);
            at = min(rest, last);
            edge = rest - size.x * 0.5;
          } else if (withinCell(at, size.x, 0u) > last) {
            return nothing();
          }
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
      _pad2: f32,
    };
    @group(1) @binding(${AXIS_BINDINGS.CONSTANTS}) var<uniform> axisConstants: AxisConstants;
    // Per tick: x = position, y = opacity, z = label slot, w = the sub-band it
    // names (-1: a tick of the axis). A label alone, in the second row, has -2
    // under its tick, -3 at the plot's left edge.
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

    /**
     * Where the middle of a label \`size\` long goes for one meant at \`at\`, both
     * along the axis (0: x, 1: y): there, or as near as leaves it whole on the
     * canvas, at the ends of an axis whose margin is under half a label.
     */
    fn withinCell(at: f32, size: f32, axis: u32) -> f32 {
      let least = size * 0.5 - frameUniforms.plotOrigin[axis];
      let most = frameUniforms.cellSize[axis] - frameUniforms.plotOrigin[axis] - size * 0.5;
      return max(least, min(at, most));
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
      if (i >= 2u * n) { return nothing(); }

      let t = ticks[i % n];
      ${along}
      // A label of a sub-band stands at its middle, and has no tick mark.
      let inner = t.w >= 0.0;
      let second = t.w < -1.5;
      if (second && i < n) { return nothing(); }
      if (inner) {
        if (i < n) { return nothing(); }
        let halfBand = getBandwidth${axis.toUpperCase()}() * 0.5;
        let edges = subBandEdges(at - halfBand, at + halfBand, t.w, axisConstants.subBandCount);
        at = (edges.x + edges.y) * 0.5;
      }
      // A tick beyond the plot (a band category off its edge) is not drawn.
      let extent = ${axis === 'x' ? 'plotW' : 'plotH'};
      if (t.w > -2.5 && (at < -0.5 || at > extent + 0.5)) { return nothing(); }

      if (i >= n) {
        // A tick label.
        let slot = t.z;
        if (slot < 0.0) { return nothing(); }
        let size = textAtlasEntries.rects[u32(slot)].zw;
        let shift = select(axisConstants.outerShift, 0.0, inner) + select(0.0, ${LABEL_ROW_HEIGHT.toFixed(1)}, second);
        let gap = (axisConstants.labelGap + shift) * dpr;
        // Cut off left of this, where a label of the second row is pushed out.
        var edge = -1.0e9;
        ${axis === 'x' ? SECOND_ROW : ''}
        ${
					axis === 'x'
						? `// Not a period being pushed out, which SECOND_ROW placed.
        if (t.w > -2.5) { at = withinCell(at, size.x, 0u); }
        let origin = vec2<f32>(at - size.x * 0.5, plotH + gap);`
						: 'let origin = vec2<f32>(-gap - size.x, withinCell(at, size.y, 1u) - size.y * 0.5);'
				}
        return cutTextQuad(slot, origin, corner, t.y, edge);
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
