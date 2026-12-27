// src/lib/interactors/TooltipManager.svelte.ts

import type { OtherRowStats } from '$lib/components/marks/lifecycle/other-rows.svelte';
import type { QueryEngine } from '$lib/query-engine/QueryEngine';
import type { ContinuousScaleState, D3Scale, D3BandScale, ScaleStateInstance } from '$lib/types';
import type { Pick as RowPick, PickRequest, PickSource } from '$lib/gpu/Picks';
import { isTemporalType } from '$lib/scales/category-format';
import type { ValueFormat } from '$lib/scales/LinearScaleState.svelte';
import type { TimeScaleState } from '$lib/scales/TimeScaleState.svelte';
import type { BandScaleState } from '$lib/scales/BandScaleState.svelte';
import type { DimValue } from '$lib/query-engine/categorical-identity';
import { binRangeText } from '$lib/components/charts/readout-format';
import { binValueResolution } from '$lib/scales/point-format';
import { isTemporalScale } from '$lib/scales/scale-categories';
import type { MarkParamSurface } from '$lib/lod/param-types';
import type { ChartConfig } from '$lib/config/ChartConfig.svelte';
import { NO_TYPES, temporalColumns, type FieldTypes } from './temporal-columns';

type DataRow = Record<string, unknown>;

/**
 * Pixels per data unit at `value`: the scale's slope there, from the data
 * values one pixel to either side. On a linear scale it is the scale's own.
 * On a log or symlog one it is the local slope, which the step to "the value
 * plus one" misses by orders of magnitude below 1 (from 0.001 that step
 * spans three decades). 0 where the scale does not move.
 */
export function pxPerUnitAt(
	scale: { (value: number): number; invert?: (px: number) => unknown },
	value: number
): number {
	const at = scale(value);
	const span = Math.abs(Number(scale.invert!(at + 1)) - Number(scale.invert!(at - 1)));
	return span > 0 ? 2 / span : 0;
}

export interface MatchedPoint {
	screenX: number | null;
	screenY: number | null;
	color: string | null;
}

/** The hover's box, in data units on each axis it applies to: null where it does not. */
export interface TooltipBox {
	x: [number, number] | null;
	y: [number, number] | null;
}

/**
 * A mark whose rows are its table's own (drawn from resident columns): the
 * lookup reads the table itself, through the mark's own query, rather than a
 * copy of its rows. `from` is that query for a box, the box on the table's
 * columns so the scan can skip what it excludes, or null when the mark draws
 * a result again and its `tempTable` holds the rows.
 */
export interface TooltipSource {
	from(box: TooltipBox): string | null;
}

/**
 * A mark whose hovered row is found on the GPU, among the shapes it drew
 * (gpu/Picks): a grouped bar or dot, a violin's bar, whose place only the GPU
 * works out, or one of many dots. No table is searched: the row is read from the
 * result in memory, or fetched by its number.
 */
export interface TooltipPick {
	/** How far from the pointer a row may be, CSS px. */
	reach: number;
	/** What the mark has on screen; null: nothing. */
	source: () => PickSource | null;
	/**
	 * Row `row` of `rows` (a pick's answer), its columns by channel, as a lookup
	 * gives them; null: it cannot be read any more. `hover`: for one, or a click.
	 */
	row: (
		rows: unknown,
		row: number,
		hover: boolean
	) => Promise<{ row: DataRow; types: FieldTypes } | null>;
}

/** The chart's picks, as the manager asks for them. */
export interface ChartPicks {
	request(pick: Omit<PickRequest, 'chartId'>): RowPick;
	/** Whether nothing moves the chart's shapes. */
	atRest(): boolean;
}

interface TooltipMarkRegistration {
	tempTable: string;
	source?: TooltipSource;
	pick?: TooltipPick;
	markType: string;
	scaleTypes: { x: string; y: string };
	channelFields?: Record<string, string>;
	/** The step of a channel's numeric bins now, null when it has none: a getter, as a rebin changes it. */
	binStep?: (channel: string) => number | null;
	/** Axes the mark's values are not in the units of (a stack with offset 'expand'). */
	offScaleAxes?: { x: boolean; y: boolean };
	columns?: {
		xLow?: string | number;
		xHigh?: string | number;
		yLow?: string | number;
		yHigh?: string | number;
		x?: string;
		y?: string;
	};
	colorColumn?: string;
	constantColor?: string;
	/**
	 * Display-ordered category strings per band axis, present only for the axis
	 * a mark declares as its band axis. A SNAPSHOT, taken inside untrack() at
	 * register time — so it is used as a gate (does this mark have a band axis
	 * here?) and NEVER as a lookup — decoding a channel value to a category is
	 * BandScaleState.categoryAt, which reads the live domain. See the BAND
	 * IDENTITY section below.
	 */
	bandDomains?: Record<string, DimValue[]>;
	colorDomain?: string[];
	colorScaleState?: {
		/** The type of its categories in SQL (ColorScaleState.categoryType). */
		readonly categoryType?: string | null;
		getColor: (value: unknown) => string | null;
		/** The colour by identity id, where the scale has identity: an Other bucket's, a NULL's. */
		getColorById?: (id: number) => string;
		readonly identity?: unknown;
		/** The field its categories are of. */
		readonly identityKey?: string | null;
	};
	/** A `by` channel separate from colour, decoded through its own scale. */
	seriesColumn?: string;
	seriesScaleState?: {
		categoryAt?(id: number): unknown;
		readonly categoryType?: string | null;
		readonly identityKey?: string | null;
	} | null;
	sizeScaleState?: { getRenderedRadius: (value: number) => number };
	constantRadius?: number;
	displayFields?: string[] | null;
	/** Labels shown in place of display field names (a labeled tip field). */
	displayLabels?: Record<string, string> | null;
	/**
	 * What an Other bar's point holds, for the tooltip to add its rows; read at
	 * display time, so a selection that changes under the pointer shows at once.
	 */
	otherStats?: (point: DataRow) => OtherRowStats | null;
	/** What the mark adds to a row looked up, by its channels, before it is named and shown. */
	complete?: (row: DataRow) => DataRow;
	proximityAxis: 'x' | 'y' | 'xy';
	enabled: boolean;
}

interface ScaleProvider {
	xScale: D3Scale | null;
	yScale: D3Scale | null;
	xScaleState: ScaleStateInstance | null;
	yScaleState: ScaleStateInstance | null;
	/** The chart axis's tickFormat, which its tooltip formats values in too: the scale keeps none. */
	axisFormat?(axis: 'x' | 'y'): ValueFormat | null;
}

interface QueryResult {
	markId: string;
	config: TooltipMarkRegistration;
	rows: DataRow[];
	/** The rows' date and time columns (temporalColumns). */
	types: FieldTypes;
	/** Read from the table itself (TooltipSource): its colours are the column's values, not ids. */
	raw: boolean;
	/** Where a picked row is drawn, CSS px in the plot. */
	place?: { x: number; y: number };
}

/** A lookup: its SQL, and whether it reads the table itself (TooltipSource) rather than a copy. */
interface Lookup {
	sql: string;
	raw: boolean;
}

/** How far the pointer may move from a hover to a click, CSS px, for what was found there to be under both. */
const CLICK_DRIFT = 3;

/** What a tooltip's swatch is coloured by: a colour scale, as TooltipMarkRegistration holds one. */
type TooltipColorScale = NonNullable<TooltipMarkRegistration['colorScaleState']>;

/**
 * The colour of a hovered row's swatch, as its mark draws it.
 *
 * By the row's id where its colour column carries one (a scale with
 * identity, a query that is not raw): the only way to an Other bucket's
 * colour, whose label is no value. A NULL row's id is -1 (the join to its
 * dim matches no NULL), which the shader draws in the null colour, and so
 * does this. A raw query's colour column holds the data's own value, which
 * is no id: by value then, as for a scale without identity, a NULL (or a
 * continuous scale's NaN) included. With no colour value, the mark's
 * constant colour.
 */
export function tooltipRowColor(row: {
	scale: TooltipColorScale | null;
	colorId: unknown;
	colorValue: unknown;
	raw: boolean;
	constantColor: string | null;
}): string | null {
	const { scale, colorId, colorValue, raw, constantColor } = row;
	if (scale?.identity && scale.getColorById && !raw && typeof colorId === 'number') {
		return colorId < 0 ? scale.getColor(null) : scale.getColorById(colorId);
	}
	if (colorValue !== undefined && scale) return scale.getColor(colorValue) ?? null;
	return constantColor;
}

/**
 * TooltipManager - DB-first tooltip query service.
 *
 * Queries DuckDB temp tables (written by MarkLifecycle) to find the nearest
 * data point(s) to the cursor. Returns multiple co-located points when they
 * share the same (or nearly same) position — e.g., multi-series lines at the
 * same x, or overlapping dots in a dense scatter plot.
 *
 * Driven by GPUCoordinator's animation loop via tick() — no separate RAF.
 * Skips tooltip queries when scales are animating (pan/zoom).
 *
 * Created per-chart and made available via Svelte context.
 */
export class TooltipManager {
	#queryEngine: QueryEngine;
	#scaleProvider: ScaleProvider;
	#chartConfig: ChartConfig | null;
	#marks: Map<string, TooltipMarkRegistration> = new Map();
	#queryPending: boolean = false;
	#pendingX: number | null = null;
	#pendingY: number | null = null;
	#hasPending: boolean = false;
	#cursorActive: boolean = false;
	#suppressUntil: number = 0;
	#stickyCategory: unknown = null;
	/** The chart's picks; null where there is no GPU (a test). */
	#picks: ChartPicks | null;
	/** How many registered marks are picked. */
	#picked = 0;
	/** The pointer's place in the plot, CSS px. */
	#pendingInnerX = 0;
	#pendingInnerY = 0;
	/** The hovers' picks not answered yet. */
	#hoverPicks = new Set<RowPick>();
	/**
	 * Hovers whose marks are all picked are numbered as they are asked, one a
	 * frame while the pointer moves, and several are under way at once: an answer
	 * takes longer than a frame. `#shownHover` is the last one shown, or given
	 * up: an older one's answer is dropped.
	 */
	#lastHover = 0;
	#shownHover = 0;
	/** What the last hover found of the marks that are looked up, and where it was asked: for a click (pickAt). */
	#lookedUp: { results: readonly (QueryResult | null | undefined)[]; x: number; y: number } = {
		results: [],
		x: 0,
		y: 0
	};
	/** By mark, the newest hover the GPU has answered: an older one's row is not fetched. */
	#answeredHover = new Map<string, number>();
	/** By mark, what the last hover was asked of: other rows on screen, and it is asked again. */
	#askedRows = new Map<string, { rows: unknown; version: number }>();

	// Reactive state — multi-point with focused index
	currentPoints: DataRow[] = $state([]);
	matchedPoints: MatchedPoint[] = $state([]);
	focusedIndex: number = $state(0);
	currentMarkId: string | null = $state(null);
	currentMarkType: string | null = $state(null);
	currentColorField: string | null = $state(null);
	currentChannelFields: Record<string, string> | null = $state(null);
	/** The hovered mark's bin steps, asked when a value is written (binResolution). */
	#currentBinStep: TooltipMarkRegistration['binStep'] | null = $state.raw(null);
	/** The hovered mark's off-scale axes: their values are written as numbers. */
	currentOffScaleAxes: { x: boolean; y: boolean } | null = $state(null);
	currentDisplayFields: string[] | null = $state(null);
	currentDisplayLabels: Record<string, string> | null = $state(null);
	/** The type of the shown point's fields that are dates or times, by the names the point uses. */
	currentFieldTypes: FieldTypes = $state.raw(NO_TYPES);
	visible: boolean = $state(false);
	pointerClientX: number = $state(0);
	pointerClientY: number = $state(0);
	matchedRadius: number | null = $state(null);

	// Focused point getters — used by Tooltip and HoverIndicator
	get focusedPoint(): DataRow | null {
		return this.currentPoints[this.focusedIndex] ?? null;
	}
	get focusedMatch(): MatchedPoint | null {
		return this.matchedPoints[this.focusedIndex] ?? null;
	}
	/** The focused point's Other numbers, or null where it is not an Other bar. */
	get focusedOtherStats(): OtherRowStats | null {
		const point = this.focusedPoint;
		const stats = this.currentMarkId ? this.#marks.get(this.currentMarkId)?.otherStats : null;
		return point && stats ? stats(point) : null;
	}

	// Backwards-compat getters
	get currentPoint(): DataRow | null {
		return this.currentPoints[0] ?? null;
	}
	get currentColor(): string | null {
		return this.matchedPoints[0]?.color ?? null;
	}
	get matchedScreenX(): number | null {
		return this.matchedPoints[0]?.screenX ?? null;
	}
	get matchedScreenY(): number | null {
		return this.matchedPoints[0]?.screenY ?? null;
	}

	constructor(
		queryEngine: QueryEngine,
		scaleProvider: ScaleProvider,
		chartConfig?: ChartConfig,
		picks: ChartPicks | null = null
	) {
		this.#picks = picks;
		this.#queryEngine = queryEngine;
		this.#scaleProvider = scaleProvider;
		this.#chartConfig = chartConfig ?? null;
	}

	/**
	 * Update the cursor's data-space position, and its place in the plot in CSS
	 * px. Called directly from pointer move handler.
	 */
	updatePosition(xData: number | null, yData: number | null, innerX = 0, innerY = 0): void {
		if (xData == null && yData == null) {
			this.#cancelHover();
			this.visible = false;
			this.#hasPending = false;
			this.#cursorActive = false;
			this.matchedPoints = [];
			this.focusedIndex = 0;
			this.#stickyCategory = null;
			return;
		}
		this.#cursorActive = true;
		this.#pendingX = xData;
		this.#pendingY = yData;
		this.#pendingInnerX = innerX;
		this.#pendingInnerY = innerY;
		this.#hasPending = true;
	}

	/**
	 * Run the hover query again at the last position, if the pointer is still
	 * in the chart: a mark's tooltip table was rewritten under a still pointer,
	 * so the row it shows is the old data's. The next frame runs it.
	 */
	refresh(): void {
		if (this.#cursorActive) this.#hasPending = true;
	}

	/**
	 * Cycle the focused point index by delta. Wraps around.
	 * Remembers the focused category so it persists across cursor moves.
	 */
	cycleFocused(delta: number): void {
		const n = this.currentPoints.length;
		if (n <= 1) return;
		this.focusedIndex = (((this.focusedIndex + delta) % n) + n) % n;
		// Remember the category so we can restore it after the next query
		const colorField = this.currentColorField;
		if (colorField) {
			this.#stickyCategory = this.currentPoints[this.focusedIndex]?.[colorField] ?? null;
		}
	}

	/**
	 * How finely to write the value the point holds under `key` on `axis`, where
	 * a `bin()` placed it (a dot, a text or a rule at its bin): undefined for
	 * any other value.
	 */
	binResolution(key: string, axis: 'x' | 'y', value: number): number | undefined {
		if (!this.#currentBinStep || !this.currentChannelFields) return undefined;
		for (const [channel, field] of Object.entries(this.currentChannelFields)) {
			if (channel[0] !== axis || (field || channel) !== key) continue;
			const step = this.#currentBinStep(channel);
			if (step) return binValueResolution(value, step);
		}
		return undefined;
	}

	/**
	 * Suppress tooltip queries for the given duration.
	 * Call from interaction handlers (pan, zoom, reset) to block tooltips
	 * during active interaction. Each call extends the suppression window.
	 */
	suppress(durationMs: number): void {
		this.#suppressUntil = performance.now() + durationMs;
		this.visible = false;
	}

	/**
	 * Register a mark for tooltip queries.
	 */
	registerMark(
		markId: string,
		config: Omit<TooltipMarkRegistration, 'enabled' | 'proximityAxis'> & {
			enabled?: boolean;
			proximityAxis?: 'x' | 'y' | 'xy';
		}
	): void {
		if (this.#marks.get(markId)?.pick) this.#picked--;
		if (config.pick) this.#picked++;
		this.#marks.set(markId, { proximityAxis: 'xy', enabled: true, ...config });
	}

	unregisterMark(markId: string): void {
		if (this.#marks.get(markId)?.pick) this.#picked--;
		this.#askedRows.delete(markId);
		this.#answeredHover.delete(markId);
		this.#marks.delete(markId);
		const { results, x, y } = this.#lookedUp;
		this.#lookedUp = { results: results.filter((r) => r?.markId !== markId), x, y };
		if (this.currentMarkId === markId) {
			this.visible = false;
			this.currentPoints = [];
			this.matchedPoints = [];
			this.currentMarkId = null;
		}
	}

	/**
	 * Get the MarkParamSurface for the currently active (hovered) mark, if any.
	 */
	get currentMarkParams(): MarkParamSurface | null {
		if (!this.currentMarkId || !this.#chartConfig) return null;
		return this.#chartConfig.getMarkParams(this.currentMarkId) ?? null;
	}

	/**
	 * The pointer's viewport (client) position, where the tooltip is placed: it
	 * renders in the top layer, outside the chart's clipping ancestors. Called from
	 * the chart's pointer move handler.
	 */
	updatePointerClient(x: number, y: number): void {
		this.pointerClientX = x;
		this.pointerClientY = y;
	}

	// =========================================================================
	// QUERY SCHEDULING (driven by animation loop)
	// =========================================================================

	/**
	 * Called once per animation frame by GPUCoordinator's render loop.
	 */
	tick(): void {
		// A chart with a picked mark asks before the frame (beforeFrame).
		if (this.#picked > 0) return;
		// Suppressed by active interaction (pan, zoom, reset)
		if (performance.now() < this.#suppressUntil) {
			this.visible = false;
			return;
		}

		// If there's a new position and no query in flight, execute
		if (this.#hasPending && !this.#queryPending) {
			this.#executeLatest();
		}
	}

	/**
	 * The hover of a chart with a picked mark, each frame before it is drawn, so
	 * that the pick is in it. Shown only while the chart's shapes are at rest:
	 * a tooltip over moving bars names one that has moved on. Asked again, with
	 * no move of the pointer, once they are, and when other rows are drawn
	 * under it.
	 */
	beforeFrame(): void {
		if (this.#picked === 0 || !this.#cursorActive) return;
		if (performance.now() < this.#suppressUntil || !this.#picks?.atRest()) {
			this.#cancelHover();
			this.visible = false;
			this.#hasPending = true;
			return;
		}
		let allPicked = true;
		for (const [markId, config] of this.#marks) {
			if (!config.pick) {
				if (config.enabled) allPicked = false;
				continue;
			}
			const { rows = null, version = 0 } = config.pick.source() ?? {};
			const asked = this.#askedRows.get(markId);
			if (asked && rows === asked.rows && version === asked.version) continue;
			this.#askedRows.set(markId, { rows, version });
			this.#hasPending = true;
		}
		if (!this.#hasPending) return;
		// A mark that is looked up answers in its own time, and is asked for once
		// at a time: the hover is then as slow as it.
		if (allPicked) this.#pickHover();
		else if (!this.#queryPending) this.#executeLatest();
	}

	#cancelHover(): void {
		for (const pick of this.#hoverPicks) pick.cancel();
		this.#hoverPicks.clear();
		this.#shownHover = this.#lastHover;
	}

	/**
	 * This frame's hover, where every mark is picked: asked whatever is under way,
	 * and shown if no newer one has been. How many are on the GPU at once is
	 * Picks' to say (its readbacks): one still waiting to be sent gives way to
	 * this one, or a busy GPU would answer for where the pointer was.
	 */
	#pickHover(): void {
		this.#hasPending = false;
		for (const pick of this.#hoverPicks) if (!pick.sent) pick.cancel();
		const hover = ++this.#lastHover;
		const [x, y] = [this.#pendingInnerX, this.#pendingInnerY];
		const rows: Promise<QueryResult | null | undefined>[] = [];
		for (const [markId, config] of this.#marks) {
			if (!config.enabled) continue;
			rows.push(this.#pickRow(markId, config, x, y, hover));
		}
		void Promise.all(rows).then((results) => {
			// Given up, or passed by a newer one.
			if (hover <= this.#shownHover || results.includes(undefined)) return;
			this.#shownHover = hover;
			try {
				this.#show(results, x, y);
			} catch (error) {
				console.error('Tooltip failed:', error);
				this.visible = false;
			}
		});
	}

	/**
	 * Ask which of a mark's rows is at (x, y), and read it. null: none there;
	 * undefined: given up. `hover`: its number; null: a click's.
	 */
	#pickRow(
		markId: string,
		config: TooltipMarkRegistration,
		x: number,
		y: number,
		hover: number | null
	): Promise<QueryResult | null | undefined> {
		const { reach, source, row: read } = config.pick!;
		const pick = this.#picks!.request({ source, x, y, reach, waits: hover !== null });
		if (hover !== null) this.#hoverPicks.add(pick);
		return pick.answer.then(async (answer) => {
			this.#hoverPicks.delete(pick);
			if (!answer) return undefined;
			const { rows, distance, x: placeX, y: placeY } = answer;
			if (hover !== null) {
				if (hover < (this.#answeredHover.get(markId) ?? 0)) return undefined;
				this.#answeredHover.set(markId, hover);
			}
			if (answer.row === null) return null;
			let found;
			try {
				found = await read(rows, answer.row, hover !== null);
			} catch (error) {
				// A newer hover's fetch took this one's place.
				if ((error as Error)?.name === 'AbortError') return undefined;
			}
			// One that cannot be read shows nothing. For a click it is given up, and
			// no empty space: it must not clear a selection.
			if (!found) return hover !== null ? null : undefined;
			const { row, types } = found;
			// As a lookup's: squared.
			row._distance = distance * distance;
			return { markId, config, rows: [row], types, raw: false, place: { x: placeX, y: placeY } };
		});
	}

	/**
	 * The row under a click at (x, y), CSS px in the plot, as the tooltip names
	 * it. A picked mark's by a pick of its own, in the next frame whatever moves,
	 * so it is the shape clicked and never an older hover's; a mark looked up, by
	 * what the last hover found of it. The nearest of them, as a hover's. null: no
	 * mark of this chart is picked. Its answer null: none is there; undefined:
	 * given up.
	 */
	pickAt(x: number, y: number): Promise<DataRow | null | undefined> | null {
		if (this.#picked === 0 || !this.#picks) return null;
		const picks: Promise<QueryResult | null | undefined>[] = [];
		for (const [markId, config] of this.#marks) {
			if (config.enabled && config.pick) picks.push(this.#pickRow(markId, config, x, y, null));
		}
		const { results: lookedUp, x: atX, y: atY } = this.#lookedUp;
		const here = Math.hypot(x - atX, y - atY) <= CLICK_DRIFT;
		return Promise.all(picks).then((results) => {
			// Looked up somewhere else, it is what there is only where nothing is picked.
			const best = here
				? this.#nearest([...results, ...lookedUp])
				: (this.#nearest(results) ?? this.#nearest(lookedUp));
			// A pick given up may have been of the shape clicked.
			if (results.includes(undefined) && !best?.config.pick) return undefined;
			if (!best) return null;
			const { rows, config, raw } = best;
			return this.#resolveLabels(config.complete?.(rows[0]) ?? rows[0], config, raw);
		});
	}

	/** The nearest result; of two as near, the mark drawn on top. */
	#nearest(results: readonly (QueryResult | null | undefined)[]): QueryResult | null {
		let best: QueryResult | null = null;
		let bestDistance = Infinity;
		for (const result of results) {
			if (!result) continue;
			const distance = (result.rows[0]._distance as number) ?? 0;
			const above =
				distance === bestDistance &&
				best !== null &&
				this.#order(result.markId) > this.#order(best.markId);
			if (distance < bestDistance || above) {
				bestDistance = distance;
				best = result;
			}
		}
		return best;
	}

	/**
	 * The colours of the categories a mark is grouped by (`group`, a line's `by`),
	 * as another mark of the chart draws them; null where none is coloured by that
	 * field, and they would be on no mark.
	 */
	#groupColors({
		seriesColumn,
		seriesScaleState
	}: TooltipMarkRegistration): TooltipColorScale | null {
		if (!seriesColumn || !seriesScaleState) return null;
		const field = seriesScaleState.identityKey;
		for (const { colorColumn, colorDomain, colorScaleState } of this.#marks.values()) {
			// A domain: by category, and not on a ramp.
			if (!colorColumn || !colorDomain || !colorScaleState) continue;
			if (
				colorScaleState === seriesScaleState ||
				(field && colorScaleState.identityKey === field)
			) {
				return colorScaleState;
			}
		}
		return null;
	}

	#order(markId: string): number {
		return this.#chartConfig?.orderFor(markId) ?? 0;
	}

	async #executeLatest(): Promise<void> {
		if (!this.#hasPending || this.#queryPending) return;

		const xData = this.#pendingX;
		const yData = this.#pendingY;
		const innerX = this.#pendingInnerX;
		const innerY = this.#pendingInnerY;
		this.#hasPending = false;
		this.#queryPending = true;

		try {
			// Build all queries and execute in parallel
			const queryPromises: Promise<QueryResult | null | undefined>[] = [];
			for (const [markId, config] of this.#marks) {
				if (!config.enabled) continue;
				if (config.pick) {
					if (this.#picks) {
						queryPromises.push(this.#pickRow(markId, config, innerX, innerY, ++this.#lastHover));
					}
					continue;
				}

				const lookup = this.#buildQuery(config, xData, yData);
				if (!lookup) continue;
				const { sql, raw } = lookup;

				queryPromises.push(
					this.#queryEngine
						// Per mark: one shared caller id let execute-latest drop every
						// lookup but the first and last when a chart has three or more
						// marks. Not cached: the tooltip table is rewritten on each data
						// change while a lookup's SQL can stay the same.
						.query(
							sql,
							raw
								? // The table itself, on the main connection: not routed by
									// its source's cost, which sends a scan of a large table to a
									// sliced lane, slices a hover waits for (measured at 1M rows:
									// p50 73 ms there against 42 for the copy on the main one).
									{ callerId: `tooltip:${markId}`, cache: false }
								: // The tooltip table is TEMP, on the main connection.
									{ callerId: `tooltip:${markId}`, cache: false, connectionLocal: true }
						)
						.then((result) => {
							const rows = Array.from(result) as DataRow[];
							return rows.length > 0
								? { markId, config, rows, types: temporalColumns(result), raw }
								: null;
						})
						.catch(() => null) // Skip marks whose temp table doesn't exist yet
				);
			}

			const results = await Promise.allSettled(queryPromises);

			this.#show(
				results.map((r) => (r.status === 'fulfilled' ? r.value : null)),
				innerX,
				innerY
			);
		} catch (error) {
			console.error('Tooltip query failed:', error);
			this.visible = false;
		} finally {
			this.#queryPending = false;

			// If a newer position arrived while we were querying, execute immediately
			// (with a picked mark, in the next frame: beforeFrame)
			if (this.#hasPending && this.#picked === 0) {
				this.#executeLatest();
			}
		}
	}

	/** Show the nearest of a hover's results, or nothing. */
	#show(results: readonly (QueryResult | null | undefined)[], x: number, y: number): void {
		// Only discard if cursor left the chart entirely
		if (!this.#cursorActive) return;

		// The chart set off while this was answered: asked again at its rest.
		if (this.#picked > 0 && (performance.now() < this.#suppressUntil || !this.#picks?.atRest())) {
			this.visible = false;
			this.#hasPending = true;
			return;
		}

		this.#lookedUp = { results: results.filter((r) => !!r && !r.config.pick), x, y };
		const bestResult = this.#nearest(results);

		if (bestResult && this.#marks.has(bestResult.markId)) {
			const { config, markId, rows, types, raw, place } = bestResult;
			const xScale = this.#scaleProvider.xScale;
			const yScale = this.#scaleProvider.yScale;
			const cols = config.columns;
			// Coloured by no field, a row is told apart by its group's colour, where
			// the chart has it.
			const groupColors = config.colorColumn ? null : this.#groupColors(config);
			const colorCol = groupColors ? config.seriesColumn : config.colorColumn;
			const colorScale = groupColors ?? config.colorScaleState ?? null;

			// Resolve all matched rows
			const resolvedPoints: DataRow[] = [];
			const matched: MatchedPoint[] = [];
			const colorFieldName = colorCol ? (config.channelFields?.[colorCol] ?? colorCol) : null;

			for (const row of rows) {
				const resolved = this.#resolveLabels(config.complete?.(row) ?? row, config, raw);
				resolvedPoints.push(resolved);

				const screenX = place?.x ?? this.#resolveScreenPos('x', row, config, xScale, cols);
				const screenY = place?.y ?? this.#resolveScreenPos('y', row, config, yScale, cols);

				const color = tooltipRowColor({
					scale: colorScale,
					colorId: colorCol ? row[colorCol] : undefined,
					colorValue: colorFieldName ? resolved[colorFieldName] : undefined,
					raw: !!raw,
					constantColor: config.constantColor ?? null
				});

				matched.push({ screenX, screenY, color });
			}

			this.currentPoints = resolvedPoints;
			this.matchedPoints = matched;
			this.currentMarkId = markId;
			this.currentMarkType = config.markType;
			this.currentChannelFields = config.channelFields ?? null;
			this.#currentBinStep = config.binStep ?? null;
			this.currentOffScaleAxes = config.offScaleAxes ?? null;
			this.currentDisplayFields = config.displayFields ?? null;
			this.currentDisplayLabels = config.displayLabels ?? null;
			this.currentFieldTypes = this.#fieldTypes(types, config);
			this.matchedRadius = this.#resolveRadius(rows[0], config);
			this.visible = true;

			const firstColorValue = colorFieldName ? resolvedPoints[0]?.[colorFieldName] : undefined;
			// A NULL is a category with a colour of its own (the theme's null
			// colour): only a row with no colour value at all has no swatch.
			this.currentColorField = firstColorValue !== undefined ? colorFieldName : null;

			// Restore focused index to sticky category, or default to 0
			if (this.#stickyCategory != null && colorFieldName) {
				const idx = resolvedPoints.findIndex((pt) => pt[colorFieldName] === this.#stickyCategory);
				this.focusedIndex = idx >= 0 ? idx : 0;
			} else {
				this.focusedIndex = 0;
			}
		} else {
			this.visible = false;
			this.currentPoints = [];
			this.matchedPoints = [];
		}
	}

	// =========================================================================
	// BAND IDENTITY
	// =========================================================================
	//
	// Identity and position are separate: a band channel holds a stable
	// dim id, while invertScreenToData and the d3 band scale both work in
	// display slots. The two are the same number only while the axis is in dim
	// order — no sort, no explicit domain, no category-reducing transform —
	// which is why conflating them looks correct on a default chart and fails
	// on exactly the charts identity exists for.
	//
	// The translation itself belongs to BandScaleState, which owns both spaces
	// (idAtSlot / categoryAt, alongside the slot tables for the GPU). All this does
	// is fetch the live scale to ask. Nothing here may index a captured domain
	// array: `config.bandDomains` is a snapshot taken inside untrack() at
	// register time, so it is a gate — does this mark declare a band axis on
	// this side? — and never a lookup.

	/** The live band scale for an axis, or null if that axis is not a band. */
	#bandScale(axis: 'x' | 'y'): BandScaleState | null {
		const state = axis === 'x' ? this.#scaleProvider.xScaleState : this.#scaleProvider.yScaleState;
		return state && 'idAtSlot' in state ? state : null;
	}

	// =========================================================================
	// QUERY BUILDING
	// =========================================================================

	#buildQuery(
		config: TooltipMarkRegistration,
		xData: number | null,
		yData: number | null
	): Lookup | null {
		const { markType } = config;

		const hitTestMarks = ['barx', 'bary', 'rect', 'rectx', 'recty'];
		if (hitTestMarks.includes(markType)) {
			const sql = this.#buildHitTestQuery(config, xData, yData);
			return sql ? { sql, raw: false } : null;
		}
		return this.#buildNearestQuery(config, xData, yData);
	}

	#buildHitTestQuery(
		config: TooltipMarkRegistration,
		xData: number | null,
		yData: number | null
	): string | null {
		const { tempTable, scaleTypes, columns } = config;
		const conditions: string[] = [];

		// Y axis. The cursor gives a display slot; the column holds an identity
		// id, so translate before comparing.
		if (scaleTypes.y === 'band' && yData != null) {
			const col = columns?.y || 'y';
			const id = this.#bandScale('y')?.idAtSlot(Math.round(yData));
			if (id == null) return null;
			conditions.push(`CAST("${col}" AS INTEGER) = ${id}`);
		} else if (yData != null) {
			const low = columns?.yLow ?? 'y0';
			const high = columns?.yHigh ?? 'y1';
			const lowExpr = typeof low === 'number' ? low : `CAST("${low}" AS DOUBLE)`;
			const highExpr = typeof high === 'number' ? high : `CAST("${high}" AS DOUBLE)`;
			conditions.push(
				`CAST(${yData} AS DOUBLE) BETWEEN LEAST(${lowExpr}, ${highExpr}) AND GREATEST(${lowExpr}, ${highExpr})`
			);
		}

		// X axis
		if (scaleTypes.x === 'band' && xData != null) {
			const col = columns?.x || 'x';
			const id = this.#bandScale('x')?.idAtSlot(Math.round(xData));
			if (id == null) return null;
			conditions.push(`CAST("${col}" AS INTEGER) = ${id}`);
		} else if (xData != null) {
			const low = columns?.xLow ?? 'x0';
			const high = columns?.xHigh ?? 'x1';
			const lowExpr = typeof low === 'number' ? low : `CAST("${low}" AS DOUBLE)`;
			const highExpr = typeof high === 'number' ? high : `CAST("${high}" AS DOUBLE)`;
			conditions.push(
				`CAST(${xData} AS DOUBLE) BETWEEN LEAST(${lowExpr}, ${highExpr}) AND GREATEST(${lowExpr}, ${highExpr})`
			);
		}

		if (conditions.length === 0) return null;

		return `SELECT *, 0 AS _distance FROM "${tempTable}" WHERE ${conditions.join(' AND ')} LIMIT 20`;
	}

	#buildNearestQuery(
		config: TooltipMarkRegistration,
		xData: number | null,
		yData: number | null
	): Lookup | null {
		const { tempTable, scaleTypes, columns, proximityAxis } = config;
		const distParts: string[] = [];
		const bbConditions: string[] = [];
		// The box on each axis in data units, for a source that reads the table itself.
		const box: TooltipBox = { x: null, y: null };
		const boundingBoxPx = 50;
		const dismissPxSq = 30 * 30;
		// Tolerance for co-located points — only match points at effectively the same distance
		const tolerancePxSq = 0.01;

		const xScale = this.#scaleProvider.xScale;
		const yScale = this.#scaleProvider.yScale;

		// Column overrides (e.g., stacked areas use y1 instead of y)
		const xCol = columns?.x || 'x';
		const yCol = columns?.y || 'y';

		const useX = proximityAxis === 'x' || proximityAxis === 'xy';
		const useY = proximityAxis === 'y' || proximityAxis === 'xy';

		// X axis (x/y are pre-cast to DOUBLE during tooltip table creation)
		if (useX && scaleTypes.x === 'band' && xData != null) {
			const id = this.#bandScale('x')?.idAtSlot(Math.round(xData));
			if (id == null) return null;
			bbConditions.push(`CAST(${xCol} AS INTEGER) = ${id}`);
		} else if (useX && xData != null) {
			// Containment mode: stacked horizontal areas provide xLow/xHigh columns.
			const xLowCol = columns?.xLow;
			const xHighCol = columns?.xHigh;
			if (xLowCol && xHighCol && xScale) {
				const x0 = xScale.invert!(xScale(xData) - boundingBoxPx);
				const x1 = xScale.invert!(xScale(xData) + boundingBoxPx);
				bbConditions.push(
					`"${xHighCol}" >= ${Math.min(x0 as number, x1 as number)} AND "${xLowCol}" <= ${Math.max(x0 as number, x1 as number)}`
				);

				const pxPerUnit = pxPerUnitAt(xScale, xData);
				const pxSq = pxPerUnit * pxPerUnit;
				distParts.push(
					`CASE WHEN "${xLowCol}" <= ${xData} AND "${xHighCol}" >= ${xData} THEN 0` +
						` ELSE LEAST(("${xLowCol}" - ${xData}) * ("${xLowCol}" - ${xData}), ("${xHighCol}" - ${xData}) * ("${xHighCol}" - ${xData})) * ${pxSq} END`
				);
			} else if (xScale) {
				const x0 = xScale.invert!(xScale(xData) - boundingBoxPx);
				const x1 = xScale.invert!(xScale(xData) + boundingBoxPx);
				box.x = [Math.min(x0 as number, x1 as number), Math.max(x0 as number, x1 as number)];
				bbConditions.push(
					`${xCol} BETWEEN ${Math.min(x0 as number, x1 as number)} AND ${Math.max(x0 as number, x1 as number)}`
				);

				const pxPerUnit = pxPerUnitAt(xScale, xData);
				const pxSq = pxPerUnit * pxPerUnit;
				distParts.push(`(${xCol} - ${xData}) * (${xCol} - ${xData}) * ${pxSq}`);
			} else {
				distParts.push(`(${xCol} - ${xData}) * (${xCol} - ${xData})`);
			}
		}

		// Y axis
		if (useY && scaleTypes.y === 'band' && yData != null) {
			const id = this.#bandScale('y')?.idAtSlot(Math.round(yData));
			if (id == null) return null;
			bbConditions.push(`CAST(${yCol} AS INTEGER) = ${id}`);
		} else if (useY && yData != null) {
			// Containment mode: stacked areas provide yLow/yHigh columns.
			// Points where yLow <= cursor <= yHigh get zero y-distance (cursor is inside).
			// Points outside use distance to the nearest boundary.
			const yLowCol = columns?.yLow;
			const yHighCol = columns?.yHigh;
			if (yLowCol && yHighCol && yScale) {
				const y0 = yScale.invert!(yScale(yData) - boundingBoxPx);
				const y1 = yScale.invert!(yScale(yData) + boundingBoxPx);
				// Bounding box: area must overlap the cursor's vertical range
				bbConditions.push(
					`"${yHighCol}" >= ${Math.min(y0 as number, y1 as number)} AND "${yLowCol}" <= ${Math.max(y0 as number, y1 as number)}`
				);

				const pxPerUnit = pxPerUnitAt(yScale, yData);
				const pxSq = pxPerUnit * pxPerUnit;
				distParts.push(
					`CASE WHEN "${yLowCol}" <= ${yData} AND "${yHighCol}" >= ${yData} THEN 0` +
						` ELSE LEAST(("${yLowCol}" - ${yData}) * ("${yLowCol}" - ${yData}), ("${yHighCol}" - ${yData}) * ("${yHighCol}" - ${yData})) * ${pxSq} END`
				);
			} else if (yScale) {
				const y0 = yScale.invert!(yScale(yData) - boundingBoxPx);
				const y1 = yScale.invert!(yScale(yData) + boundingBoxPx);
				box.y = [Math.min(y0 as number, y1 as number), Math.max(y0 as number, y1 as number)];
				bbConditions.push(
					`${yCol} BETWEEN ${Math.min(y0 as number, y1 as number)} AND ${Math.max(y0 as number, y1 as number)}`
				);

				const pxPerUnit = pxPerUnitAt(yScale, yData);
				const pxSq = pxPerUnit * pxPerUnit;
				distParts.push(`(${yCol} - ${yData}) * (${yCol} - ${yData}) * ${pxSq}`);
			} else {
				distParts.push(`(${yCol} - ${yData}) * (${yCol} - ${yData})`);
			}
		}

		const distExpr = distParts.length > 0 ? distParts.join(' + ') : '0';
		const bbWhere = bbConditions.length > 0 ? `WHERE ${bbConditions.join(' AND ')}` : '';
		const colorCol = config.colorColumn;

		// Window function: compute per-row distance + global minimum in one pass.
		// When colorColumn is set, deduplicate to one point per series (closest per partition).
		const dedupSelect = colorCol
			? `, ROW_NUMBER() OVER (PARTITION BY "${colorCol}" ORDER BY ${distExpr}) AS _rn`
			: '';
		const dedupFilter = colorCol ? ' AND _rn = 1' : '';
		// The table itself, through the mark's own query with the box on its
		// columns (TooltipSource), or the copy of its rows.
		const from = config.source?.from(box) ?? null;
		const relation = from !== null ? `(${from})` : `"${tempTable}"`;
		const inner = `SELECT *, ${distExpr} AS _distance, MIN(${distExpr}) OVER () AS _min_distance${dedupSelect} FROM ${relation} ${bbWhere}`;

		if (distParts.length > 0) {
			return {
				sql: `SELECT * FROM (${inner}) WHERE _distance <= _min_distance + ${tolerancePxSq} AND _distance <= ${dismissPxSq}${dedupFilter} ORDER BY _distance LIMIT 20`,
				raw: from !== null
			};
		}
		return { sql: `${inner} ORDER BY _distance LIMIT 20`, raw: from !== null };
	}

	// =========================================================================
	// SCREEN POSITION RESOLUTION
	// =========================================================================

	/**
	 * Resolve screen position for one axis from a query result row.
	 * Handles band scales (index → category string) and range columns (x1/x2 midpoint).
	 */
	#resolveScreenPos(
		axis: 'x' | 'y',
		row: DataRow,
		config: TooltipMarkRegistration,
		scale: D3Scale | null,
		columns: TooltipMarkRegistration['columns']
	): number | null {
		if (!scale) return null;

		// Band scale: decode the channel to a category string, center in band.
		// The d3 scale is keyed by category, so this has to go through the value
		// rather than being used as a slot directly.
		if (config.scaleTypes[axis] === 'band' && config.bandDomains?.[axis]) {
			const col = columns?.[axis] || axis;
			const index = row[col as string];
			if (index == null) return null;
			const category = this.#bandScale(axis)?.categoryAt(index as number);
			// undefined is no category; null is the NULL category, which has a band.
			if (category === undefined) return null;
			const pos = scale(category);
			const bandwidth = 'bandwidth' in scale ? (scale as D3BandScale).bandwidth() : 0;
			return pos != null ? pos + bandwidth / 2 : null;
		}

		// Range columns (bars): use midpoint of low/high.
		// Skip when the primary axis column is also set (stacked areas use low/high
		// for containment distance but position the indicator at the primary column).
		const lowKey = axis === 'x' ? 'xLow' : 'yLow';
		const highKey = axis === 'x' ? 'xHigh' : 'yHigh';
		if (columns?.[lowKey] && columns?.[highKey] && !columns?.[axis]) {
			const low = row[columns[lowKey] as string];
			const high = row[columns[highKey] as string];
			if (low != null && high != null) {
				return scale(((low as number) + (high as number)) / 2);
			}
			return null;
		}

		// Single value column (dots, lines, stacked areas with column override)
		const col = columns?.[axis] || axis;
		const val = row[col as string];
		return val != null ? scale(val) : null;
	}

	// =========================================================================
	// RADIUS RESOLUTION (for HoverIndicator sizing)
	// =========================================================================

	/**
	 * Resolve the rendered pixel radius of the matched point.
	 * For dots: data-driven via size scale, or constant r prop.
	 * For lines/areas: constant dotRadius prop (if set).
	 */
	#resolveRadius(row: DataRow, config: TooltipMarkRegistration): number | null {
		// Data-driven size (dots only): use the size scale
		if (config.sizeScaleState && row.r != null) {
			return config.sizeScaleState.getRenderedRadius(row.r as number);
		}

		// Constant radius (dots: r prop, lines/areas: dotRadius prop)
		return config.constantRadius ?? null;
	}

	// =========================================================================
	// LABEL RESOLUTION
	// =========================================================================

	/** Resolve a single value: band index → label, time offset → formatted date. */
	#resolveValue(
		axis: 'x' | 'y',
		key: string,
		value: unknown,
		config: TooltipMarkRegistration
	): unknown {
		const { scaleTypes, bandDomains } = config;

		// Band channel → category label
		if ((key === 'x' || key === 'y') && scaleTypes[key] === 'band' && bandDomains?.[key]) {
			const category = this.#bandScale(key)?.categoryAt(value as number);
			return category === undefined ? value : category;
		}

		// Time offset → formatted datetime
		if (key.startsWith(axis) && isTemporalScale(scaleTypes[axis]) && typeof value === 'number') {
			const scaleState =
				axis === 'x' ? this.#scaleProvider.xScaleState : this.#scaleProvider.yScaleState;
			if (scaleState && isTemporalScale(scaleState.scaleType)) {
				return (
					(scaleState as TimeScaleState).formatTooltipValue(value, this.#axisFormat(axis)) ?? value
				);
			}
		}

		return value;
	}

	/**
	 * The date and time fields of a point, named as #resolveLabels names its
	 * keys (a channel by its field). `columns`: the result's own. A band axis's, a
	 * colour's and a series' categories come as ids: theirs is their scale's to say.
	 */
	#fieldTypes(columns: FieldTypes, config: TooltipMarkRegistration): FieldTypes {
		const { channelFields, scaleTypes } = config;
		const types: Record<string, string> = {};
		const add = (channel: string, type: string | null | undefined) => {
			if (isTemporalType(type)) types[channelFields?.[channel] || channel] = type;
		};
		for (const channel in columns) add(channel, columns[channel]);
		for (const axis of ['x', 'y'] as const) {
			if (scaleTypes[axis] === 'band') add(axis, this.#bandScale(axis)?.categoryType);
		}
		if (config.colorColumn) add(config.colorColumn, config.colorScaleState?.categoryType);
		if (config.seriesColumn) add(config.seriesColumn, config.seriesScaleState?.categoryType);
		return types;
	}

	#axisFormat(axis: 'x' | 'y'): ValueFormat | null {
		return this.#scaleProvider.axisFormat?.(axis) ?? null;
	}

	/**
	 * Format a value for tooltip display, using scale formatter when available,
	 * at least as finely as `resolution` (the scale's formatValue).
	 */
	#formatValue(value: unknown, axis?: 'x' | 'y', resolution?: number): string {
		if (typeof value === 'number' && axis) {
			const scaleState =
				axis === 'x' ? this.#scaleProvider.xScaleState : this.#scaleProvider.yScaleState;
			if (scaleState && scaleState.scaleType !== 'band' && 'formatValue' in scaleState) {
				return (scaleState as ContinuousScaleState).formatValue(
					value,
					this.#axisFormat(axis),
					resolution
				);
			}
		}
		if (typeof value === 'number') {
			return Number.isInteger(value) ? value.toString() : value.toFixed(2);
		}
		return String(value ?? '');
	}

	/**
	 * Resolve band indices, time offsets, and color indices back to human-readable labels.
	 * Renames columns from aliases (x, y, color) to original field names. `raw`:
	 * the row was read from the table itself (TooltipSource), its colour the
	 * column's own value: never decoded as an id (a numeric category, a year,
	 * would be read as one).
	 */
	#resolveLabels(row: DataRow, config: TooltipMarkRegistration, raw = false): DataRow {
		const { scaleTypes, channelFields, bandDomains, colorDomain, columns } = config;
		const point: DataRow = {};

		// --- Detect range pairs from columns config ---
		// rangePairs: [{axis, lowKey, highKey}] for each detected pair
		type RangePair = { axis: 'x' | 'y'; lowKey: string; highKey: string };
		const rangePairs: RangePair[] = [];
		if (columns) {
			if (typeof columns.yLow === 'string' && typeof columns.yHigh === 'string')
				rangePairs.push({ axis: 'y', lowKey: columns.yLow, highKey: columns.yHigh });
			if (typeof columns.xLow === 'string' && typeof columns.xHigh === 'string')
				rangePairs.push({ axis: 'x', lowKey: columns.xLow, highKey: columns.xHigh });
		}

		// Classify each pair and build suppressed-keys set
		const suppressedKeys = new Set<string>();
		const mergedRanges: {
			axis: 'x' | 'y';
			lowKey: string;
			highKey: string;
			label: string;
		}[] = [];

		for (const pair of rangePairs) {
			const lowField = channelFields?.[pair.lowKey];
			const highField = channelFields?.[pair.highKey];
			const lowInMap = lowField != null;
			const highInMap = highField != null;

			if (lowInMap && highInMap && lowField === highField) {
				// Same field → merge as range
				suppressedKeys.add(pair.lowKey);
				suppressedKeys.add(pair.highKey);
				mergedRanges.push({ ...pair, label: lowField! });
			} else if (!lowInMap || !highInMap) {
				// An endpoint not in channelFields → transform-injected (e.g., stack):
				// suppress the pair's keys. Other range columns on the axis (y2 when
				// stack produces y0/y1) stay: that is the value column shown alone.
				suppressedKeys.add(pair.lowKey);
				suppressedKeys.add(pair.highKey);
			}
			// Both in channelFields with different names → keep separate (do nothing)
		}

		// --- Main resolution loop ---
		const entries = Object.entries(row);
		let rangeInsertIndex = -1;

		for (let i = 0; i < entries.length; i++) {
			const [key, value] = entries[i];

			// The facet cell's dim id, kept for a click (Toggle reads it to pick the
			// clicked cell's Other); not displayed: `_` keys never are.
			if (key === '__facet') {
				point.__facetId = value;
				continue;
			}
			// Skip internal columns
			if (key.startsWith('_') || key.startsWith('__dplot_')) continue;

			// Skip suppressed range columns; track insertion position
			if (suppressedKeys.has(key)) {
				if (rangeInsertIndex === -1) rangeInsertIndex = Object.keys(point).length;
				continue;
			}

			// Skip transform-injected range columns (e.g., y0/y1 from stack) not in channelFields
			if (/^[xy]\d$/.test(key) && !channelFields?.[key]) continue;

			const fieldName = channelFields?.[key] || key;

			// Resolve band channel to category label. Toggle reads currentPoint by
			// field name to build its filter tuples, so this is also what makes a
			// click on a reordered band axis filter the right category.
			if ((key === 'x' || key === 'y') && scaleTypes[key] === 'band' && bandDomains?.[key]) {
				// Not `??`: the NULL category decodes to null, which must stay null
				// (Toggle selects it) rather than fall back to the raw id.
				const category = this.#bandScale(key)?.categoryAt(value as number);
				point[fieldName] = category === undefined ? value : category;
				// The raw id beside it: a label can't name an Other bucket (several
				// share one, and it is no value), so a click on Other reads this.
				point[key === 'x' ? '__bandIdX' : '__bandIdY'] = value;
				continue;
			}

			// Resolve time offset to formatted datetime string
			if (
				(key === 'x' || key === 'x1' || key === 'x2') &&
				isTemporalScale(scaleTypes.x) &&
				typeof value === 'number'
			) {
				const scaleState = this.#scaleProvider.xScaleState;
				point[fieldName] =
					scaleState && isTemporalScale(scaleState.scaleType)
						? ((scaleState as TimeScaleState).formatTooltipValue(value, this.#axisFormat('x')) ??
							value)
						: value;
				continue;
			}
			if (
				(key === 'y' || key === 'y1' || key === 'y2') &&
				isTemporalScale(scaleTypes.y) &&
				typeof value === 'number'
			) {
				const scaleState = this.#scaleProvider.yScaleState;
				point[fieldName] =
					scaleState && isTemporalScale(scaleState.scaleType)
						? ((scaleState as TimeScaleState).formatTooltipValue(value, this.#axisFormat('y')) ??
							value)
						: value;
				continue;
			}

			// Resolve the colour column back to a label. The channel carries a dim
			// id once the scale has identity (step 3b), so ask the scale rather
			// than indexing the domain: an id is a position in the DIM, and
			// colorDomain is a snapshot of this scale's own domain. The two
			// coincide only while every category is present and unfiltered.
			const colorCol = config.colorColumn;
			if (colorCol && key === colorCol) {
				const resolvedName = channelFields?.[key] || key;
				if (raw) {
					point[resolvedName] = value;
					continue;
				}
				const scale = config.colorScaleState as { categoryAt?(id: number): unknown } | null;
				const decoded = scale?.categoryAt?.(value as number);
				if (decoded !== undefined) {
					point[resolvedName] = decoded;
				} else if (colorDomain) {
					point[resolvedName] = colorDomain[value as number] ?? value;
				} else {
					point[resolvedName] = value;
				}
				continue;
			}

			// A separate series channel carries a dim id too, and its scale is
			// the one that can read it.
			if (config.seriesColumn && key === config.seriesColumn) {
				const decoded = config.seriesScaleState?.categoryAt?.(value as number);
				point[fieldName] = decoded !== undefined ? decoded : value;
				continue;
			}

			point[fieldName] = value;
		}

		// --- Insert merged range rows ---
		if (mergedRanges.length > 0) {
			// Rebuild point with ranges inserted at the right position
			const pointEntries = Object.entries(point);
			const insertAt = rangeInsertIndex >= 0 ? rangeInsertIndex : pointEntries.length;

			const rangeEntries: [string, unknown][] = mergedRanges.map((r) => {
				const lowVal = this.#resolveValue(r.axis, r.lowKey, row[r.lowKey], config);
				const highVal = this.#resolveValue(r.axis, r.highKey, row[r.highKey], config);
				return [
					r.label,
					binRangeText(lowVal, highVal, (v, resolution) => this.#formatValue(v, r.axis, resolution))
				];
			});

			// Splice range entries into position
			const merged = [
				...pointEntries.slice(0, insertAt),
				...rangeEntries,
				...pointEntries.slice(insertAt)
			];

			const result: DataRow = {};
			for (const [k, v] of merged) result[k] = v;
			return result;
		}

		return point;
	}

	// =========================================================================
	// LIFECYCLE
	// =========================================================================

	destroy(): void {
		this.#cancelHover();
		this.#marks.clear();
		this.#picked = 0;
		this.#askedRows.clear();
		this.#answeredHover.clear();
		this.visible = false;
		this.currentPoints = [];
		this.matchedPoints = [];
		this.focusedIndex = 0;
		this.#stickyCategory = null;
		this.currentMarkId = null;
		this.currentMarkType = null;
		this.currentColorField = null;
		this.currentChannelFields = null;
		this.#currentBinStep = null;
		this.currentOffScaleAxes = null;
		this.currentDisplayFields = null;
		this.currentDisplayLabels = null;
		this.currentFieldTypes = NO_TYPES;
		this.matchedRadius = null;
	}
}
