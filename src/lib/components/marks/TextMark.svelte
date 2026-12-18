<script lang="ts">
	import { inheritSelectBins, takesPartInBins } from '$lib/config/same-chart';
	import { getContext, onDestroy, untrack } from 'svelte';
	import { MarkLifecycleV2 } from './lifecycle/MarkLifecycleV2.svelte';
	import { LifecycleMount, createMarkPresence } from './lifecycle/mount-lifecycle.svelte';
	import { SCALE_PRIORITIES } from '$lib/scales/ScalePriorities';
	import {
		buildSelectFromChannels,
		resolveChannel,
		resolveChannelData,
		toFloat32,
		computeInstanceCount,
		buildTooltipConfig,
		MarkColor,
		inferMarkScaleType,
		generateMarkId,
		resolveTip
	} from './utils';
	import { buildReactiveConfig } from './utils/reactive-config';
	import { textsDriver, type TextsDriver, type TextsInputs } from '../rendering/TextsDriver.svelte';
	import { TextSlots, withFacetKeys } from '$lib/gpu/text/TextSlots';
	import { ATLAS_MAX_ENTRIES } from '$lib/gpu/text/atlas-bindings';
	import { entityClockKey } from '$lib/animation/EntityClock';
	import { channelExprKind } from '$lib/sql/expression-utils';
	import { column as sqlColumn } from '@uwdata/mosaic-sql';
	import { resultColumns, type EntityInput, type EntityResult } from '../rendering/entity-morph';
	import { ENTITY_CHANNEL } from './lifecycle/query-builder';
	import type { TextAtlas, TextStyle } from '$lib/gpu/text/TextAtlas.svelte';
	import type {
		FieldRef,
		BaseMarkProps,
		ContinuousScaleTypeProps,
		ChartContext,
		WebGPUCanvasContext
	} from '$lib/types';
	import type { QueryEngine } from '$lib/query-engine/QueryEngine';
	import type { GPUCoordinator } from '$lib/gpu/GPUCoordinator.svelte';
	import type { FilterGroupRegistry } from '$lib/query-engine/FilterGroupRegistry.svelte';
	import type { ScaleRegistry } from '$lib/scales/ScaleRegistry.svelte';

	/**
	 * Text, drawn on the GPU. Each row's string is rasterized once into the
	 * chart's text atlas (gpu/text/TextAtlas.svelte.ts) and drawn as a quad at
	 * its position (rendering/TextsDriver.svelte.ts), so labels travel with the data
	 * through every morph and reorder, in the same frame as the marks they
	 * label, with no per-frame work on the main thread.
	 *
	 * A canvas mark: place it as a child of `<ChartContainer>`, next to the
	 * marks it labels. Needs HTML-in-Canvas (Chrome 157+).
	 */

	interface Props extends BaseMarkProps, ContinuousScaleTypeProps {
		x: FieldRef;
		y: FieldRef;
		text: FieldRef;
		fill?: FieldRef | null;
		fontSize?: number;
		fontWeight?: string;
		fontFamily?: string | null;
		dx?: number;
		dy?: number;
		textAnchor?: 'start' | 'middle' | 'end';
		lineAnchor?: 'top' | 'middle' | 'bottom';
		rotate?: number;
		format?: (value: unknown) => string;
		/**
		 * One label an entity, travelling with the entity's dots (DotsMark's
		 * `by`) on the chart's clock for them. For now when `text` is this
		 * column itself, of a table's own rows (no aggregate): each label is
		 * the entity's value, and at most a chart's text atlas of them (4096)
		 * are drawn. Otherwise the mark's rows are drawn, and it says so.
		 */
		by?: string | null;
	}

	let {
		table,
		selection = undefined,
		selectionResponse = undefined,
		nulls = undefined,
		holdsEntrance = undefined,
		contributeDomain = undefined,
		x,
		y,
		text,
		fill = null,
		scheme,
		fontSize = 12,
		fontWeight = 'normal',
		fontFamily = null,
		dx = 0,
		dy = 0,
		textAnchor = 'middle',
		lineAnchor = 'middle',
		rotate = 0,
		format = String,
		by = null,
		limit,
		preferredXScaleType = null,
		preferredYScaleType = null,
		transforms = [],
		sort = null,
		domain = null,
		tooltip = false,
		tooltipProximity,
		tip = undefined,
		hidden = false,
		_markId = undefined
	}: Props = $props();

	const webGPUContext = getContext<WebGPUCanvasContext | undefined>('webgpu-canvas');
	const textAtlas = getContext<TextAtlas | undefined>('text-atlas');
	if (!webGPUContext || !textAtlas) {
		throw new Error(
			'TextMark draws on the GPU: place it as a child of <ChartContainer>, next to the marks it labels.'
		);
	}

	const markId = _markId ?? generateMarkId('text');
	// Held from mount, as other marks do in ChartConfig.registerMark: TextMark
	// has no config entry, and its lifecycle is built later.
	if (untrack(() => table) && untrack(() => holdsEntrance) !== false && !untrack(() => hidden)) {
		getContext<ChartContext>('chart').config?.entrance.hold(markId);
	}
	const queryEngine = getContext<QueryEngine>('query-engine');
	const chartContext = getContext<ChartContext>('chart');
	const gpuCoordinator = getContext<GPUCoordinator | undefined>('gpu-coordinator') ?? null;
	const filterGroups = getContext<FilterGroupRegistry>('filter-groups');
	const scaleRegistry = getContext<ScaleRegistry>('scale-registry');

	// --- Scale Type Inference ---
	const effectiveXScaleType = $derived.by(() => inferMarkScaleType(x, table, preferredXScaleType));
	const effectiveYScaleType = $derived.by(() => inferMarkScaleType(y, table, preferredYScaleType));

	/** Whether either axis is a band or point axis, as the mark infers it or the chart resolved it. */
	const BAND_AXES = new Set(['band', 'point']);
	const onBandAxis = $derived(
		BAND_AXES.has(effectiveXScaleType ?? '') ||
			BAND_AXES.has(effectiveYScaleType ?? '') ||
			BAND_AXES.has(chartContext.scaleTypes?.x ?? '') ||
			BAND_AXES.has(chartContext.scaleTypes?.y ?? '')
	);

	const presence = createMarkPresence({
		markId,
		chartContext,
		intent: () => !hidden
	});

	// --- Color ---

	const markColor = new MarkColor(
		() => fill,
		() => scheme,
		'fill',
		() => table,
		() => setup,
		scaleRegistry,
		chartContext,
		() => !presence.mounted,
		() => presence.interactive
	);

	// --- Setup Lifecycle ---
	const lifecycle = new LifecycleMount({
		markId,
		chartContext,
		gpuCoordinator,
		track: () => {
			void config;
			void scaleGeneration;
			// Its filter group: read once, when the lifecycle is built.
			void selection;
		},
		hidden: () => !presence.mounted,
		create: () =>
			table && effectiveXScaleType && effectiveYScaleType && queryEngine
				? new MarkLifecycleV2(
						config,
						reactiveConfig,
						queryEngine,
						chartContext,
						markId,
						filterGroups.get(selection as string | undefined),
						{
							// Its columns only as labels one an entity: it draws no table's rows.
							residentRows: () => byMode === 'resident',
							residentAs: 'entities',
							entitiesAtMost: ATLAS_MAX_ENTRIES,
							entitiesFromResult: byMode === 'queried'
						}
					)
				: null
	});
	const setup = $derived(lifecycle.current);
	/** The page's text colour at the canvas, followed through theme switches (TextAtlas.watchColor). */
	const pageText = textAtlas.watchColor('currentColor', webGPUContext.getTextColor());
	/** No fill: the page's text colour at the canvas, as SVG text's currentColor was. */
	const constantColor = $derived(fill == null ? pageText.rgba : markColor.constantColor);

	// --- Config ---

	// Three steps, so a change elsewhere in the chart stops at the grid's string
	// (inheritSelectBins): the select, its inherited grid, the select with it.
	const rawSelect = $derived(
		buildSelectFromChannels({
			x,
			y,
			text,
			...(markColor.selectField && { fill: markColor.selectField })
		})
	);
	const binGrid = $derived(
		chartContext.config.binInheritanceFor(table, rawSelect, takesPartInBins(transforms))
	);
	const channelSelect = $derived(inheritSelectBins(rawSelect, binGrid));
	const resolvedTip = $derived(resolveTip(tip, channelSelect));

	/**
	 * How `by` is drawn: a label an entity, travelling with the entity's dots
	 * on the chart's clock for them. `resident`: text is the entity, of a
	 * table's own rows, drawn from its columns. `grouped`: a channel
	 * aggregates, its query grouped by the entity. `queried`: other text, of a
	 * table's own rows, drawn from its query's rows. null: no `by`.
	 */
	const byMode = $derived.by((): 'resident' | 'grouped' | 'queried' | null => {
		if (!by || !table) return null;
		const select = { ...channelSelect, ...resolvedTip.extraSelect };
		if (Object.values(select).some((value) => channelExprKind(value) === 'aggregate')) {
			return 'grouped';
		}
		return text === by ? 'resident' : 'queried';
	});
	/**
	 * Whether each entity's label is its own value, fixed for a table version,
	 * read once; else a string a row of each result, staged as rows' are.
	 */
	const staticLabels = $derived(text === by);

	const config = $derived({
		markType: 'text',
		supportedScaleTypes: {
			x: ['linear', 'band', 'point', 'time', 'log', 'symlog'],
			y: ['linear', 'band', 'point', 'time', 'log', 'symlog']
		},
		scaleRequirements: {
			x: effectiveXScaleType
				? { type: effectiveXScaleType, priority: SCALE_PRIORITIES.ACCEPT }
				: null,
			y: effectiveYScaleType
				? { type: effectiveYScaleType, priority: SCALE_PRIORITIES.ACCEPT }
				: null
		},
		inferredScaleColumns: { x, y },
		table,
		transforms,
		select: { ...channelSelect, ...resolvedTip.extraSelect },
		// A time x or y counts from an origin near the view, exact at any zoom
		// (on time bins, from their exact edges), and the commit says it. Not
		// beside a band axis: the labels then travel between categories, and a
		// morph across two origins would mix them.
		exactTime: !onBandAxis,
		by: byMode ? by : null
	});

	const reactiveConfig = buildReactiveConfig({
		get sort() {
			return sort;
		},
		get selectionResponse() {
			return selectionResponse;
		},
		get nulls() {
			return nulls;
		},
		get holdsEntrance() {
			return holdsEntrance;
		},
		get contributeDomain() {
			return contributeDomain;
		},
		get limit() {
			return limit;
		},
		get domain() {
			return domain;
		},
		get tip() {
			return tip;
		},
		get tooltip() {
			return tooltip;
		}
	});

	// Rebuild only when a scale is replaced, not on its first resolution.
	let scaleGeneration = $derived(chartContext.scaleGeneration);

	let instanceCount = $derived(computeInstanceCount(setup?.data, x, y));

	// --- Positions, as the GPU reads them (band channels as identity ids) ---

	// A time bin's exact edges less the origin (MarkLifecycleV2.edgeData);
	// else the rows as an array.
	const xArray = () =>
		resolveChannelData({
			value: x,
			channel: 'x',
			dataAccessor: setup?.data,
			instanceCount,
			scaleState: chartContext.xScaleState,
			scaleType: setup?.actualXScaleType || chartContext.scaleTypes?.x,
			markId
		});
	const yArray = () =>
		resolveChannelData({
			value: y,
			channel: 'y',
			dataAccessor: setup?.data,
			instanceCount,
			scaleState: chartContext.yScaleState,
			scaleType: setup?.actualYScaleType || chartContext.scaleTypes?.y,
			markId
		});
	const xData = $derived.by(() => (setup ? setup.edgeData('x', xArray) : xArray()));
	const yData = $derived.by(() => (setup ? setup.edgeData('y', yArray) : yArray()));

	// --- Strings → atlas slots, per data change ---

	/**
	 * Each row's formatted string, or null for a row that draws nothing: no
	 * text, or no position. Formatting happens here, once per data change.
	 */
	const labels = $derived.by((): (string | null)[] | null => {
		if (!instanceCount) return null;
		// Drawn one an entity with its own value: those are read once (entityLabels).
		if (staticLabels && setup?.entities) return null;
		const raw = (channel: 'x' | 'y' | 'text', value: FieldRef) =>
			resolveChannel({ value, channel, dataAccessor: setup?.data, instanceCount });
		const texts = raw('text', text);
		const xs = raw('x', x);
		const ys = raw('y', y);
		if (!texts || !xs || !ys) return null;
		const out = new Array<string | null>(instanceCount);
		for (let i = 0; i < instanceCount; i++) {
			const t = texts[i];
			out[i] = t == null || t === '' || xs[i] == null || ys[i] == null ? null : String(format(t));
		}
		return out;
	});

	const style: TextStyle = $derived({ fontSize, fontWeight, fontFamily });

	/**
	 * The rows' atlas slots: new strings are staged, and the rows switch to
	 * them once they are painted (gpu/text/TextSlots.ts), so no label blinks
	 * out while its new string waits for the atlas.
	 */
	const textSlots = new TextSlots(textAtlas);
	let slotData = $state<Float32Array | null>(null);
	let staged = $state(0);
	/** The result the slots were last staged for (`setup.data`), and the one `slotData` follows the rows of. */
	let stagedFor: unknown = null;
	let slotsFor = $state.raw<unknown>(null);
	$effect(() => {
		const rows = labels;
		const s = style;
		const data = setup?.data ?? null;
		// Drawn one an entity from a result: a row's key is its entity's slot.
		const entitySlots =
			setup?.entities && !setup.entities.slots
				? toFloat32(data?.getColumn(ENTITY_CHANNEL) ?? null, `${markId}:${ENTITY_CHANNEL}`)
				: null;
		// A row's key: its category's id on the band axis it is aligned on, if any
		// (a time bin's by its exact edge, the same whatever the GPU origin), and
		// in a facet grid its facet too (withFacetKeys). Never a column on the GPU.
		const band = setup?.alignedBand;
		const ids = setup?.bandIds ?? (band === 'x' ? xData : band === 'y' ? yData : null);
		const keys =
			entitySlots ??
			withFacetKeys(
				ids instanceof Float32Array || ids instanceof Float64Array ? ids : null,
				setup?.facetData
			);
		untrack(() => {
			stagedFor = data;
			const interim = textSlots.stage(rows, s, keys);
			if (interim) {
				slotData = interim;
				slotsFor = data;
			} else if (textSlots.current) {
				// No row changed: what is drawn follows these rows too.
				slotsFor = data;
			}
			staged++;
		});
	});
	$effect(() => {
		void staged;
		void textAtlas.paintVersion;
		untrack(() => {
			// A string a row, drawn one an entity: an entity that leaves shows its
			// old string while it fades, so it is held until the travel lands.
			const committed = textSlots.commit(!!byMode && !staticLabels && !!setup?.entities);
			if (committed) {
				slotData = committed;
				slotsFor = stagedFor;
			}
		});
	});

	// --- Labels one an entity (`by`): each the entity's value, by slot ---

	/** The table's columns, while they are drawn one an entity (MarkLifecycleV2.resident). */
	const resident = $derived(setup?.resident ?? null);

	/**
	 * What the driver gathers each entity's label from: the table's columns, or
	 * a result's rows (with each row's atlas slot, where the strings are the
	 * result's); null: rows are drawn.
	 */
	const entities = $derived.by((): EntityInput | EntityResult | null => {
		const draw = setup?.entities;
		if (!byMode || !draw) return null;
		// As many as a chart's atlas has labels: no slot past them is gathered.
		const count = Math.min(draw.count, ATLAS_MAX_ENTRIES);
		if (draw.slots) {
			if (!resident) return null;
			const { x: rx, y: ry, fill: rf } = resident.columns;
			return {
				key: draw.key,
				count,
				rows: draw.rows,
				slots: draw.slots,
				columns: { x: rx!, y: ry!, ...(rf && { fill: rf }) },
				test: draw.test,
				origins: setup!.gpuOrigins
			};
		}
		const data = setup!.data;
		// A string a row: its atlas slots must be this result's, or it waits.
		if (!staticLabels && slotsFor !== data) return null;
		const result = resultColumns(draw.rows, {
			slots: toFloat32(data?.getColumn(ENTITY_CHANNEL) ?? null, `${markId}:${ENTITY_CHANNEL}`),
			x: xData,
			y: yData,
			...(markColor.colorMode === 1 && { fill: markColor.data }),
			...(!staticLabels && { label: slotData })
		});
		if (!result) return null;
		const { slots, ...columns } = result;
		return {
			key: draw.key,
			count,
			slots,
			columns,
			origins: setup!.gpuOrigins,
			lands: setup!.landsFor > 0
		};
	});

	/** The entities' values, entity i's at i (QueryEngine.entityLabels), and what they are of. */
	let entityValues = $state.raw<{ key: string; values: readonly unknown[] } | null>(null);
	// Read once a table version: pushed out of Svelte to the database.
	$effect(() => {
		const input = entities;
		if (!input || !table || !by || !staticLabels) return;
		const key = entityClockKey(input.key);
		if (entityValues?.key === key) return;
		const source = table;
		const expr = sqlColumn(by).toString();
		// A table's rows by first rowid; a grouped query's from the slot table it
		// joins (of a view or a file alike).
		const read = byMode === 'resident' ? queryEngine.entityLabels : queryEngine.slotLabels;
		// An answer for entities no longer drawn is not taken.
		let stale = false;
		untrack(() => {
			read.call(queryEngine, source, expr, input.count).then(
				(values) => {
					if (!stale) entityValues = { key, values };
				},
				// Not read: no labels, and the next table version asks again.
				() => {}
			);
		});
		return () => {
			stale = true;
		};
	});

	/** Each entity's label, formatted once a table version; null while they are not read. */
	const entityLabels = $derived.by((): (string | null)[] | null => {
		const input = entities;
		const known = entityValues;
		if (!input || !staticLabels || !known || known.key !== entityClockKey(input.key)) return null;
		return known.values.map((value) =>
			value == null || value === '' ? null : String(format(value))
		);
	});

	/** The entities' atlas slots, staged as the rows' are (TextSlots), the instance being the entity. */
	const entityTextSlots = new TextSlots(textAtlas);
	let entitySlotData = $state<Float32Array | null>(null);
	let entityStaged = $state(0);
	$effect(() => {
		const labelsOfEntities = entityLabels;
		const s = style;
		untrack(() => {
			const interim = entityTextSlots.stage(labelsOfEntities, s, null);
			if (interim) entitySlotData = interim;
			entityStaged++;
		});
	});
	$effect(() => {
		void entityStaged;
		void textAtlas.paintVersion;
		untrack(() => {
			const committed = entityTextSlots.commit();
			if (committed) entitySlotData = committed;
		});
	});

	// Tooltip registration — guard conditions are tracked; registration body
	// runs in untrack() to avoid reactive deps on scaleTypes/colorScaleState
	// that cause spurious unregister/re-register cycles.
	$effect(() => {
		const tm = chartContext.tooltipManager;
		if (!tm || !tooltip || !setup?.tooltipEnabled || !presence.interactive) return;
		untrack(() => {
			tm.registerMark(
				markId,
				buildTooltipConfig({
					tempTable: setup!.tooltipTableName,
					markType: 'text',
					chartContext,
					channelFields: setup!.channelFieldMap,
					offScaleAxes: setup!.offScaleAxes,
					colorColumn: 'fill',
					bandAxes: { x: true, y: true },
					markColor,
					proximityAxis: tooltipProximity,
					displayFields: resolvedTip.displayFields,
					displayLabels: resolvedTip.displayLabels
				})
			);
		});
		return () => tm.unregisterMark(markId);
	});

	// --- The renderer: a driver, made once the mark has what it draws ---

	/** What the driver draws from: getters, so its effects track the mark's state. */
	const textsInputs: TextsInputs = {
		markId,
		get ready() {
			return scalesReady;
		},
		get empty() {
			// A result is there and has no rows. No result yet (data null) is a
			// gap, through which what was drawn stays.
			return !!setup?.data && instanceCount === 0;
		},
		get xData() {
			return xData;
		},
		get yData() {
			return yData;
		},
		get slotData() {
			return entities && staticLabels ? entitySlotData : slotData;
		},
		get entities() {
			return entities;
		},
		onEntitiesLanded(result) {
			const label = result.columns.label;
			if (label) textSlots.landed(label);
		},
		get entitiesPending() {
			// Or its columns are not all there.
			return !!byMode && (!setup || setup.entitiesPending || (!!setup.entities && !entities));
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
		get constantColor() {
			return constantColor;
		},
		get textAnchor() {
			return textAnchor;
		},
		get lineAnchor() {
			return lineAnchor;
		},
		get dx() {
			return dx;
		},
		get dy() {
			return dy;
		},
		get rotate() {
			return rotate;
		},
		get dataVersion() {
			return setup?.dataVersion || 0;
		},
		get landsFor() {
			return setup?.landsFor ?? 0;
		},
		get bandAxis() {
			return setup?.alignedBand ?? null;
		},
		// A time-binned band's rows by their exact edges, and each axis's GPU
		// origin: the lifecycle's, for every mark alike.
		get bandIds() {
			return setup?.bandIds ?? null;
		},
		get origins() {
			return setup?.gpuOrigins;
		},
		get facetData() {
			return setup?.facetData ?? null;
		},
		get rowsHaveFacets() {
			return !!table;
		}
	};

	/**
	 * Whether there is something to draw. A boolean of its own, so the effect
	 * below depends on THAT and not on the arrays: a new result is a new array,
	 * and must reach the driver's effects without remaking the driver.
	 */
	const canDraw = $derived(
		!!(
			presence.mounted &&
			(setup?.gpuReady || !table) &&
			markColor.ready &&
			((xData && yData) || entities) &&
			(entities && staticLabels ? entitySlotData : slotData)
		)
	);

	/**
	 * Whether the scales the mark draws with are ready: the driver commits only
	 * then, and keeps drawing what it last committed meanwhile.
	 */
	const scalesReady = $derived((setup?.gpuReady || !table) && markColor.ready);

	let texts = $state.raw<TextsDriver | null>(null);
	/**
	 * Whether the mark has a driver: from when it can first draw until it is
	 * unmounted or hidden, NOT whenever `canDraw` dips. A lifecycle replaced
	 * (another scale type, another x) leaves its inputs missing for a few
	 * frames, and the driver keeps drawing what it last committed through the
	 * gap, as DotsMark's does. A result with no rows is not a gap: `empty`.
	 */
	const keepDriver = $derived(presence.mounted && (canDraw || texts !== null));
	// Only `keepDriver` is read here; the driver is made untracked, and its own
	// effects (this one's children) track what they read. Before onDestroy: the
	// driver retains its renderer by mark id, which onDestroy then releases.
	// Setting `texts` below leaves `keepDriver` true, so this does not run
	// again for it.
	$effect(() => {
		if (!keepDriver) return;
		const driver = untrack(() =>
			textsDriver({ chartContext, webGPUContext, gpuCoordinator }, textsInputs)
		);
		texts = driver;
		return () => {
			driver.destroy();
			if (texts === driver) texts = null;
		};
	});

	onDestroy(() => {
		textSlots.destroy();
		entityTextSlots.destroy();
		textAtlas.unwatchColor(pageText);
		lifecycle.destroy();
		// The chart takes back what the mark contributed (extents, requirements)
		// and releases its entrance hold.
		chartContext.unregisterMark(markId);
		gpuCoordinator?.releaseRetained(markId);
	});
</script>
