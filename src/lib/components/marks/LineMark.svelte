<script lang="ts">
	import { inheritSelectBins, takesPartInBins } from '$lib/config/same-chart-bins';
	import { distributionFit } from './utils/distribution-fit';
	import type { FitDomainProp } from './utils/fit-domain';
	import { pathDimChannels, pathDimTooltipColumns } from './utils/path-dim';
	import { isBinExpression } from '$lib/sql/bin';
	import { READS_RUNS_AND_GRIDS } from './lifecycle/row-layout';
	import { getContext, onDestroy, untrack } from 'svelte';
	import { MarkLifecycleV2 } from './lifecycle/MarkLifecycleV2.svelte';
	import { LifecycleMount, createMarkPresence } from './lifecycle/mount-lifecycle.svelte';
	import { linesDriver, type LinesDriver, type LinesInputs } from '../rendering/LinesDriver.svelte';
	import { SCALE_PRIORITIES } from '$lib/scales/ScalePriorities';
	import {
		buildSelectFromChannels,
		resolveChannelData,
		computeInstanceCount,
		buildTooltipConfig,
		MarkColor,
		MarkSeries,
		normalizeSortConfig,
		inferMarkScaleType,
		generateMarkId,
		resolveTip
	} from './utils';
	import { buildReactiveConfig } from './utils/reactive-config';
	import { getGPUContext } from '$lib/gpu';
	import { M4Decimator, m4Parity } from '$lib/gpu/decimation/M4Decimator.svelte';
	import { DotsRung } from '$lib/lod/DotsRung.svelte';
	import { SmoothRung } from '$lib/lod/SmoothRung.svelte';
	import { lodParamBases } from '$lib/lod/recipe-params';
	import type { MarkLODDiagnostics, MarkParamSurface, ParamDescriptor } from '$lib/lod/param-types';
	import type { SmoothMode } from '$lib/sql/rolling-avg';
	import { channelExprKind } from '$lib/sql/expression-utils';
	import type {
		ChannelRef,
		FieldRef,
		BaseMarkProps,
		ContinuousScaleTypeProps,
		ConnectedTopologyProps,
		LODConfig,
		ChartContext,
		WebGPUCanvasContext
	} from '$lib/types';
	import type { ScaleRegistry } from '$lib/scales/ScaleRegistry.svelte';
	import type { QueryEngine } from '$lib/query-engine/QueryEngine';
	import type { FilterGroupRegistry } from '$lib/query-engine/FilterGroupRegistry.svelte';

	interface Props extends BaseMarkProps, ContinuousScaleTypeProps, ConnectedTopologyProps {
		x: FieldRef;
		y: ChannelRef;
		stroke?: FieldRef | null;
		strokeWidth?: number;
		dotRadius?: number;
		opacity?: number;
		fitDomain?: FitDomainProp;
		lod?: boolean | LODConfig;
		onMarkLOD?: (surface: MarkParamSurface | null) => void;
	}

	let {
		table,
		selection = undefined,
		selectionResponse = undefined,
		nulls = undefined,
		holdsEntrance = undefined,
		x,
		y,
		stroke = null,
		by = null,
		order = undefined,
		scheme,
		curve = 'linear',
		strokeWidth = 2,
		dotRadius = 0,
		limit,
		preferredXScaleType = null,
		preferredYScaleType = null,
		transforms = [],
		sort = null,
		domain = null,
		tooltip = true,
		tooltipProximity,
		tip = undefined,
		fitDomain = undefined,
		opacity = 1,
		lod = true,
		onMarkLOD = undefined,
		hidden = false,
		_markId = undefined
	}: Props = $props();

	// Map user-facing aliases to axis-specific variants
	const effectiveCurve = $derived.by(() => {
		const c = entry.curve ?? 'linear';
		return c === 'monotone' ? 'monotone-x' : c === 'bump' ? 'bump-x' : c;
	});

	const markId = _markId ?? generateMarkId('line');
	const queryEngine = getContext<QueryEngine>('query-engine');
	const chartContext = getContext<ChartContext>('chart');
	const scaleRegistry = getContext<ScaleRegistry>('scale-registry');
	const filterGroups = getContext<FilterGroupRegistry>('filter-groups');
	const gpuCoordinator = getGPUContext();
	const isDerived = chartContext.config.isDerivedLayer(markId);

	// --- ChartConfig registration ---
	const entry = chartContext.config.registerMark(markId, 'line', {
		table: () => table,
		x: () => x,
		y: () => y,
		stroke: () => stroke,
		by: () => by,
		order: () => order,
		scheme: () => scheme,
		curve: () => curve,
		strokeWidth: () => strokeWidth,
		dotRadius: () => dotRadius,
		transforms: () => transforms,
		selection: () => selection,
		selectionResponse: () => selectionResponse,
		nulls: () => nulls,
		holdsEntrance: () => holdsEntrance,
		limit: () => limit,
		preferredXScaleType: () => preferredXScaleType,
		preferredYScaleType: () => preferredYScaleType,
		sort: () => sort,
		domain: () => domain,
		tooltip: () => tooltip,
		tooltipProximity: () => tooltipProximity,
		tip: () => tip,
		fitDomain: () => fitDomain,
		lod: () => lod,
		hidden: () => hidden
	});

	const presence = createMarkPresence({
		markId,
		chartContext,
		intent: () => !entry.hidden,
		isDerived
	});

	// 0. Scale Type Inference — reads from entry
	const effectiveXScaleType = $derived.by(() =>
		inferMarkScaleType(entry.x, entry.table, entry.preferredXScaleType)
	);
	const effectiveYScaleType = $derived.by(() =>
		inferMarkScaleType(entry.y, entry.table, entry.preferredYScaleType)
	);

	// Series grouping: `by` overrides stroke for grouping. A selection on either
	// field dims the line (see activityReads in activity-reads.ts).
	const seriesChannelKey = $derived(entry.by != null ? 'by' : 'stroke');
	const markSeries = new MarkSeries(
		() => entry.by ?? entry.stroke,
		() => seriesChannelKey,
		() => setup,
		scaleRegistry,
		chartContext,
		() => markColor.scaleState,
		() => !presence.mounted
	);

	// Color: stroke determines line color — reads from entry
	const markColor = new MarkColor(
		() => entry.stroke,
		() => entry.scheme,
		'stroke',
		() => entry.table,
		() => setup,
		scaleRegistry,
		chartContext,
		() => !presence.mounted,
		() => !isDerived && presence.interactive
	);

	// --- SETUP LIFECYCLE ---
	const lifecycle = new LifecycleMount({
		markId,
		chartContext,
		gpuCoordinator,
		track: () => {
			// Depend on fields that warrant lifecycle recreation (table, channels,
			// scale types) — NOT config as a whole, which recomputes when entry.lod
			// changes via setRungParam (LOD window size adjustments should re-query,
			// not recreate the lifecycle).
			void channelSelect;
			void scaleGeneration;
			void effectiveXScaleType;
			void effectiveYScaleType;
			// Other transforms are another pipeline, as on every other mark (their
			// `config` carries them).
			void entry.transforms;
		},
		hidden: () => !presence.mounted,
		create: () =>
			entry.table && effectiveXScaleType && effectiveYScaleType && queryEngine
				? new MarkLifecycleV2(
						config,
						reactiveConfig,
						queryEngine,
						chartContext,
						markId,
						filterGroups.get(entry.selection as string | undefined),
						// The lifecycle owns the mark's param surface: these are the line's own
						// params, read when the palette or the wheel asks.
						{ onMarkLOD, params: ownParams, diagnostics: ownDiagnostics }
					)
				: null
	});
	const setup = $derived(lifecycle.current);

	// Config with _orderConfig for automatic ORDER BY (series, dimension) — reads from entry
	// Three steps, so a change elsewhere in the chart stops at the grid's string
	// (inheritSelectBins): the select, its inherited grid, the select with it.
	const rawSelect = $derived(
		buildSelectFromChannels({
			// A bin() draws at its bins' centres and brings their edges (path-dim.ts).
			...pathDimChannels('x', entry.x),
			y: entry.y,
			...(markColor.selectField && { stroke: markColor.selectField }),
			...(entry.by != null && markSeries.selectField && { by: markSeries.selectField }),
			...(entry.order != null && { __order: entry.order })
		})
	);
	const binGrid = $derived(
		chartContext.config.binInheritanceFor(entry.table, rawSelect, takesPartInBins(entry.transforms))
	);
	const channelSelect = $derived(inheritSelectBins(rawSelect, binGrid));
	const resolvedTip = $derived(resolveTip(entry.tip, channelSelect));

	// Resolve fitted axis for scale isolation (fitDomain gets its own scale instance)
	// The mark's fit (fitDomain), resolved: y where the prop names no axis.
	const resolvedFit = $derived(
		distributionFit(entry.fitDomain, channelSelect, entry.transforms ?? [], 'y')
	);
	const resolvedFitAxis = $derived(resolvedFit?.axis ?? null);

	const config = $derived({
		markType: 'line',
		supportedScaleTypes: {
			x: ['linear', 'time', 'log', 'symlog'],
			y: ['linear', 'time', 'log', 'symlog']
		},
		scaleRequirements: {
			x: effectiveXScaleType
				? {
						type: effectiveXScaleType,
						priority: SCALE_PRIORITIES.PREFER,
						config: resolvedFitAxis === 'x' ? { __fitDomain: true } : {}
					}
				: null,
			y: effectiveYScaleType
				? {
						type: effectiveYScaleType,
						priority: SCALE_PRIORITIES.PREFER,
						config: resolvedFitAxis === 'y' ? { __fitDomain: true } : {}
					}
				: null
		},
		inferredScaleColumns: {
			x: entry.x,
			y: entry.y
		},
		table: entry.table,
		transforms: entry.transforms ?? [],
		select: { ...channelSelect, ...resolvedTip.extraSelect },
		colorChannel: 'stroke',
		// A time x or y of the table's rows is drawn from a column derived on
		// the GPU, exact at any zoom (a binned, aggregated or windowed line's
		// query selects none, and it draws its arrays as before).
		exactTime: true,
		// Lines read a padded grid as well as runs (PathShaderLib's row addressing).
		_rowLayouts: READS_RUNS_AND_GRIDS,
		// Connected topology config - ensures data is ordered for line connectivity
		_orderConfig: {
			seriesChannel: markSeries.selectField ? seriesChannelKey : null,
			dimensionChannel: entry.order != null ? '__order' : 'x'
		},
		// Its series scale (MarkSeries) reads the series ids: setup waits for it.
		seriesScale: true,
		passiveScales: isDerived
	});

	const reactiveConfig = buildReactiveConfig(entry, {
		resolveFitDomain: () => (isDerived ? null : resolvedFit)
	});

	// Rebuild only when a scale is replaced, not on its first resolution.
	let scaleGeneration = $derived(chartContext.scaleGeneration);

	let instanceCount = $derived(computeInstanceCount(setup?.data, entry.x, entry.y));

	// --- DATA RESOLUTION ---

	// x and y: a time bin's exact edges less the origin
	// (MarkLifecycleV2.edgeData); else the result's rows as an array.
	const xArray = () =>
		resolveChannelData({
			value: entry.x,
			channel: 'x',
			dataAccessor: setup?.data,
			instanceCount
		});
	const yArray = () =>
		resolveChannelData({
			value: entry.y,
			channel: 'y',
			dataAccessor: setup?.data,
			instanceCount
		});
	let xData = $derived.by(() => (setup ? setup.edgeData('x', xArray) : xArray()));
	let yData = $derived.by(() => (setup ? setup.edgeData('y', yArray) : yArray()));

	// Series data comes from MarkSeries (uses scale infrastructure)
	let seriesData = $derived(markSeries.data);

	// MarkColor and MarkSeries connect to setup internally via their lifecycle effects

	// --- LOD CONFIG RESOLUTION ---

	// --- LOD PARAM BASES & OVERRIDES (ChartConfig `params` channel) ---

	const lodBases = $derived(lodParamBases(entry.lod, entry.dotRadius));
	const baseDotsThreshold = () => lodBases.dotsThreshold;
	const baseDotsR = () => lodBases.dotsR;
	const baseSmoothWindow = () => lodBases.smoothWindow;
	const baseSmoothMode = () => lodBases.smoothMode;

	function getDotsThreshold(): number {
		return chartContext.config.getParam(markId, 'dots.threshold', baseDotsThreshold());
	}

	function getDotsR(): number {
		return chartContext.config.getParam(markId, 'dots.r', baseDotsR());
	}

	function getSmoothWindow(): number {
		return chartContext.config.getParam(markId, 'smooth.window', baseSmoothWindow());
	}

	function getSmoothMode(): SmoothMode {
		return chartContext.config.getParam(markId, 'smooth.mode', baseSmoothMode());
	}

	const smoothParams: readonly ParamDescriptor[] = $derived.by(() => {
		const smooth = smoothRung;
		if (!lodEnabled || !smooth || smooth.destroyed) return [];
		return [
			{
				id: 'smooth.window',
				label: 'smooth',
				get: getSmoothWindow,
				set(value: number | string) {
					const w = Math.max(0, Math.min(100, Math.round(Number(value))));
					if (!Number.isFinite(w)) return;
					chartContext.config.setParam(markId, 'smooth.window', w, baseSmoothWindow());
				},
				range: { min: 0, max: 100, step: 1, bigStep: 5 },
				scrub: {
					step: (wheel) => smooth.adjustResolution(wheel),
					readout: () => smooth.readout(),
					bound: () => smooth.bound()
				},
				summary() {
					const w = getSmoothWindow();
					if (w <= 0) return null;
					const m = getSmoothMode();
					return `${m === 'trailing' ? '←' : m === 'leading' ? '→' : '±'}${w}`;
				}
			},
			{
				id: 'smooth.mode',
				label: 'mode',
				get: getSmoothMode,
				set(value: number | string) {
					chartContext.config.setParam(markId, 'smooth.mode', String(value), baseSmoothMode());
				},
				options: ['centered', 'trailing', 'leading']
			}
		];
	});

	const dotsParams: readonly ParamDescriptor[] = $derived.by(() => {
		const dots = dotsRung;
		if (!lodEnabled || !dots || dots.destroyed) return [];
		return [
			{
				id: 'dots.threshold',
				label: 'dots threshold',
				get: getDotsThreshold,
				set(value: number | string) {
					const t = Math.max(10, Math.min(100, Number(value)));
					if (!Number.isFinite(t)) return;
					chartContext.config.setParam(markId, 'dots.threshold', t, baseDotsThreshold());
				},
				range: { min: 10, max: 100, step: 1, bigStep: 5 }
			},
			{
				id: 'dots.r',
				label: 'dot radius',
				get: getDotsR,
				set(value: number | string) {
					const r = Math.max(0.5, Math.min(20, Number(value)));
					if (!Number.isFinite(r)) return;
					chartContext.config.setParam(markId, 'dots.r', r, baseDotsR());
				},
				range: { min: 0.5, max: 20, step: 0.5, bigStep: 2 }
			}
		];
	});

	const lineParams: readonly ParamDescriptor[] = $derived.by(() => {
		if (smoothParams.length === 0) return dotsParams;
		if (dotsParams.length === 0) return smoothParams;
		return [...smoothParams, ...dotsParams];
	});

	/**
	 * The line's cached params for its lifecycle's MarkParamSurface. Rebuilt only
	 * when `lodEnabled`, `smoothRung`, or `dotsRung` changes — zero allocations
	 * per Shift+scroll wheel event.
	 */
	function ownParams(): readonly ParamDescriptor[] {
		return lineParams;
	}

	function ownDiagnostics(): Partial<MarkLODDiagnostics> {
		const decimation = m4Decimator ? (lodDecimate === true ? 'decimate' : 'auto') : 'off';
		return dotsRung && !dotsRung.destroyed
			? { decimation, dotRadius: dotsRung.dotRadius }
			: { decimation };
	}

	const faceted = !!chartContext.fx;
	const entryLod = $derived(entry.lod);

	// Structural config — gates fidelity/overlay creation
	const lodEnabled = $derived(entryLod !== false);
	const lodDotsEnabled = $derived.by(() => {
		if (entryLod === false) return false;
		const cfg = typeof entryLod === 'object' ? entryLod : {};
		return cfg.dots !== false;
	});
	const lodSmoothEnabled = $derived.by(() => {
		if (isDerived || entryLod === false) return false;
		// A y that is already a window (a rolling average, ours or a field
		// spec's `{ window: ... }`): the overlay would put an aggregate or a
		// window around it, which SQL refuses, so there is none.
		if (channelExprKind(entry.y) === 'window') return false;
		// Connected scatterplots (explicit `order`) can loop back in `x`: 1D y-only
		// smoothing distorts loops and PathTransitionShader assumes monotonic dim.
		if (entry.order != null) return false;
		const cfg = typeof entryLod === 'object' ? entryLod : {};
		return cfg.smooth !== false;
	});
	const lodDecimate = $derived.by(() => {
		if (entryLod === false) return 'auto' as boolean | 'auto';
		const cfg = typeof entryLod === 'object' ? entryLod : {};
		return cfg.decimate ?? ('auto' as boolean | 'auto');
	});
	const lodOnChange = $derived.by(() => {
		if (entryLod === false) return null;
		const cfg = typeof entryLod === 'object' ? entryLod : {};
		return cfg.onLODChange ?? null;
	});

	// M4 created only when LOD is active and decimation isn't disabled, and
	// never for a grid: it reads rows as runs, and a grid has at most one point
	// per bin, so there is nothing to decimate. The layout is the current
	// result's, so a mark whose results cross the padding row limit gains or
	// loses its decimator with them (Lines draws by the layout meanwhile).
	const m4Eligible = $derived.by(() => {
		if (!presence.mounted || !lodEnabled) return false;
		if (lodDecimate === false || faceted) return false;
		if (setup?.rowLayout.kind === 'grid') return false;
		// A binned line's result is a grid unless padding refuses it, which only
		// a result can say: not eligible until one has, or every binned line
		// would build a decimator at mount to drop it on its first result.
		if (isBinExpression(entry.x) && !setup?.dataVersion) return false;
		const xType = chartContext.scaleTypes?.x;
		if (xType === 'log' || xType === 'symlog') return false;
		return true;
	});

	// When LOD is active, DotsRung writes dotRadius directly to the GPU buffer.
	const effectiveDotRadius = $derived.by(() => {
		if (lodEnabled && dotsRung) return 0;
		return entry.dotRadius ?? 0;
	});

	let m4Decimator = $state(null);

	$effect(() => {
		if (m4Eligible && gpuCoordinator?.device) {
			const decimator = new M4Decimator(gpuCoordinator.device, gpuCoordinator);
			m4Decimator = decimator;
			return () => {
				decimator.destroy();
				m4Decimator = null;
			};
		} else {
			m4Decimator = null;
		}
	});

	// --- DENSITY HOST (lazy on MarkLifecycleV2, only while a consumer needs it) ---
	// Not for M4: it decides on the GPU, from the drawn view (M4Decimator).
	// The dots tier and onLODChange read the host's count.
	const needsDensity = $derived(
		presence.mounted && lodEnabled && (lodDotsEnabled || !!lodOnChange)
	);
	const densityHost = $derived(setup?.densityHost ?? null);

	$effect(() => {
		const s = setup;
		const needed = needsDensity;
		untrack(() => {
			if (!s) return;
			if (needed) s.ensureDensity();
			else s.releaseDensity();
		});
	});

	// --- DOTS RUNG (only when dots enabled) ---
	let dotsRung: DotsRung | null = $state(null);

	$effect(() => {
		const enabled = lodDotsEnabled;
		const host = densityHost;
		if (!enabled || !host || !gpuCoordinator) return;
		const rung = new DotsRung(host, gpuCoordinator, getDotsThreshold, getDotsR);
		dotsRung = rung;
		return () => {
			rung.destroy();
			dotsRung = null;
		};
	});

	// --- SMOOTH RUNG ---
	let smoothRung: SmoothRung | null = $state(null);

	$effect(() => {
		const enabled = lodSmoothEnabled;
		if (!enabled) return;
		const rung = new SmoothRung(
			getSmoothWindow,
			getSmoothMode,
			{
				y: () => entry.y,
				x: () => entry.x,
				order: () => entry.order,
				// The line's series, as it groups them (MarkSeries): an object
				// stroke's field, a constant colour none. Read from the stroke
				// itself, an object stroke partitioned by "[object Object]".
				partition: () => markSeries.selectField,
				partitionChannel: () => seriesChannelKey
			},
			(key, val) => {
				if (key === 'window') {
					chartContext.config.setParam(markId, 'smooth.window', val, baseSmoothWindow());
				} else if (key === 'mode') {
					chartContext.config.setParam(markId, 'smooth.mode', val, baseSmoothMode());
				}
			}
		);
		smoothRung = rung;
		return () => {
			rung.destroy();
			smoothRung = null;
		};
	});

	// If the base mark finishes hiding while its smoothing overlay is collapsing back
	// to window 0, the overlay unmounts so no rest will arrive: settle `leaving → off`
	// now so showing the layer later does not resurrect a stale leave.
	$effect(() => {
		if (!presence.mounted && smoothRung?.phase === 'leaving') {
			untrack(() => smoothRung?.overlayAtRest());
		}
	});

	// Report a warning when the author explicitly configured smoothing on a line
	// with an `order` channel, rather than silently dropping `lod.smooth`.
	const smoothOrderWarn = $derived(
		!isDerived &&
			presence.interactive &&
			entryLod !== false &&
			channelExprKind(entry.y) !== 'window' &&
			entry.order != null &&
			getSmoothWindow() > 0
	);
	$effect(() => {
		if (smoothOrderWarn) {
			untrack(() => {
				chartContext.config.report({
					markId,
					kind: 'props:smooth-order',
					severity: 'warning',
					message:
						'draws unsmoothed: lod smoothing is disabled when an explicit order channel is set.'
				});
			});
		} else {
			untrack(() => {
				chartContext.config.resolve(markId, 'props:smooth-order');
			});
		}
	});

	// --- M4 MODE: the GPU picks, per frame ('auto'); `lod.decimate: true` forces it ---
	// (`false` makes no decimator: m4Eligible.)
	$effect(() => {
		m4Decimator?.setDecimationMode(lodDecimate === true ? 'decimate' : 'auto');
	});

	// A passthrough draws only each series' rows around the view, which needs
	// the rows sorted along x; a line in its own order (it can loop back in x)
	// passes every row.
	$effect(() => {
		m4Decimator?.setWindowed(entry.order == null);
	});

	// --- onLODChange fire ---
	// M4's decimate-or-pass decision is the GPU's, per frame, and not
	// reported here: the callback follows the semantic tier (dots).
	let prevDotsVisible = false;
	$effect(() => {
		const onChange = lodOnChange;
		if (!onChange || !densityHost) return;
		const dotsVisible = dotsRung?.active ?? false;
		if (dotsVisible !== prevDotsVisible) {
			prevDotsVisible = dotsVisible;
			const { visibleCount, density } = densityHost.ctx;
			onChange({
				dotRadius: dotsRung?.targetRadius ?? 0,
				visibleCount,
				density,
				smoothingWindow: lodSmoothEnabled ? getSmoothWindow() : 0
			});
		}
	});

	// Configure M4 decimator when chart dimensions or series count change.
	$effect(() => {
		if (!m4Decimator || !chartContext.innerWidth) return;

		let numSeries;
		if (markSeries.selectField) {
			const domain = markSeries.scaleState?.domain;
			if (!domain || domain.length === 0) return;
			numSeries = domain.length;
		} else {
			numSeries = 1;
		}

		const dpr = window.devicePixelRatio || 1;
		const numBins = Math.ceil(chartContext.innerWidth * dpr);
		// The y scale only for the parity page's control; see m4Parity.
		const scaleState = m4Parity.swapScale ? chartContext.yScaleState : chartContext.xScaleState;
		m4Decimator.configure(numBins, numSeries, scaleState?.id ?? null);
	});

	// Tooltip registration — only guard conditions are tracked.
	// The registration body runs in untrack to avoid reactive dependencies
	// on scaleTypes, colorScaleState, etc. that recompute when overlay marks
	// register scale requirements (causing spurious unregister/re-register
	// cycles that clear currentMarkId).
	$effect(() => {
		const tm = chartContext.tooltipManager;
		if (!tm || !entry.tooltip || !setup?.tooltipEnabled || !presence.interactive) return;

		untrack(() => {
			tm.registerMark(
				markId,
				buildTooltipConfig({
					tempTable: setup!.tooltipTableName,
					markType: 'line',
					chartContext,
					channelFields: setup!.channelFieldMap,
					offScaleAxes: setup!.offScaleAxes,
					colorColumn: 'stroke',
					...(entry.by != null && { seriesColumn: 'by', markSeries }),
					// A bin() shows as its range, not as one of its three values.
					...(isBinExpression(entry.x) && { columns: pathDimTooltipColumns('x', entry.x) }),
					markColor,
					proximityAxis: entry.tooltipProximity,
					constantRadius: entry.dotRadius ? Number(entry.dotRadius) : undefined,
					displayFields: resolvedTip.displayFields,
					displayLabels: resolvedTip.displayLabels
				})
			);
		});
		return () => tm.unregisterMark(markId);
	});

	// --- SMOOTHING OVERLAY ---
	// The line steps back while an overlay is away from it or travelling back
	// to it; not before the overlay has first drawn on it (SmoothRung.dimsLine).
	const effectiveGlobalAlpha = $derived(opacity * (smoothRung?.dimsLine ? 0.3 : 1.0));

	// --- The renderer: a lines driver, made once the mark has what it draws ---

	const webGPUContext = getContext<WebGPUCanvasContext>('webgpu-canvas');

	/**
	 * Whether there is something to draw. A boolean of its own, so the effect
	 * below depends on THAT and not on the arrays: a new result is a new array,
	 * and must reach the driver's effects without remaking the driver.
	 */
	const canDraw = $derived(
		Boolean(
			presence.mounted &&
				(setup?.gpuReady || !table) &&
				markColor.ready &&
				markSeries.ready &&
				xData &&
				yData
		)
	);

	/** What the driver draws from: getters, so its effects track the mark's state. */
	const lineInputs: LinesInputs = {
		get markId() {
			return markId;
		},
		get origins() {
			return setup?.gpuOrigins;
		},
		get xData() {
			return xData!;
		},
		get yData() {
			return yData!;
		},
		get seriesData() {
			return seriesData;
		},
		get seriesCount() {
			return markSeries.selectField ? (markSeries.scaleState?.domain?.length ?? 0) : 0;
		},
		get curve() {
			return effectiveCurve;
		},
		get colorValueData() {
			return markColor.data;
		},
		get colorMode() {
			return markColor.colorMode;
		},
		get colorScaleIndex() {
			return markColor.colorScaleIndex;
		},
		get groupIndex() {
			return setup?.groupIndex ?? 0;
		},
		get activitySeriesMode() {
			return markSeries.activityMode;
		},
		get activitySeriesScaleIndex() {
			return markSeries.activityScaleIndex;
		},
		get constantColor() {
			return markColor.constantColor;
		},
		get strokeWidth() {
			return entry.strokeWidth ?? 2;
		},
		get dotRadius() {
			return effectiveDotRadius;
		},
		get globalAlpha() {
			return effectiveGlobalAlpha;
		},
		get facetData() {
			return setup?.facetData;
		},
		get dataVersion() {
			return setup?.dataVersion || 0;
		},
		get m4Decimator() {
			return m4Eligible ? m4Decimator : null;
		},
		get rebinSource() {
			return setup?.rebinSource ?? null;
		},
		get dotsRung() {
			return dotsRung;
		},
		// In rowsVersion's units: a param's change can land too (a Shift+scroll scrub).
		get landsFor() {
			return setup?.rowsLandFor ?? 0;
		},
		get rowsVersion() {
			return setup?.rowsVersion || 0;
		},
		get onRest() {
			return chartContext.config.hasRestListener(markId) ? reportRest : null;
		}
	};

	/**
	 * The store says a commit's rows are at rest. That is this mark's news
	 * only when those rows are its query's as it is now: a result of the
	 * query before (another smoothing window, still in flight when the window
	 * changed) comes to rest too, and is not what is waited for.
	 *
	 * Untracked. The store says a commit's rest from inside the commit when
	 * nothing travels (a first result, rows handed straight on), which is
	 * inside the line driver's own effect: read tracked, that effect would
	 * follow this mark's query parts and the rung's state, and write its rows
	 * again on every change of the smoothing window, before the new ones
	 * have arrived.
	 */
	function reportRest(): void {
		untrack(() => {
			if (setup?.resultIsCurrent) chartContext.config.notifyRest(markId);
		});
	}

	let lines = $state.raw<LinesDriver | null>(null);
	// The curve is compiled into the shader: another curve is another driver.
	// Only that and `canDraw` are read here; the driver is made untracked, and
	// its own effects (this one's children) track what they read.
	$effect(() => {
		if (!canDraw) return;
		void effectiveCurve;
		const driver = untrack(() =>
			linesDriver({ chartContext, webGPUContext, gpuCoordinator }, lineInputs)
		);
		lines = driver;
		return () => {
			driver.destroy();
			if (lines === driver) lines = null;
		};
	});

	// --- DERIVED SMOOTHING LAYER ---
	// Mounted on ChartConfig (rendered by ChartContainer alongside static marks)
	// so smoothing uses the shared derived-layer + MarkHandoff infrastructure
	// without self-importing LineMark.
	const showSmoothOverlay = $derived(Boolean(canDraw && smoothRung?.mounted && smoothRung.node));
	$effect(() => {
		const rung = smoothRung;
		if (!showSmoothOverlay || !rung) return;
		// The line's own width: at window 0 the overlay IS the line, so
		// mounting it there and taking it down there change nothing drawn.
		// It stands out by its strength, over a line stepped back to 30 %.
		const derivedId = untrack(() => {
			// Retain the last live RollingAvgNode across the single flush between
			// `leaving → off` (which clears `rung.node`) and this effect's cleanup
			// unmounting the derived layer, so the overlay never receives `y = null`.
			let lastNode = rung.node;
			return chartContext.config.mountDerivedLayer({
				id: `${markId}:smooth`,
				mark: 'line',
				parentId: markId,
				onRest: () => rung.overlayAtRest(),
				props: () => {
					if (rung.node) lastNode = rung.node;
					return {
						table: entry.table,
						selection: entry.selection,
						selectionResponse: entry.selectionResponse,
						nulls: entry.nulls,
						holdsEntrance: false,
						x: entry.x,
						y: rung.node ?? lastNode,
						stroke: entry.stroke,
						by: entry.by,
						order: entry.order,
						scheme: entry.scheme,
						curve: effectiveCurve,
						strokeWidth: entry.strokeWidth ?? 2,
						preferredXScaleType: entry.preferredXScaleType,
						preferredYScaleType: entry.preferredYScaleType,
						tooltip: false,
						lod: false
					};
				}
			});
		});
		return () => {
			chartContext.config.unmountDerivedLayer(derivedId);
		};
	});

	onDestroy(() => {
		dotsRung?.destroy();
		smoothRung?.destroy();
		m4Decimator?.destroy();
		lifecycle.destroy();
		// The chart takes back what the mark contributed (extents, requirements).
		chartContext.unregisterMark(markId);
		gpuCoordinator?.releaseRetained(markId);
	});
</script>
