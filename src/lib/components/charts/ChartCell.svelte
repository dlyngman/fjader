<script lang="ts">
	import type { ScaleGeneration } from '$lib/scales/ScaleGeneration.svelte';
	import type { ChartVisibility } from './ChartVisibility.svelte';
	import { SETTLE_MS, type ChartHover } from './ChartHover.svelte';
	import type { MarkParamSurface } from '$lib/lod/param-types';
	import type { ChartReadout } from './ChartReadout.svelte';
	import ReadoutCell from './ReadoutCell.svelte';
	import { setContext, getContext, onMount } from 'svelte';
	import { DECLARATION_REGISTRY, type DeclarationRegistry } from './declarations.svelte';
	import InCell from './InCell.svelte';
	import type { Snippet } from 'svelte';
	import { ChartLayout } from '$lib/layout/ChartLayout.svelte';
	import type { Margin } from '$lib/types';
	import { WheelInteractionControl } from '$lib/interactors/wheelInteractionControl';
	import { isContextPress } from '$lib/interactors/modifiers';
	import { shiftWheelDelta, wheelPartOf } from '$lib/interactors/wheel';
	import { TooltipManager } from '$lib/interactors/TooltipManager.svelte';
	import type { ChartContext, FieldRef } from '$lib/types';
	import type { QueryEngine } from '$lib/query-engine/QueryEngine';
	import type { ChartScales } from '$lib/scales/ChartScales.svelte';
	import type { ChartConfig } from '$lib/config';
	import type { GPUCoordinator } from '$lib/gpu/GPUCoordinator.svelte';
	import type { BandScaleState } from '$lib/scales/BandScaleState.svelte';
	import type { DimValue } from '$lib/query-engine/categorical-identity';
	import type { D3Scale, Point } from '$lib/types';
	import { LinearScaleState } from '$lib/scales/LinearScaleState.svelte';
	import { isCategoricalScale } from '$lib/scales/scale-categories';
	import { HoverSettle } from './hover-settle';
	import Tooltip from '$lib/interactors/Tooltip.svelte';
	import HoverIndicator from '$lib/interactors/HoverIndicator.svelte';
	import CommandPalette from '$lib/interactors/CommandPalette.svelte';
	import {
		applySuggestion,
		boundSuggestions,
		layerName,
		modesOf,
		suggestionContext
	} from '$lib/interactors/mark-suggestions';
	import { hintAction } from './ChartReadout.svelte';
	import { isCoarserWheel } from '$lib/lod/bin-multiplier';
	import WebGPUCanvas from '$lib/components/rendering/WebGPUCanvas.svelte';

	interface FacetingProps {
		/** A column name or a fixed SQL expression. See ChartContainer's fx prop. */
		fx: FieldRef | null;
		fxDomain?: DimValue[] | null;
		isFaceted: boolean;
		facetChartIds: string[];
		facetBandScale: BandScaleState | null;
	}

	interface WheelInteractionConfig {
		dwellTimeMs?: number;
		momentumThreshold?: number;
		enabled?: boolean;
	}

	interface Props {
		cellChartId: string;
		facetIndex?: number | null;
		facetLabel?: string | null;
		/** Px added to the top margin, for a facet label and a y title on top (ChartContainer). */
		extraTop?: number;
		margin?: Margin;
		height?: number;
		clipPadding?: number;
		scales: ChartScales;
		/**
		 * The container's scale registration, which queues until its ChartScales
		 * exists: `scales` is still null when this cell's marks first mount.
		 */
		registerScaleType: ChartContext['registerScaleType'];
		unregisterScaleType: ChartContext['unregisterScaleType'];
		/** The container's: what the chart's marks contributed is owned there (MarkContributions). */
		placeExtent: ChartContext['placeExtent'];
		placeColumnExtent: ChartContext['placeColumnExtent'];
		unregisterMark: ChartContext['unregisterMark'];
		suspendMark?: ChartContext['suspendMark'];
		resumeMark?: ChartContext['resumeMark'];
		setParallelColumns: ChartContext['setParallelColumns'];
		/** The chart's scale replacements; owned by the container, which outlives its ChartScales. */
		scaleGeneration: ScaleGeneration;
		/** Whether any of the chart's cells is on screen; this cell reports into it. */
		chartVisibility: ChartVisibility;
		/** Whether the pointer is over any of the chart's cells; this cell reports into it. */
		chartHover: ChartHover;
		/** What a gesture just did, said for a moment in the margins; this cell draws its own. */
		chartReadout?: ChartReadout | null;
		chartConfig: ChartConfig;
		facetingProps?: FacetingProps;
		gpuCoordinator: GPUCoordinator;
		wheelInteraction?: WheelInteractionConfig;
		/** The chart's canvas, with its components (unfaceted); a facet cell makes its own. */
		canvas?: Snippet | null;
		/**
		 * What the chart says over its plot area when nothing of it can draw
		 * (ChartContainer's problem panel). Laid over the plot by this cell,
		 * which is what knows where its plot is.
		 */
		plotProblem?: Snippet | null;
	}

	let {
		cellChartId,
		facetIndex = null,
		facetLabel = null,
		extraTop = 0,
		margin = { top: 30, right: 50, bottom: 35, left: 75 },
		height = 250,
		clipPadding = 0,
		scales,
		registerScaleType,
		unregisterScaleType,
		placeExtent,
		placeColumnExtent,
		unregisterMark,
		suspendMark = undefined,
		resumeMark = undefined,
		setParallelColumns,
		scaleGeneration,
		chartVisibility,
		chartHover,
		chartReadout = null,
		chartConfig,
		facetingProps = {
			fx: null,
			fxDomain: null,
			isFaceted: false,
			facetChartIds: [],
			facetBandScale: null
		},
		gpuCoordinator,
		wheelInteraction = { dwellTimeMs: 250, momentumThreshold: 150, enabled: true },
		canvas = undefined,
		plotProblem = undefined
	}: Props = $props();

	const queryEngine = getContext<QueryEngine>('query-engine');

	// --- Layout ---
	const layout = new ChartLayout({ margin, height, clipPadding });
	layout.chartId = cellChartId;

	// Track container dimensions
	let containerWidth = $state(0);
	let containerHeight = $state(0);

	// Store inner screen coordinates directly from pointer events.
	// Avoids the screen→data→screen round-trip for crosshair/MarginLabel positioning,
	// which can desync when the animation loop advances the scale domain between
	// the event handler (inversion) and the Svelte render pass (forward mapping).
	let currentInnerX = $state<number | null>(null);
	let currentInnerY = $state<number | null>(null);
	let paletteOpen = $state(false);

	$effect(() => {
		if (containerWidth > 0) layout.updateWidth(containerWidth);
	});
	$effect(() => {
		if (containerHeight > 0) layout.updateHeight(containerHeight);
	});
	// Sync layout margins from chart-level palette overrides
	$effect(() => {
		const cp = chartConfig.chartProps;
		layout.updateMargin({
			top: (cp?.marginTop ?? margin.top) + extraTop,
			right: cp?.marginRight ?? margin.right,
			bottom: cp?.marginBottom ?? margin.bottom,
			left: cp?.marginLeft ?? margin.left
		});
	});

	// --- Cell-local D3 scales (cached via $derived) ---
	// Each cell owns its own D3 scale copies so that vconcat charts sharing
	// the same scale state don't overwrite each other's range via the shared
	// internal scale object. Copies are only created when the scale state
	// identity changes (rare); range/domain updates are in-place (zero-alloc).
	// D3Scale declares only the getters; the copies also set their range.
	type CellScale = D3Scale & { range(range: number[]): unknown; copy(): CellScale };
	let ownXScale: CellScale | null = null;
	let ownXSource: unknown = null;
	let ownYScale: CellScale | null = null;
	let ownYSource: unknown = null;

	const cellXScale = $derived.by((): D3Scale | null => {
		const ss = scales?.xScaleState;
		if (!layout.isReady || !ss) return null;
		ss.domainForReactivity;
		if (ownXSource !== ss) {
			ownXScale = (ss.getBaseScale('x', layout.innerWidth) as CellScale).copy();
			ownXSource = ss;
		}
		ownXScale!.range([0, layout.innerWidth]);
		return ss.updateScaleDomain(ownXScale!) as D3Scale;
	});

	/**
	 * A continuous y grows upward; a band or point y lists its slots from the top,
	 * as the GPU draws them (its base scale already runs that way).
	 */
	const yRange = (scaleType: string): [number, number] =>
		isCategoricalScale(scaleType) ? [0, layout.innerHeight] : [layout.innerHeight, 0];

	const cellYScale = $derived.by((): D3Scale | null => {
		const ss = scales?.yScaleState;
		if (!layout.isReady || !ss) return null;
		ss.domainForReactivity;
		if (ownYSource !== ss) {
			ownYScale = (ss.getBaseScale('y', layout.innerHeight) as CellScale).copy();
			ownYSource = ss;
		}
		ownYScale!.range(yRange(ss.scaleType));
		return ss.updateScaleDomain(ownYScale!) as D3Scale;
	});

	const cellXTargetScale = $derived.by((): D3Scale | null => {
		const ss = scales?.xScaleState;
		if (!layout.isReady || !ss) return null;
		ss.domainForReactivity;
		// Target scales can reuse the same cell-local copy since they read the same state
		if (ownXSource !== ss) {
			ownXScale = (ss.getBaseScale('x', layout.innerWidth) as CellScale).copy();
			ownXSource = ss;
		}
		ownXScale!.range([0, layout.innerWidth]);
		return ss.updateScaleDomain(ownXScale!) as D3Scale;
	});

	const cellYTargetScale = $derived.by((): D3Scale | null => {
		const ss = scales?.yScaleState;
		if (!layout.isReady || !ss) return null;
		ss.domainForReactivity;
		if (ownYSource !== ss) {
			ownYScale = (ss.getBaseScale('y', layout.innerHeight) as CellScale).copy();
			ownYSource = ss;
		}
		ownYScale!.range(yRange(ss.scaleType));
		return ss.updateScaleDomain(ownYScale!) as D3Scale;
	});

	// --- Band scale support (cell-local $derived) ---
	const xBandwidth = $derived.by(() => {
		if (scales?.scaleTypes?.x !== 'band' || !cellXScale || !layout.isReady) return 0;
		return cellXScale?.bandwidth?.() ?? 0;
	});

	const yBandwidth = $derived.by(() => {
		if (scales?.scaleTypes?.y !== 'band' || !cellYScale || !layout.isReady) return 0;
		return cellYScale?.bandwidth?.() ?? 0;
	});

	// --- Tooltip ---
	const isFacetedCell = facetIndex != null;
	let tooltipManager = $state<TooltipManager | null>(null);

	$effect(() => {
		if (!scales || !queryEngine || isFacetedCell) return;

		const scaleProvider = {
			get xScale() {
				return cellXScale;
			},
			get yScale() {
				return cellYScale;
			},
			get xScaleState() {
				return scales.xScaleState;
			},
			get yScaleState() {
				return scales.yScaleState;
			},
			axisFormat: (axis: 'x' | 'y') => declarationRegistry.axisFormat(axis)
		};

		const tm = new TooltipManager(queryEngine, scaleProvider, chartConfig);
		tooltipManager = tm;

		const frameCallback = () => tm.tick();
		gpuCoordinator.addFrameCallback(frameCallback);

		return () => {
			gpuCoordinator.removeFrameCallback(frameCallback);
			tm.destroy();
		};
	});

	// --- Viewport visibility: this cell reports into the chart's ---
	const removeVisibilityCallback = gpuCoordinator.setVisibilityCallback(layout.chartId, (visible) =>
		chartVisibility.set(layout.chartId, visible)
	);
	// The coordinator registers a chart as visible and calls back only on a
	// change, so a chart on screen from the start would never report. The cell
	// reports that start itself: ChartVisibility.shownElsewhere tells this
	// chart from the others by its reported cells, and an unreported one was
	// counted as another chart showing the scale.
	chartVisibility.set(layout.chartId, true);
	onMount(() => () => {
		removeVisibilityCallback();
		chartVisibility.remove(layout.chartId);
		chartHover.set(layout.chartId, false);
		chartHover.pan(layout.chartId, false);
		gpuCoordinator.setPanning(layout.chartId, false);
		gpuCoordinator.clearPointer(layout.chartId);
	});
	onMount(() => () => hoverSettle.leave());

	// --- Scale readiness effect ---
	$effect(() => {
		const xScale = scales?.xScaleState;
		const yScale = scales?.yScaleState;

		if (xScale && yScale && layout.isReady) {
			const xHasDomain =
				xScale.scaleType !== 'band' ? xScale.hasDomain : xScale.effectiveDomain.length > 0;
			const yHasDomain =
				yScale.scaleType !== 'band' ? yScale.hasDomain : yScale.effectiveDomain.length > 0;

			if (!xScale.ready && xHasDomain) {
				xScale.setReady?.();
			}
			if (!yScale.ready && yHasDomain) {
				yScale.setReady?.();
			}

			if (xScale.ready && yScale.ready) {
				gpuCoordinator.invalidateChart(layout.chartId);
			}
		}
	});

	// --- Chart context ---
	const chartContext: ChartContext = {
		// Layout — cell-specific
		get width() {
			return layout.width;
		},
		get height() {
			return layout.height;
		},
		get innerWidth() {
			return layout.innerWidth;
		},
		get innerHeight() {
			return layout.innerHeight;
		},
		get margin() {
			return layout.margin;
		},
		get chartId() {
			return layout.chartId;
		},
		get clipPathId() {
			return layout.clipPathId;
		},
		get clipPathUrl() {
			return layout.clipPathUrl;
		},
		get isReady() {
			return layout.isReady;
		},
		get innerTransform() {
			return layout.innerTransform;
		},
		get dimensions() {
			return layout.dimensions;
		},

		updateWidth: (w) => layout.updateWidth(w),
		updateHeight: (h) => layout.updateHeight(h),
		updateMargin: (m) => layout.updateMargin(m),
		toInnerCoordinates: (p) => layout.toInnerCoordinates(p),
		toScreenCoordinates: (p) => layout.toScreenCoordinates(p),
		isWithinInnerBounds: (p) => layout.isWithinInnerBounds(p),
		getActiveAxes: (p) => layout.getActiveAxes(p),
		reset: () => layout.reset(),
		getDebugInfo: () => layout.getDebugInfo(),

		// D3 scales — cell-local (cached $derived)
		// Read domainForReactivity so template expressions track _version (domain changes).
		// Read layout dimensions so template expressions also track range changes (resize).
		// Without these, $derived returns the same D3 scale reference (mutated in place)
		// and Svelte's === check considers it unchanged, skipping axis tick updates.
		get xScale() {
			scales?.xScaleState?.domainForReactivity;
			layout.innerWidth;
			return cellXScale;
		},
		get yScale() {
			scales?.yScaleState?.domainForReactivity;
			layout.innerHeight;
			return cellYScale;
		},
		get xTargetScale() {
			scales?.xScaleState?.domainForReactivity;
			layout.innerWidth;
			return cellXTargetScale;
		},
		get yTargetScale() {
			scales?.yScaleState?.domainForReactivity;
			layout.innerHeight;
			return cellYTargetScale;
		},

		get xLabel() {
			return scales?.xLabel;
		},
		get yLabel() {
			return scales?.yLabel;
		},
		get xTitle() {
			return scales?.xTitle ?? null;
		},
		get yTitle() {
			return scales?.yTitle ?? null;
		},
		get xColumnName() {
			return scales?.xColumnName ?? null;
		},
		get yColumnName() {
			return scales?.yColumnName ?? null;
		},

		get readout() {
			return chartReadout;
		},

		// Data points — from shared scale state
		get currentXDataPoint() {
			return scales?.xScaleState?.currentDataPoint;
		},
		get currentYDataPoint() {
			return scales?.yScaleState?.currentDataPoint;
		},
		// The hovered cell uses the pointer's own position: projecting the data
		// point back would drift when the animation loop moves the domain between
		// the inversion and this render. A cell sharing the scale but not under the
		// pointer projects the shared data point through its own layout, which is
		// what syncs crosshairs across charts and facet cells.
		get currentXScreenPoint() {
			if (currentInnerX !== null) return currentInnerX;
			const ss = scales?.xScaleState;
			const dp = ss?.currentDataPoint;
			if (!ss || dp === null || dp === undefined) return null;
			ss.domainForReactivity;
			return ss.scaleDataToScreen(dp, layout.innerWidth, false);
		},
		get currentYScreenPoint() {
			if (currentInnerY !== null) return currentInnerY;
			const ss = scales?.yScaleState;
			const dp = ss?.currentDataPoint;
			if (!ss || dp === null || dp === undefined) return null;
			ss.domainForReactivity;
			return ss.scaleDataToScreen(dp, layout.innerHeight, true);
		},
		get pointerInCell() {
			return currentInnerX !== null;
		},

		// Scale states + types — shared
		get xScaleState() {
			return scales?.xScaleState;
		},
		get scaleGeneration() {
			return scaleGeneration.value;
		},
		axisWithoutMarks: (axis) => scales?.axisWithoutMarks(axis) ?? false,
		get visible() {
			return chartVisibility.visible;
		},
		shownElsewhere: (scale) => chartVisibility.shownElsewhere(scale),
		get hovered() {
			return chartHover.hovered;
		},
		get gesturing() {
			return chartHover.gesturing;
		},
		get yScaleState() {
			return scales?.yScaleState;
		},
		get scaleTypes() {
			return scales?.scaleTypes;
		},
		get scalesReady() {
			return scales?.scalesReady;
		},
		get active() {
			return scales?.active;
		},

		// Band support — cell-local $derived
		get xBandwidth() {
			return xBandwidth;
		},
		get yBandwidth() {
			return yBandwidth;
		},

		// Scale registration — the container's, which queues until ChartScales exists
		registerScaleType,
		unregisterScaleType,
		placeExtent,
		placeColumnExtent,
		unregisterMark,
		suspendMark,
		resumeMark,
		setParallelColumns,
		reorderParallelAxis: (from, to) => scales?.reorderParallelAxis(from, to),
		get parallelReorderState() {
			return { dataIdx: scales?.reorderDataIdx ?? null, currentX: scales?.reorderCurrentX ?? null };
		},
		get animatedAxisXPositions() {
			return scales?.animatedAxisXPositions ?? [];
		},
		axisFormat: (axis) => declarationRegistry.axisFormat(axis),
		get parallelScales() {
			return scales?.parallelScales ?? null;
		},
		get binStepMultiplier() {
			return scales?.binStepMultiplier;
		},
		adjustBinMultiplier: (delta: number) => scales?.adjustBinMultiplier(delta) ?? false,
		setBinStepMultiplier: (value: number) => scales?.setBinStepMultiplier(value),

		// Tooltip — cell-local
		get tooltipManager() {
			return tooltipManager;
		},

		// Faceting — from parent
		fx: facetingProps.fx,
		fxDomain: facetingProps.fxDomain ?? null,
		get isFaceted() {
			return facetingProps.isFaceted;
		},
		get facetChartIds() {
			return facetingProps.facetChartIds;
		},
		get facetBandScale() {
			return facetingProps.facetBandScale;
		},

		// Configuration store — from parent ChartContainer
		config: chartConfig,
		gpuCoordinator,

		// Pointer hooks — cell-local (mutable slots set by interactors)
		onChartClick: null,
		onInteractorPointerDown: null,
		onInteractorPointerMove: null,
		onInteractorPointerUp: null,
		onInteractorDragEnd: null,
		reroutePress: () => reroutePress(),
		activators: new Set()
	};

	setContext('chart', chartContext);
	// The chart's declarations: its overlays, drawn in this cell's SVG below.
	const declarationRegistry = getContext<DeclarationRegistry>(DECLARATION_REGISTRY);

	// --- Pointer event handling ---
	const pointerBuffer = { x: 0, y: 0 };
	const wheelControl = new WheelInteractionControl(wheelInteraction);
	// Disable pointerrawupdate inside iframes (e.g. Streamlit). In Chrome iframes,
	// pointerrawupdate fires at hardware rate (~1000Hz) and creates a timing desync:
	// the animation loop can advance the scale domain between the event handler's
	// screen→data inversion and Svelte's render pass that maps data→screen for the
	// crosshair, breaking the round-trip identity and causing a visible offset.
	// pointermove (coalesced to frame boundaries) does not have this issue.
	const isIframe = typeof window !== 'undefined' && window.self !== window.top;
	const hasPointerRawUpdate =
		typeof window !== 'undefined' && 'onpointerrawupdate' in window && !isIframe;

	let svg = $state<SVGSVGElement>();
	let isPanning = $state(false);
	let activePanX = $state(false);
	let activePanY = $state(false);
	let isReordering = $state(false);

	/**
	 * Tell the chart a pan started or stopped (ChartHover), from the handlers
	 * that change it: work for tooltips and clicks waits for its end. Touch
	 * comes through the pointer handlers too.
	 */
	function reportGesture() {
		chartHover.pan(layout.chartId, isPanning);
		// A heavy layer is shown as its image while the chart pans (pan-image.ts).
		gpuCoordinator.setPanning(layout.chartId, isPanning);
	}

	let chartCellEl: HTMLDivElement;
	// SVG offsetX/offsetY is relative to the *target* element, not the listener,
	// so coordinates shift when the pointer crosses the margin ↔ inner boundary.
	// Using clientX/Y minus the SVG's viewport origin avoids this.
	let svgLeft = 0;
	let svgTop = 0;

	function refreshSvgOrigin(): void {
		if (svg) {
			const rect = svg.getBoundingClientRect();
			svgLeft = rect.left;
			svgTop = rect.top;
		}
	}

	// The origin is read on pointer enter, but the chart can move under a pointer
	// already inside it: a scroll that carries on after the pointer arrives (the
	// wheel passes through to the page for a moment, see WheelInteractionControl),
	// a resize, or content above it changing height. Scroll and resize mark it
	// stale; layout shifts fire no event, so it is also re-read every
	// ORIGIN_CHECK_MS while hovered. Re-reading every frame instead cost a forced
	// layout on most frames, for a chart that almost never moves.
	const ORIGIN_CHECK_MS = 250;
	let pointerInside = false;
	let originStale = false;
	let originCheckedAt = 0;
	// Whether the pointer is over the SVG and its last position there, to
	// re-apply the hover when the chart moves under a still pointer. The position
	// is current only while pointerOverSvg holds: moves over the facet label or
	// palette are not tracked.
	let pointerOverSvg = false;
	let lastClientX = 0;
	let lastClientY = 0;

	/**
	 * The element of the SVG at a viewport position, or null outside it. A fresh
	 * hit test on the chart's root (a shadow root, if the host renders into one),
	 * for when an event's target cannot say: during pointer capture it is the
	 * capturing element, and a chart moving under a still pointer fires no event.
	 */
	function svgElementAt(clientX: number, clientY: number): Element | null {
		const root = chartCellEl?.getRootNode() as Document | ShadowRoot | undefined;
		const hit = root?.elementFromPoint?.(clientX, clientY) ?? null;
		return hit && svg?.contains(hit) ? hit : null;
	}

	function markOriginStale(): void {
		originStale = true;
	}

	/** Re-read the origin when stale or due, from the frame callback while hovered. */
	function checkSvgOrigin(): void {
		const now = performance.now();
		if (!originStale && now - originCheckedAt < ORIGIN_CHECK_MS) return;
		originStale = false;
		originCheckedAt = now;

		const left = svgLeft;
		const top = svgTop;
		refreshSvgOrigin();
		if (svgLeft === left && svgTop === top) return;
		// The chart moved under a still pointer: move the crosshair with it. A
		// drag or pan in progress gets its next position from the next move.
		if (!pointerOverSvg || pressPointerId != null) return;
		// Something else may be under the pointer now. Layout was just flushed by
		// the origin read, so the hit test is cheap, and this runs only on a move.
		const overBrush = !!svgElementAt(lastClientX, lastClientY)?.closest('.brush-overlay');
		updateHover(lastClientX - svgLeft, lastClientY - svgTop, overBrush);
	}

	// Its own callback rather than the tooltip's, which faceted cells do not have.
	onMount(() => {
		const originCallback = () => {
			if (pointerInside) checkSvgOrigin();
		};
		gpuCoordinator.addFrameCallback(originCallback);
		return () => gpuCoordinator.removeFrameCallback(originCallback);
	});

	function handleSvgPointerEnter(event: PointerEvent) {
		pointerOverSvg = true;
		lastClientX = event.clientX;
		lastClientY = event.clientY;
	}

	function handleSvgPointerLeave() {
		pointerOverSvg = false;
	}

	function handleChartPointerEnter(event: PointerEvent) {
		chartHover.set(layout.chartId, true);
		activateSources();
		hoverSettle.enter();
		refreshSvgOrigin();
		pointerInside = true;
		originStale = false;
		originCheckedAt = performance.now();
		gpuCoordinator.setChartHovered(layout.chartId);
		wheelControl.handlePointerEnter();
		// Focus so the chart's keys work at once ([ / ] tooltip cycling, j/k
		// choosing, Space panning). Relax the check: focus unless something inside
		// the chart cell already has focus (e.g., palette input). The strict
		// body/null check fails in iframes (Streamlit) where activeElement is the
		// iframe container or a wrapper div. Never from a text field elsewhere on
		// the page: a pointer drifting over the chart must not take what is typed.
		// Through shadow roots for both: a chart in a widget's shadow root sees
		// only the widget's host as document.activeElement.
		const active = deepActiveElement();
		if (!chartCellEl?.contains(active) && !isEditable(active)) {
			chartCellEl?.focus({ preventScroll: true });
		}
	}

	function handleChartPointerLeave() {
		chartHover.set(layout.chartId, false);
		gpuCoordinator.clearPointer(layout.chartId);
		pointerInside = false;
		// A mark chosen for Shift+scroll is chosen while the pointer is here.
		chartConfig.chooseMark(null);
		pointerOverSvg = false;
		hoverSettle.leave();
		gpuCoordinator.setChartUnhovered(layout.chartId);
		wheelControl.handlePointerLeave();
		tooltipManager?.updatePosition(null, null);
	}

	/** Pointer x relative to SVG root. */
	function ptrX(event: { clientX: number }): number {
		return event.clientX - svgLeft;
	}
	/** Pointer y relative to SVG root. */
	function ptrY(event: { clientY: number }): number {
		return event.clientY - svgTop;
	}

	/**
	 * A wheel step that changed the view or the bins: a gesture (ChartHover).
	 * A mark whose data changes under it leaves the tooltip manager until its
	 * table is rewritten (MarkLifecycleV2), so no tooltip reads the old bins.
	 */
	function wheelGesture() {
		chartHover.wheel();
		tooltipManager?.suppress(100);
	}

	/**
	 * The mark a Shift+scroll gesture adjusts, kept until the gesture settles
	 * (SETTLE_MS after its last event). Its data changes under the pointer at
	 * the first rebin, and a mark whose data changes leaves the tooltip manager
	 * until its table is rewritten: read afresh, the rest of the gesture went to
	 * the chart's bins instead, past the mark's bounds and with no readout.
	 * Plain: read and written by the wheel handler only.
	 */
	let gestureSurface: MarkParamSurface | null = null;
	let gestureSurfaceAt = 0;

	function paramsForGesture(now: number): MarkParamSurface | null {
		// The mark chosen (j/k, ↑/↓) before the scroll, else the hovered one.
		const chosen = chartConfig.chosenMark;
		if (chosen !== null) {
			const surface = chartConfig.getMarkParams(chosen);
			if (surface?.getScrubParam()) return surface;
		}
		const hovered = tooltipManager?.currentMarkParams ?? null;
		if (hovered?.getScrubParam()) gestureSurface = hovered;
		else if (now - gestureSurfaceAt > SETTLE_MS) gestureSurface = null;
		gestureSurfaceAt = now;
		return gestureSurface ?? chartConfig.binnedMarkParams() ?? chartConfig.singleScrubParams();
	}

	/**
	 * The name the readout gives the mark Shift+scroll tunes, when there is
	 * more than one to tune (`dots · opacity 0.25`); null for the only one.
	 * Asked when the gesture's surface changes, not each wheel event.
	 */
	let layerSaidFor: MarkParamSurface | null = null;
	let layerSaidCount = 0;
	let layerSaid: string | null = null;
	function layerNameOf(surface: MarkParamSurface): string | null {
		// Again when marks to tune come or go (a layer laid or removed): named
		// only when there is more than one.
		const count = chartConfig.tunableCount;
		if (surface === layerSaidFor && count === layerSaidCount) return layerSaid;
		layerSaidFor = surface;
		layerSaidCount = count;
		const markId = chartConfig.markIdOfParams(surface);
		layerSaid =
			markId && count > 1 ? layerName(chartConfig, markId, chartContext.scaleTypes) : null;
		return layerSaid;
	}

	/** Say the mark chosen for Shift+scroll, as a scroll would: `dots · opacity 0.25`. */
	function sayChosen(markId: string): void {
		// Another mark: its bound is weighed afresh, its detent pushed from 0.
		weighedX0 = NaN;
		detentPx = 0;
		const value = chartConfig.getMarkParams(markId)?.getScrubParam()?.scrub?.readout() ?? null;
		const name = layerName(chartConfig, markId, chartContext.scaleTypes);
		chartReadout?.show(chartContext.chartId, 'x', value ? `${name} · ${value}` : name);
	}

	/** When the Shift+scroll gesture's last event came, its tail included (wheelPartOf); 0: none. */
	let detailWheelAt = 0;
	/** Whether the current Shift+scroll gesture has already pushed its undo checkpoint. */
	let detailCheckpointed = false;

	/**
	 * The view a Shift+scroll at a bound last weighed its suggestion for (NaN:
	 * not since the last change or this gesture began): weighed once there, not
	 * per wheel event, and again once the view is another. Plain: the wheel
	 * handler's own.
	 */
	let weighedX0 = NaN;
	let weighedX1 = NaN;
	let weighedY0 = NaN;
	let weighedY1 = NaN;

	/**
	 * How far Shift+scroll pushes past a bound before its suggestions are
	 * offered: a detent, so the end of a param is felt before what lies past
	 * it, and a quick scroll does not run through it. About two or three
	 * notches of a mouse wheel, a short push on a trackpad.
	 */
	const BOUND_DETENT_PX = 150;
	/**
	 * The push past the bound so far: lost when the param changes, the scroll
	 * turns back, or the gesture pauses (a new one begins). Plain: the wheel
	 * handler's own.
	 */
	let detentPx = 0;

	/** A continuous axis's view, its domain's target (the state's own array: read it, do not keep it). */
	function viewTarget(state: unknown): readonly [number, number] | null {
		return (state as { domain?: { target?: [number, number] } } | null)?.domain?.target ?? null;
	}

	/**
	 * Offer the suggestions for Shift+scroll pushing past `surface`'s bound
	 * (`delta`'s way: finer or coarser), if there are any, in the readout in
	 * place of the bound's, for the view `x` by `y`. Only for a mark the gesture is
	 * unambiguously about: in the hovered mark's stack, the chart's only
	 * binned one, or its only mark with a Shift+scroll param.
	 */
	function offerBoundSuggestions(
		surface: MarkParamSurface,
		delta: number,
		x: readonly [number, number],
		y: readonly [number, number]
	): boolean {
		if (!chartReadout) return false;
		const markId = chartConfig.markIdOfParams(surface);
		if (!markId) return false;
		// Not hovered, a binned surface is the chart's bins' fallback, which
		// takes any binned mark: about this one only when it is the only one.
		const hoveredId = tooltipManager?.currentMarkId ?? null;
		const hovered =
			chartConfig.chosenMark === markId ||
			(hoveredId !== null && chartConfig.stackOf(markId).includes(hoveredId));
		const binned = surface.getParams().some((p) => p.id === 'bin.multiplier');
		if (!hovered && binned && chartConfig.soleBinnedMarkId() !== markId) return false;
		const ctx = suggestionContext(chartConfig, markId, chartContext.scaleTypes);
		const suggestions = boundSuggestions(ctx, !isCoarserWheel(delta));
		if (suggestions.length === 0) return false;
		chartReadout.offer(chartContext.chartId, markId, suggestions, x, y);
		return true;
	}

	function handleWheel(event: WheelEvent) {
		if (!wheelControl.shouldCaptureWheel(event)) return;
		event.preventDefault();

		const now = performance.now();
		const prevDetailAt = detailWheelAt;
		const part = wheelPartOf(event.shiftKey, now, detailWheelAt, SETTLE_MS);
		if (part !== 'view') detailWheelAt = now;
		// What a trackpad still sends after Shift was let go: not a zoom.
		if (part === 'tail') return;

		if (part === 'detail') {
			// A mouse wheel under Shift scrolls sideways (shiftWheelDelta).
			const delta = shiftWheelDelta(event);
			if (delta === 0) return;
			// Reset lazy checkpoint flag when a new Shift+scroll gesture starts.
			const gestureStarts = prevDetailAt === 0 || now - prevDetailAt > SETTLE_MS;
			if (gestureStarts) {
				detailCheckpointed = false;
				detentPx = 0;
				// Weighed again each gesture: its facts (the rows) may have changed.
				weighedX0 = NaN;
			}
			// Single Shift+scroll rule: hovered mark's first scrub param, else chart bins / sole scrub mark.
			const surface = paramsForGesture(now);
			if (!surface) return;
			const apply = () => surface.scrub(delta);
			// Re-binning / scrubbing changes the data as a zoom does: a gesture too,
			// when it changed anything (not at a bound), as a zoom counts when it zoomed.
			// Push an undo checkpoint only on the first event that actually changes
			// state, so no-op scrolls at a bound or under a step threshold neither
			// record an empty entry nor clear the redo stack.
			let changed: boolean;
			if (!detailCheckpointed) {
				changed = chartConfig.checkpointIf(apply, 'shift+scroll');
				if (changed) detailCheckpointed = true;
			} else {
				changed = apply();
			}
			if (changed) wheelGesture();
			// Said whether or not it changed: at a bound, the readout is why not,
			// and what Enter would do instead when there is something
			// (mark-suggestions.ts), held while the scroll goes on there.
			// In the x spot for either axis, where a longer readout has room.
			const value = surface.readout();
			if (!value) return;
			// Which layer, when marks are laid over one another.
			const layer = layerNameOf(surface);
			const said = layer ? `${layer} · ${value}` : value;
			// At a bound, and pushing past it: not a step away from it that has
			// not added up to a change yet.
			const bound = changed ? null : surface.bound();
			if (changed) {
				weighedX0 = NaN;
				detentPx = 0;
			} else if (bound !== null && surface.towards?.(delta) === bound) {
				const x = viewTarget(chartContext.xScaleState);
				const y = viewTarget(chartContext.yScaleState);
				if (x && y) {
					if (chartReadout?.renewHint(chartContext.chartId, x, y, now)) return;
					// Through the detent first: until then, the bound is what is said.
					detentPx += Math.abs(delta);
					if (
						detentPx >= BOUND_DETENT_PX &&
						(x[0] !== weighedX0 || x[1] !== weighedX1 || y[0] !== weighedY0 || y[1] !== weighedY1)
					) {
						weighedX0 = x[0];
						weighedX1 = x[1];
						weighedY0 = y[0];
						weighedY1 = y[1];
						if (offerBoundSuggestions(surface, delta, x, y)) return;
					}
				}
			} else {
				// Turned back from the bound, or at none: the push is lost.
				detentPx = 0;
			}
			chartReadout?.show(chartContext.chartId, 'x', said);
			return;
		}

		pointerBuffer.x = ptrX(event);
		pointerBuffer.y = ptrY(event);
		const { xInBounds, yInBounds, innerPoint } = layout.getActiveAxes(pointerBuffer);
		const scaleFactor =
			event.deltaY < 0 ? 1 + Math.abs(event.deltaY) * 0.0025 : 1 - Math.abs(event.deltaY) * 0.0025;
		// Parallel axis zoom takes priority — yInBounds is sufficient (same margin logic as regular axes)
		// A gesture only when an axis zoomed: a wheel over a band axis or a
		// margin changes nothing, and need not hold back tooltip tables.
		if (
			yInBounds &&
			!!scales.parallelScales &&
			scales.zoomParallelAxis(
				innerPoint.x,
				innerPoint.y,
				scaleFactor,
				layout.innerWidth,
				layout.innerHeight
			)
		) {
			wheelGesture();
		} else if (
			scales.accumulateZoom(
				innerPoint,
				scaleFactor,
				xInBounds,
				yInBounds,
				layout.innerWidth,
				layout.innerHeight
			)
		) {
			wheelGesture();
		} else {
			tooltipManager?.suppress(100);
		}
	}

	function handleClick(event: MouseEvent) {
		// Read afresh: a click can follow a scroll with no frame in between to re-read it.
		refreshSvgOrigin();
		chartContext.onChartClick?.(
			event as unknown as PointerEvent,
			setPointer(ptrX(event), ptrY(event))
		);
	}

	function handleContextMenu(event: MouseEvent) {
		event.preventDefault();
		paletteOpen = !paletteOpen;
	}

	/** Whether a key event's target takes text: an input, a textarea, or contenteditable. */
	function isEditable(target: EventTarget | null): boolean {
		const el = target as HTMLElement | null;
		return (
			!!el &&
			(el.isContentEditable ||
				el.tagName === 'INPUT' ||
				el.tagName === 'TEXTAREA' ||
				el.tagName === 'SELECT')
		);
	}

	/**
	 * The element that has focus, through shadow roots: a notebook's editor
	 * (marimo, a Jupyter widget) can sit in one, where document.activeElement
	 * is only its host.
	 */
	function deepActiveElement(): Element | null {
		let el = document.activeElement;
		while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
		return el;
	}

	function handleKeyDown(event: KeyboardEvent) {
		// Space over a chart is the brushes' pan key, so it must not scroll the
		// page, which is what the browser does with Space on the focused cell.
		// Only while the pointer is inside: the cell keeps focus after it leaves.
		// Not in a text field, such as the command palette's input.
		if (event.code === 'Space' && pointerInside && !isEditable(event.target)) {
			event.preventDefault();
		}
		if ((event.metaKey || event.ctrlKey) && event.key === 'k') {
			event.preventDefault();
			paletteOpen = !paletteOpen;
			return;
		}
		const keysHere =
			!paletteOpen &&
			pointerInside &&
			!isEditable(event.target) &&
			!event.metaKey &&
			!event.ctrlKey &&
			!event.altKey;
		// Suggestions the readout offers (a push past a bound): ↑/↓ or j/k select
		// one, ←/→ or h/l how it is taken (replace, on top), Enter applies it,
		// Escape takes them back. Only while they show, for the view they were
		// offered in.
		if (keysHere) {
			const hint = chartReadout?.hintFor(
				chartContext.chartId,
				viewTarget(chartContext.xScaleState),
				viewTarget(chartContext.yScaleState)
			);
			if (!hint && event.key === 'Escape' && chartConfig.chosenMark !== null) {
				// Nothing offered: Escape lets the chosen mark go, hover chooses again.
				event.preventDefault();
				chartConfig.chooseMark(null);
				chartReadout?.dropHint();
				chartReadout?.x.dismiss();
				return;
			}
			if (hint) {
				// ↑/↓ (or j/k) another suggestion; ←/→ (or h/l) another way to take
				// it. While suggestions show, these keys are theirs: j/k choose a
				// mark only when none do.
				const key = event.shiftKey ? '' : event.key;
				const along =
					key === 'ArrowDown' || key === 'j' ? 1 : key === 'ArrowUp' || key === 'k' ? -1 : 0;
				const across =
					key === 'ArrowRight' || key === 'l' ? 1 : key === 'ArrowLeft' || key === 'h' ? -1 : 0;
				if (along !== 0 || across !== 0) {
					const moves =
						along !== 0
							? hint.suggestions.length > 1
							: modesOf(hint.suggestions[hint.index]).length > 1;
					// Nothing to move to: an arrow is the page's (it scrolls), and
					// j/k/h/l, the hint's while it shows, do nothing.
					if (!moves && key.startsWith('Arrow')) return;
					event.preventDefault();
					if (!moves) return;
					if (along !== 0) chartReadout!.stepHint(chartContext.chartId, along);
					else chartReadout!.modeHint(chartContext.chartId, across);
					return;
				}
				if (event.key === 'Enter' || event.key === 'Escape') {
					event.preventDefault();
					chartReadout!.dropHint();
					const action = event.key === 'Enter' ? hintAction(hint) : null;
					if (action) applySuggestion(chartConfig, hint.markId, action);
					return;
				}
			}
			// j/k or ↑/↓ with no suggestions offered (those take them first):
			// choose the mark Shift+scroll tunes, before scrolling, said in the
			// readout. Up is toward the top.
			const choose =
				event.key === 'k' || event.key === 'ArrowUp'
					? -1
					: event.key === 'j' || event.key === 'ArrowDown'
						? 1
						: 0;
			if (choose !== 0 && !event.shiftKey) {
				const chosen = chartConfig.chooseNext(choose, tooltipManager?.currentMarkId ?? null);
				// j/k say even the only one; ↑/↓ with one to choose from are the
				// page's, which they scroll.
				const isArrow = event.key === 'ArrowUp' || event.key === 'ArrowDown';
				if (chosen !== null && (!isArrow || chartConfig.tunableCount > 1)) {
					event.preventDefault();
					sayChosen(chosen);
					return;
				}
				chartConfig.chooseMark(null);
			}
		}
		if (
			(event.metaKey || event.ctrlKey) &&
			event.key.toLowerCase() === 'z' &&
			!isEditable(event.target)
		) {
			if (event.shiftKey && chartConfig.canRedo) {
				event.preventDefault();
				chartConfig.redo();
				return;
			}
			if (!event.shiftKey && chartConfig.canUndo) {
				event.preventDefault();
				chartConfig.undo();
				return;
			}
		}
		if (!tooltipManager?.visible || tooltipManager.currentPoints.length <= 1) return;
		if (event.code === 'BracketRight') {
			event.preventDefault();
			tooltipManager.cycleFocused(1);
		} else if (event.code === 'BracketLeft') {
			event.preventDefault();
			tooltipManager.cycleFocused(-1);
		}
	}

	function handleDoubleClick(event: MouseEvent) {
		event.preventDefault();
		pointerBuffer.x = ptrX(event);
		pointerBuffer.y = ptrY(event);
		const { xInBounds, yInBounds, innerPoint } = layout.getActiveAxes(pointerBuffer);
		if (
			!(yInBounds && !!scales.parallelScales) ||
			!scales.resetParallelZoom(innerPoint.x, layout.innerWidth)
		) {
			scales.resetZoom(xInBounds, yInBounds);
		}
		tooltipManager?.suppress(300);
	}

	// The press under way, for reroutePress: its pointer, where it is now, and
	// whether it was re-routed (then never a click, which would clear a brush).
	// One press per cell at a time: while it lasts, other pointers' presses,
	// moves and releases are ignored (otherPointer), so a second finger or pen
	// can't take over the press, move the hover point or end a pan.
	let pressPointerId: number | null = null;

	/** Whether `event` is another pointer's than the press under way's. */
	const otherPointer = (event: PointerEvent) =>
		pressPointerId != null && event.pointerId !== pressPointerId;
	let pressClientX = 0;
	let pressClientY = 0;
	let pressRerouted = false;
	/** Where the press was last routed: the element a press's taker captures on. */
	let pressTarget: Element | null = null;

	function handlePointerDown(event: PointerEvent) {
		if (otherPointer(event)) return;
		// Only the primary button presses. A right press (or Ctrl+press, a right
		// click on a Mac) opens the context menu: taken as a press, its release
		// was a click, which cleared the brushes.
		if (isContextPress(event)) return;
		hoverSettle.hold(true);
		event.preventDefault();
		chartCellEl?.focus({ preventScroll: true });

		pressPointerId = event.pointerId;
		pressRerouted = false;
		pressClientX = event.clientX;
		pressClientY = event.clientY;
		routePress(event.target as Element, event.pointerId, event.clientX, event.clientY);
	}

	/**
	 * Route the press under way again where the pointer is now, ending what it
	 * was doing first. The element under the pointer comes from a fresh hit
	 * test, since during pointer capture the events' target is the capturing
	 * element.
	 */
	function reroutePress() {
		if (pressPointerId == null || isReordering) return;
		if (isPanning) stopPan();
		else chartContext.onInteractorDragEnd?.();
		pressRerouted = true;

		const target = svgElementAt(pressClientX, pressClientY) ?? svg;
		if (target) routePress(target, pressPointerId, pressClientX, pressClientY);
	}

	/**
	 * Offer a press to the interactor, and pan if it declines. `target` is the
	 * element under the pointer: a press on a brush's overlay goes to the brush
	 * even just outside the plot area, where its edge handles reach.
	 */
	function routePress(target: Element, pointerId: number, clientX: number, clientY: number) {
		pressTarget = target;
		pointerBuffer.x = clientX - svgLeft;
		pointerBuffer.y = clientY - svgTop;
		const { xInBounds, yInBounds, innerPoint } = layout.getActiveAxes(pointerBuffer);

		// Parallel axes are vertical — yInBounds is sufficient, nearestParallelAxis handles x-proximity.
		// This mirrors how regular charts let margin interactions target the in-bounds axis.
		const parallelInBounds = yInBounds && !!scales.parallelScales;

		const onBrush = !!target.closest?.('[data-brush-handle]');
		if (
			((xInBounds && yInBounds) || parallelInBounds || onBrush) &&
			chartContext.onInteractorPointerDown?.(target, pointerId, innerPoint)
		) {
			currentInnerX = null;
			currentInnerY = null;
			scales.clearCurrentDataPoints();
			tooltipManager?.updatePosition(null, null);
			return;
		}

		// Parallel axis pan takes priority (parallel chart's x-scale is for layout, not pan)
		if (
			parallelInBounds &&
			scales.startParallelPan(pointerBuffer.y, innerPoint.x, layout.innerWidth, layout.innerHeight)
		) {
			isPanning = true;
			reportGesture();
			scales.clearCurrentDataPoints();
			currentInnerX = null;
			currentInnerY = null;
			target.setPointerCapture?.(pointerId);
			return;
		}

		// Parallel axis reorder: pointer in bottom margin near a label
		if (
			!yInBounds &&
			innerPoint.y > 0 &&
			scales.parallelScales &&
			scales.startParallelReorder(innerPoint.x, layout.innerWidth)
		) {
			isReordering = true;
			target.setPointerCapture?.(pointerId);
			return;
		}

		activePanX = xInBounds && !!scales.xScaleState?.supportsPanZoom;
		activePanY = yInBounds && !!scales.yScaleState?.supportsPanZoom;

		if (!activePanX && !activePanY) return;
		isPanning = true;
		reportGesture();
		scales.startPan(
			pointerBuffer.x,
			pointerBuffer.y,
			activePanX,
			activePanY,
			layout.innerWidth,
			layout.innerHeight
		);
		scales.clearCurrentDataPoints();
		currentInnerX = null;
		currentInnerY = null;
		target.setPointerCapture?.(pointerId);
	}

	/** The pointer buffer set to an SVG-root position, for layout methods that read a Point. */
	function setPointer(x: number, y: number): Point {
		pointerBuffer.x = x;
		pointerBuffer.y = y;
		return pointerBuffer;
	}

	/**
	 * How far the pointer can still travel to each edge of the screen, CSS px,
	 * for the coordinator's pan image (pan-image.ts Reach): a drag moves the
	 * plot's content 1:1 with the pointer, so this is all a drag can bring into
	 * view. With pointer capture a drag goes on past the window to the screen.
	 */
	function reportReach(event: PointerEvent) {
		const screen = window.screen as Screen & { availLeft?: number; availTop?: number };
		const left = screen.availLeft ?? 0;
		const top = screen.availTop ?? 0;
		gpuCoordinator.setPointer(
			layout.chartId,
			event.screenX - left,
			left + screen.availWidth - event.screenX,
			event.screenY - top,
			top + screen.availHeight - event.screenY
		);
	}

	function processPointerMove(event: PointerEvent) {
		reportReach(event);
		if (otherPointer(event)) return;
		// A backstop: a pan whose release never reached the chart (its capture
		// lost with the element, say) ends at the first move with no button down,
		// rather than leaving the chart gesturing.
		if (isPanning && event.buttons === 0) stopPan();
		if (event.pointerId === pressPointerId) {
			pressClientX = event.clientX;
			pressClientY = event.clientY;
		}
		lastClientX = event.clientX;
		lastClientY = event.clientY;
		const x = ptrX(event);
		const y = ptrY(event);
		if (isReordering) {
			const innerX = x - layout.margin.left;
			scales.updateParallelReorder(innerX, layout.innerWidth);
			return;
		}
		if (isPanning) {
			scales.updatePanPosition(x, y);
			tooltipManager?.suppress(150);
		} else if (
			chartContext.onInteractorPointerMove?.(event, layout.toInnerCoordinates(setPointer(x, y)))
		) {
			// Clear the hover point once per drag. A press clears it when the
			// interactor takes it, but a press re-routed mid-drag can start one too.
			if (currentInnerX != null) {
				currentInnerX = null;
				currentInnerY = null;
				scales.clearCurrentDataPoints();
				tooltipManager?.updatePosition(null, null);
			}
		} else {
			const overBrush = !!(event.target as Element)?.closest?.('.brush-overlay');
			updateHover(x, y, overBrush);
		}
	}

	/** Crosshair, hover points and tooltip for the pointer at an SVG-root position. */
	function updateHover(x: number, y: number, overBrush: boolean): void {
		pointerBuffer.x = x;
		pointerBuffer.y = y;

		if (layout.isWithinInnerBounds(pointerBuffer)) {
			const innerPoint = layout.toInnerCoordinates(pointerBuffer);
			currentInnerX = innerPoint.x;
			currentInnerY = innerPoint.y;
			scales.updateCurrentDataPoints(innerPoint, layout.innerWidth, layout.innerHeight);
			// Suppress tooltip over brush overlays — crosshair/margin labels stay active
			if (overBrush) {
				tooltipManager?.updatePosition(null, null);
			} else {
				tooltipManager?.updatePointerClient(x + svgLeft, y + svgTop);
				tooltipManager?.updatePosition(
					scales.xScaleState?.currentDataPoint,
					scales.yScaleState?.currentDataPoint
				);
			}
		} else {
			currentInnerX = null;
			currentInnerY = null;
			scales.clearCurrentDataPoints();
			tooltipManager?.updatePosition(null, null);
		}
	}

	function handlePointerMove(event: PointerEvent) {
		if (hasPointerRawUpdate) return;
		processPointerMove(event);
	}

	function handlePointerRawUpdate(event: PointerEvent) {
		if (!hasPointerRawUpdate) return;
		processPointerMove(event);
	}

	function handlePointerUp(event: PointerEvent) {
		if (otherPointer(event)) return;
		const rerouted = pressRerouted && event.pointerId === pressPointerId;
		if (event.pointerId === pressPointerId) {
			pressPointerId = null;
			pressRerouted = false;
		}
		hoverSettle.hold(false);
		if (isReordering) {
			isReordering = false;
			(event.target as Element | null)?.releasePointerCapture?.(event.pointerId);
			scales.endParallelReorder();
			return;
		}
		// A re-routed press ends as a drag even if it never moved: it is no click.
		if (rerouted) chartContext.onInteractorDragEnd?.();
		else if (chartContext.onInteractorPointerUp?.(event)) return;
		(event.target as Element | null)?.releasePointerCapture?.(event.pointerId);
		stopPan();
	}

	/**
	 * Capture lost. Before the press's release (the release clears
	 * pressPointerId), the release may never come here: end an interactor's drag
	 * as it stands rather than leave it waiting, which for a brush shared by
	 * every cell would block it in all of them. The press is over then too, so
	 * other pointers are no longer ignored.
	 */
	function handleLostPointerCapture(event: PointerEvent) {
		if (otherPointer(event)) return;
		hoverSettle.hold(false);
		if (event.pointerId !== pressPointerId) return;
		// Handed over, not lost: a re-routed press captured on the element under
		// the pointer now, and the one that had it reports the loss.
		if (event.target !== pressTarget && pressTarget?.hasPointerCapture?.(event.pointerId)) return;
		if (!isPanning) chartContext.onInteractorDragEnd?.();
		// A capture lost with no pointerup (the element re-rendered or removed
		// mid-pan, another element taking capture) ends the pan: left on, the
		// chart would stay gesturing, and its marks' tooltip tables unwritten.
		// The button may still be down: its later moves are then hover, and its
		// release a click. Better than a pan that never ends.
		else stopPan();
		pressPointerId = null;
		pressRerouted = false;
	}

	function stopPan() {
		isPanning = false;
		reportGesture();
		activePanX = false;
		activePanY = false;
		scales.endPan();
		scales.endParallelPan();
	}

	function handleInnerMouseEnter() {
		scales.active = true;
		activateSources();
	}

	/**
	 * Re-arms the chart's sources once filters and the view have been quiet while
	 * the pointer stays on it (see HoverSettle). "Held" is reported here, for
	 * every gesture on the chart including its own panning, and also clears on
	 * pointercancel and lost capture, or a lost release would stop re-arming for
	 * the rest of the session.
	 */
	const hoverSettle = new HoverSettle({
		filterInterval: 200,
		viewInterval: 100,
		tick: 50,
		lastFilterChangeAt: () => queryEngine?.lastFilterChangeAt ?? 0,
		view: (out) => {
			// The spring targets, so a pan or zoom settles when the input stops, not
			// when the animation does. Reused buffers: nothing allocates per tick.
			const x = chartContext.xScaleState;
			const y = chartContext.yScaleState;
			if (x instanceof LinearScaleState) {
				const domain = x.domain.targetBuffer;
				out[0] = domain[0];
				out[1] = domain[1];
			}
			if (y instanceof LinearScaleState) {
				const domain = y.domain.targetBuffer;
				out[2] = domain[0];
				out[3] = domain[1];
			}
			out[4] = layout.innerWidth;
			out[5] = layout.innerHeight;
			// A parallel chart's axes zoom and pan on their own.
			const parallel = scales?.parallelScales;
			if (parallel) {
				for (let i = 0; i < parallel.scaleStates.length; i++) {
					const domain = parallel.scaleStates[i].domain.targetBuffer;
					out[6 + 2 * i] = domain[0];
					out[7 + 2 * i] = domain[1];
				}
			}
		},
		size: () => 6 + 2 * (scales?.parallelScales?.scaleStates.length ?? 0),
		settle: activateSources
	});

	/**
	 * Prepare the chart's selection sources. Runs on entering the cell, so band
	 * labels in the margin count, and again on entering the plot area, as before;
	 * activation skips tables that are still valid, so the second costs nothing.
	 */
	function activateSources() {
		// One batch: a newer hover drops the builds this one queued, while the
		// sources activated here (a brush, a Toggle, band labels) keep each other's.
		const activateAll = () => {
			for (const activate of chartContext.activators) activate();
		};
		if (queryEngine) queryEngine.batch(activateAll);
		else activateAll();
	}

	function handleInnerMouseLeave() {
		scales.clearCurrentDataPoints();
		currentInnerX = null;
		currentInnerY = null;
		scales.active = false;
		tooltipManager?.updatePosition(null, null);
	}

	// Layout readiness — marks must render before scales become ready (they register scale types).
	// Don't gate on scalesReady here — that creates a chicken-and-egg deadlock in non-faceted mode.
	const cellReady = $derived(layout.isReady);
</script>

<svelte:window onscrollcapture={markOriginStale} onresize={markOriginStale} />

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
	class="chart-cell"
	class:palette-open={paletteOpen}
	bind:this={chartCellEl}
	bind:clientWidth={containerWidth}
	bind:clientHeight={containerHeight}
	onpointerenter={handleChartPointerEnter}
	onpointerleave={handleChartPointerLeave}
	onkeydown={handleKeyDown}
	tabindex="-1"
>
	{#if facetLabel != null}
		<div class="facet-label">{facetLabel}</div>
	{/if}

	<div class="cell-content">
		{#if cellReady}
			<div class="canvas-layer">
				{#if canvas}
					{@render canvas()}
				{:else}
					<WebGPUCanvas {facetIndex} facetScale={facetingProps?.facetBandScale ?? null} />
				{/if}
			</div>

			<!-- svelte-ignore a11y_no_static_element_interactions -->
			<!-- svelte-ignore a11y_click_events_have_key_events -->
			<svg
				class="svg-foreground"
				bind:this={svg}
				width={layout.width}
				height={layout.height}
				onwheel={handleWheel}
				onpointerenter={handleSvgPointerEnter}
				onpointerleave={handleSvgPointerLeave}
				onpointerdown={handlePointerDown}
				onpointermove={handlePointerMove}
				onpointerrawupdate={handlePointerRawUpdate}
				onpointerup={handlePointerUp}
				onpointercancel={handlePointerUp}
				onlostpointercapture={handleLostPointerCapture}
				ondblclick={handleDoubleClick}
				onclick={handleClick}
				oncontextmenu={handleContextMenu}
			>
				<defs>
					<clipPath id={layout.clipPathId}>
						<rect
							x={-layout.config.clipPadding}
							y={0}
							width={layout.innerWidth + layout.config.clipPadding * 2}
							height={layout.innerHeight}
						/>
					</clipPath>
				</defs>

				<g
					transform={layout.innerTransform}
					clip-path={layout.clipPathUrl}
					class="crosshair"
					onpointerenter={handleInnerMouseEnter}
					onpointerleave={handleInnerMouseLeave}
				>
					<!-- Declared overlays (Crosshair, AxisCenter, SvgLayer), keyed by the
					     declaration, so another one coming or going remounts none. -->
					<InCell>
						{#each declarationRegistry.overlays('clipped') as declared (declared)}
							{@render declared.snippet(chartContext)}
						{/each}
					</InCell>
					<HoverIndicator />
					<rect
						x="0"
						y="0"
						width={layout.innerWidth}
						height={layout.innerHeight}
						fill="transparent"
						class="interaction-target"
					/>
					<!-- Declared interactors (the brushes, Toggle): above the hit target. -->
					<InCell>
						{#each declarationRegistry.overlays('interactors') as declared (declared)}
							{@render declared.snippet(chartContext)}
						{/each}
					</InCell>
				</g>

				<!-- Overlays over the plot and its margins, unclipped, taking no pointer
				     events (MarginLabel, SvgLayer clip={false}). -->
				<g transform={layout.innerTransform} class="overlay-margins">
					<InCell>
						{#each declarationRegistry.overlays('margins') as declared (declared)}
							{@render declared.snippet(chartContext)}
						{/each}
						<ReadoutCell />
					</InCell>
				</g>
			</svg>

			{#if plotProblem}
				<div
					class="plot-problem"
					style:top="{layout.margin.top}px"
					style:left="{layout.margin.left}px"
					style:width="{layout.innerWidth}px"
					style:height="{layout.innerHeight}px"
				>
					{@render plotProblem()}
				</div>
			{/if}

			{#if tooltipManager}
				<Tooltip />
			{/if}

			<CommandPalette bind:open={paletteOpen} />
		{/if}
	</div>
</div>

<style>
	.chart-cell {
		position: relative;
		flex: 1;
		min-height: 0;
		contain: strict;
		touch-action: none;
		overscroll-behavior: none;
		transform: translateZ(0);
		will-change: transform;
		outline: none;
		isolation: isolate;
	}

	.chart-cell.palette-open {
		contain: layout style;
		overflow: visible;
	}

	/* 22px tall (FACET_LABEL_HEIGHT): a facet cell's top margin grows by it when a
	   y title sits above the plot too (facet-margin.ts). */
	.facet-label {
		text-align: center;
		font-family: var(--fjader-font, inherit);
		font-size: 12px;
		line-height: 14px;
		font-weight: 500;
		color: var(--fjader-text-secondary, #6b7280);
		padding: 4px 0;
		flex-shrink: 0;
		position: absolute;
		top: 0;
		left: 0;
		right: 0;
		z-index: 5;
		pointer-events: none;
	}

	.cell-content {
		position: absolute;
		top: 0;
		left: 0;
		width: 100%;
		height: 100%;
	}

	.canvas-layer,
	.svg-foreground {
		position: absolute;
		top: 0;
		left: 0;
		touch-action: none;
	}

	.overlay-margins {
		pointer-events: none;
	}

	.interaction-target {
		pointer-events: all;
	}

	.canvas-layer {
		z-index: 2;
		width: 100%;
		height: 100%;
		contain: strict;
		will-change: transform;
	}

	.svg-foreground {
		z-index: 3;
	}

	/* Over the plot area, and what it shows of the plot: nothing can draw. */
	.plot-problem {
		position: absolute;
		z-index: 4;
		display: flex;
	}

	/* Prevent host CSS (marimo, Jupyter) from adding rectangular outlines to SVG elements */
	.svg-foreground :global(*) {
		outline: none;
	}

	.crosshair {
		cursor: crosshair;
	}
</style>
