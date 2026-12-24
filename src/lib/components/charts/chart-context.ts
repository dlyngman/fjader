import type { ChartConfig } from '$lib/config';
import type { GPUCoordinator } from '$lib/gpu/GPUCoordinator.svelte';
import type { ChartLayout } from '$lib/layout/ChartLayout.svelte';
import type { ChartScales } from '$lib/scales/ChartScales.svelte';
import type { ScaleGeneration } from '$lib/scales/ScaleGeneration.svelte';
import type { ChartContext } from '$lib/types';
import type { ChartHover } from './ChartHover.svelte';
import type { ChartReadout } from './ChartReadout.svelte';
import type { ChartVisibility } from './ChartVisibility.svelte';
import type { DeclarationRegistry } from './declarations.svelte';

/**
 * The members of a chart context that differ between a ChartContainer (the
 * chart's marks) and a ChartCell (one cell of it): the cell has its own D3
 * scales and bandwidths at its own size, its own pointer, and its facet. Each
 * component writes these itself; createChartContext writes the rest.
 */
export type ChartContextOwnKey =
	| 'xScale'
	| 'yScale'
	| 'xBandwidth'
	| 'yBandwidth'
	| 'currentXDataPoint'
	| 'currentYDataPoint'
	| 'currentXScreenPoint'
	| 'currentYScreenPoint'
	| 'pointerInCell'
	| 'fx'
	| 'fxDomain'
	| 'isFaceted'
	| 'facetChartIds'
	| 'facetBandScale'
	| 'tooltipManager'
	| 'binStepMultiplier'
	| 'reroutePress';

export type ChartContextOwn = Pick<ChartContext, ChartContextOwnKey>;

/**
 * What both components hold and a chart context reads. Read through `parts`
 * at every access, as the components' own literals read their locals: a
 * component may pass getters (a cell's props), and `scales` is a function
 * because the container makes its ChartScales after its marks mount.
 */
export interface ChartContextParts {
	readonly layout: ChartLayout;
	scales(): ChartScales | null | undefined;
	readonly chartReadout: ChartReadout | null | undefined;
	readonly chartVisibility: ChartVisibility;
	readonly chartHover: ChartHover;
	readonly scaleGeneration: ScaleGeneration;
	readonly declarationRegistry: DeclarationRegistry;
	readonly chartConfig: ChartConfig;
	readonly gpuCoordinator: GPUCoordinator | null | undefined;
	readonly registerScaleType: ChartContext['registerScaleType'];
	readonly unregisterScaleType: ChartContext['unregisterScaleType'];
	readonly placeExtent: ChartContext['placeExtent'];
	readonly placeColumnExtent: ChartContext['placeColumnExtent'];
	readonly unregisterMark: ChartContext['unregisterMark'];
	readonly suspendMark: ChartContext['suspendMark'];
	readonly resumeMark: ChartContext['resumeMark'];
	readonly setParallelColumns: ChartContext['setParallelColumns'];
}

/**
 * A chart context: the members both components share, written once against
 * `parts`, and `own`, the component's own, copied in by their property
 * descriptors. Never spread `own`: a spread reads each getter once and keeps
 * that value, and the context's members must stay live (a template that reads
 * `xScale` follows the domain through it).
 */
export function createChartContext(parts: ChartContextParts, own: ChartContextOwn): ChartContext {
	const shared: Omit<ChartContext, ChartContextOwnKey> = {
		get width() {
			return parts.layout.width;
		},
		get height() {
			return parts.layout.height;
		},
		get innerWidth() {
			return parts.layout.innerWidth;
		},
		get innerHeight() {
			return parts.layout.innerHeight;
		},
		get margin() {
			return parts.layout.margin;
		},
		get chartId() {
			return parts.layout.chartId;
		},
		get clipPathId() {
			return parts.layout.clipPathId;
		},
		get clipPathUrl() {
			return parts.layout.clipPathUrl;
		},
		get isReady() {
			return parts.layout.isReady;
		},
		get innerTransform() {
			return parts.layout.innerTransform;
		},
		get dimensions() {
			return parts.layout.dimensions;
		},

		updateWidth: (w) => parts.layout.updateWidth(w),
		updateHeight: (h) => parts.layout.updateHeight(h),
		updateMargin: (m) => parts.layout.updateMargin(m),
		toInnerCoordinates: (p) => parts.layout.toInnerCoordinates(p),
		toScreenCoordinates: (p) => parts.layout.toScreenCoordinates(p),
		isWithinInnerBounds: (p) => parts.layout.isWithinInnerBounds(p),
		getActiveAxes: (p) => parts.layout.getActiveAxes(p),
		reset: () => parts.layout.reset(),
		getDebugInfo: () => parts.layout.getDebugInfo(),

		get xLabel() {
			return parts.scales()?.xLabel;
		},
		get yLabel() {
			return parts.scales()?.yLabel;
		},
		get xTitle() {
			return parts.scales()?.xTitle ?? null;
		},
		get yTitle() {
			return parts.scales()?.yTitle ?? null;
		},
		get xColumnName() {
			return parts.scales()?.xColumnName ?? null;
		},
		get yColumnName() {
			return parts.scales()?.yColumnName ?? null;
		},

		get readout() {
			return parts.chartReadout;
		},
		get spreadScales() {
			return parts.scales()?.spreadScales ?? null;
		},
		get xScaleState() {
			return parts.scales()?.xScaleState;
		},
		get scaleGeneration() {
			return parts.scaleGeneration.value;
		},
		axisWithoutMarks: (axis) => parts.scales()?.axisWithoutMarks(axis) ?? false,
		get visible() {
			return parts.chartVisibility.visible;
		},
		shownElsewhere: (scale) => parts.chartVisibility.shownElsewhere(scale),
		get hovered() {
			return parts.chartHover.hovered;
		},
		get gesturing() {
			return parts.chartHover.gesturing;
		},
		get yScaleState() {
			return parts.scales()?.yScaleState;
		},
		get scaleTypes() {
			return parts.scales()?.scaleTypes;
		},
		get scalesReady() {
			return parts.scales()?.scalesReady;
		},
		get active() {
			return parts.scales()?.active;
		},

		registerScaleType: parts.registerScaleType,
		unregisterScaleType: parts.unregisterScaleType,
		placeExtent: parts.placeExtent,
		placeColumnExtent: parts.placeColumnExtent,
		unregisterMark: parts.unregisterMark,
		suspendMark: parts.suspendMark,
		resumeMark: parts.resumeMark,

		// Not queued, unlike registerScaleType: a facet pass-through mark that sets
		// columns before the scales exist loses them (no page facets parallel coordinates).
		setParallelColumns: parts.setParallelColumns,
		reorderParallelAxis: (from, to) => parts.scales()?.reorderParallelAxis(from, to),
		get parallelReorderState() {
			return {
				dataIdx: parts.scales()?.reorderDataIdx ?? null,
				currentX: parts.scales()?.reorderCurrentX ?? null
			};
		},
		get animatedAxisXPositions() {
			return parts.scales()?.animatedAxisXPositions ?? [];
		},
		axisFormat: (axis) => parts.declarationRegistry.axisFormat(axis),

		get parallelScales() {
			return parts.scales()?.parallelScales ?? null;
		},

		adjustBinMultiplier: (delta: number) => parts.scales()?.adjustBinMultiplier(delta) ?? false,
		setBinStepMultiplier: (value: number) => parts.scales()?.setBinStepMultiplier(value),

		config: parts.chartConfig,
		gpuCoordinator: parts.gpuCoordinator,

		onChartClick: null,
		onInteractorPointerDown: null,
		onInteractorPointerMove: null,
		onInteractorPointerUp: null,
		onInteractorDragEnd: null,
		activators: new Set()
	};
	return Object.defineProperties(shared, Object.getOwnPropertyDescriptors(own)) as ChartContext;
}
