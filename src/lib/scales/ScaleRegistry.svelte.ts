// src/lib/scales/ScaleRegistry.svelte.ts
import { setContext, untrack } from 'svelte';
import { SvelteMap } from 'svelte/reactivity';
import { LinearScaleState } from './LinearScaleState.svelte';
import { TimeScaleState } from './TimeScaleState.svelte';
import { LogScaleState } from './LogScaleState.svelte';
import { SymlogScaleState } from './SymlogScaleState.svelte';
import { BandScaleState } from './BandScaleState.svelte';
import { ColorScaleState } from './ColorScaleState.svelte';
import { SizeScaleState } from './SizeScaleState.svelte';
import type { GPUCoordinator } from '$lib/gpu/GPUCoordinator.svelte';
import { MAX_COLOR_SLOTS } from '$lib/gpu/ColorScaleShaderLib';
import type { ColorDomainValue, ColorScaleType } from '$lib/types';
import { ThemeColors } from './ThemeColors.svelte';
import { THEME_SCHEME, type FjaderTheme } from './theme';
import { canonicalKey } from './scale-key';
import { BrushWindow } from './BrushWindow.svelte';

export type AnyScaleState =
	| LinearScaleState
	| TimeScaleState
	| LogScaleState
	| SymlogScaleState
	| BandScaleState
	| ColorScaleState
	| SizeScaleState;

type ScaleMapBucket = SvelteMap<string, AnyScaleState>;

interface GPUSlots {
	configSlot?: number;
	rampSlot?: number;
	paletteSlot?: number;
	sizeConfigSlot?: number;
}

/**
 * The empty redraw list, shared. Returned for a scale this registry has never
 * seen, on a path read once per frame, so it must not be a fresh array.
 */
const NO_CHARTS: string[] = [];

/** A color scale a chart's marks color by, and whether it is keyed by an expression. */
export interface ColorUse {
	readonly scale: ColorScaleState;
	readonly expression: boolean;
}

/** What a following chart (`useXSelection`) takes its domain from. */
export interface BrushSource {
	/** The range, the brush's own. */
	readonly window: BrushWindow;
	/** The scale of the axis it is on. */
	readonly scale: LinearScaleState;
}

/**
 * A brush: its window, the scale of its axis, that axis's link key (null when
 * it has no column), the column the brushing chart draws there, the brush's
 * filter group (null: the default one), and whether the brushing chart itself
 * follows a brush.
 */
export interface BrushTarget extends BrushSource {
	readonly linkKey: string | null;
	readonly column: string | null;
	readonly selection: string | null;
	readonly follows: boolean;
}

export class ScaleRegistry {
	// Public field for reactive tracking
	scaleUsage = $state(new Map<AnyScaleState, Set<string>>());
	/**
	 * `scaleUsage`'s values as arrays, which is the shape the animation loop
	 * wants: it reads the charts to redraw once per frame for every source it
	 * drives, so it must not build one.
	 *
	 * Rebuilt only when a scale's usage changes, and the sole copy of that
	 * fact. Scales used to hold their own, written into them from here AND
	 * from the coordinator's topology handler — one fact, two writers, on an
	 * object owned by neither. A scale asks `chartsUsing` now.
	 */
	#chartsFor = new Map<AnyScaleState, string[]>();
	/**
	 * Which charts' marks color by each color scale (a fill or stroke channel),
	 * as a count of marks per chart, recorded by `useAsColor`. Not `scaleUsage`,
	 * which also holds a line's series scale, an ordinal color scale that groups
	 * without coloring, and which is per chart while coloring is per mark.
	 */
	#colorCharts = new Map<
		ColorScaleState,
		{ expression: boolean; charts: Map<string, Set<() => boolean>> }
	>();
	/**
	 * The page's brushes, each under its axis's link key (table and column) and
	 * its filter group: what a `useXSelection` chart follows.
	 */
	#brushTargets = new Set<BrushTarget>();
	/**
	 * A window for a scale with no brush on it, by scale: charts following it
	 * all the same keep each other's pan and zoom through it.
	 */
	#unbrushed = new WeakMap<LinearScaleState, BrushSource>();
	/** Bumped when `#brushTargets` changes: what the lookups below track. */
	#brushTargetsVersion = $state(0);

	/** Bumped when `#colorCharts` or `#awaitingColor` changes: what `colorScalesOf` and `awaitsColor` track. */
	#colorChartsVersion = $state(0);

	/**
	 * Categorical colour fields in the order marks declared them (mount order,
	 * which is document order): a field's colours start after those of the
	 * fields before it on the same palette (`#placeColorFields`), so two fields
	 * don't share colours for different meanings. Fixed colours: an explicit
	 * range or pinned values (`ColorScaleState.colorBlockSize`).
	 *
	 * A better default, not a guarantee, and simple on purpose: a value's
	 * colour is its field's base plus its rank, placed as categories arrive,
	 * with nothing waiting. The trade-offs that buys:
	 * - An earlier field gaining categories (within its room) shifts the fields
	 *   after it once. In practice that happens while categories load.
	 * - Fields are never released: a mark that switches fields appends the new
	 *   one, so after a few switches a field starts mid-palette, and its colours
	 *   depend on the order of switches until reload. Distinct within the field,
	 *   and the fields switched away from are off screen, so nothing visibly
	 *   collides.
	 * - A chart's colours depend on what else is on the page.
	 *
	 * Follow-up, if field switching shows it (exploratory color-by dropdowns):
	 * - Release a field's room when no live declaration uses it, deferred a
	 *   tick so a remount gets it back, and place a field in the first gap that
	 *   fits instead of after the last. Cost: reference-counted declarations
	 *   (MarkColor un-declaring on a field change and on unmount), the deferral,
	 *   and a gap search here. The part to do first.
	 * - Let a field that outgrows its room take free slots elsewhere rather
	 *   than shift the fields after it. Cost: a slot list per field (rank ->
	 *   palette slot) instead of base + rank, in the rank table, the legend
	 *   and getColor.
	 * Both together amount to a slot allocator; a placement that waits for
	 * every declared field (no shift at all) would also delay rendering.
	 */
	#colorFieldOrder: string[] = [];
	/**
	 * Each field's block as its scale last reported it, on its palette (its
	 * key and length), and the room it was placed in (`reserve`).
	 */
	#colorBlocks = new Map<
		string,
		{ size: number; palette: string; length: number; reserve: number }
	>();
	/** Where each placed field's colours start; absent: not placed (from 0). */
	#colorBases = new Map<string, number>();
	#gpuCoordinator: GPUCoordinator | null = null;

	// ============================================================
	// COLOR SCALE SLOT MANAGEMENT (GPU resource allocation)
	// ============================================================
	#freeColorSlots: number[] = [];
	#freeRampSlots: number[] = [];
	#freePaletteSlots: number[] = [];

	#nextColorSlot = 0;
	#nextRampSlot = 0;
	#nextPaletteSlot = 0;

	// The shader's array length and the coordinator's buffer size, stated once.
	#maxColorSlots = MAX_COLOR_SLOTS;
	#maxRampSlots = 64;
	#maxPaletteSlots = 64;

	// Size scale slot management
	#freeSizeSlots: number[] = [];
	#nextSizeSlot = 0;
	#maxSizeSlots = 64;

	registryId: string;
	scales: Record<string, ScaleMapBucket>;
	/**
	 * The theme its colour scales draw with: default palettes and ramps, named
	 * schemes, the default mark colour, and the page colours they resolve to.
	 */
	readonly themeColors: ThemeColors;

	constructor(theme?: FjaderTheme) {
		this.registryId = Math.random().toString(36).slice(2, 8);
		this.themeColors = new ThemeColors(theme, (changed) => this.#refreshThemeColors(changed));

		// Initialize the storage buckets (SvelteMap for reactive legend lookups)
		this.scales = {
			linear: new SvelteMap(),
			log: new SvelteMap(),
			symlog: new SvelteMap(),
			pow: new SvelteMap(),
			identity: new SvelteMap(),
			time: new SvelteMap(),
			band: new SvelteMap(),
			ordinal: new SvelteMap(),
			color: new SvelteMap(),
			size: new SvelteMap()
		};
	}

	/**
	 * The page's colours changed: the scales reading them bake again (null:
	 * the palettes changed, every colour scale does).
	 */
	#refreshThemeColors(changed: ReadonlySet<string> | null): void {
		// The null and Other colours are in every chart's frame uniform.
		const theme = this.themeColors;
		if (!changed || changed.has(theme.nullColor) || changed.has(theme.otherColor)) {
			this.#gpuCoordinator?.refreshFrameUniforms();
		}
		untrack(() => {
			for (const scale of this.scales.color?.values() ?? []) {
				if (!(scale instanceof ColorScaleState) || scale.isDestroyed) continue;
				if (changed && !scale.dynamicColors.some((css) => changed.has(css))) continue;
				scale.refreshThemeColors();
			}
		});
	}

	setGPUCoordinator(coordinator: GPUCoordinator): void {
		this.#gpuCoordinator = coordinator;
	}

	#notifyTopologyChange(): void {
		if (this.#gpuCoordinator) {
			this.#gpuCoordinator.scheduleTopologyUpdate();
		}
	}

	// ============================================================
	// SLOT ALLOCATION METHODS
	// ============================================================

	allocateColorSlot(): number {
		if (this.#freeColorSlots.length > 0) {
			return this.#freeColorSlots.pop()!;
		}

		if (this.#nextColorSlot >= this.#maxColorSlots) {
			console.warn(
				`[ScaleRegistry] Color scale limit reached (${this.#maxColorSlots}). ` +
					`Active: ${this.#nextColorSlot - this.#freeColorSlots.length}, ` +
					`Recycled: ${this.#freeColorSlots.length}. ` +
					`Ensure unused charts are destroyed, or share scales by field name.`
			);
			throw new Error(
				`Color scale limit exceeded (${this.#maxColorSlots}). ` +
					`Scales are shared by field name. Ensure old charts are destroyed before creating new ones.`
			);
		}

		return this.#nextColorSlot++;
	}

	/** A colour slot, or null when all are in use (allocateColorSlot throws). */
	tryAllocateColorSlot(): number | null {
		if (this.#freeColorSlots.length > 0) return this.#freeColorSlots.pop()!;
		if (this.#nextColorSlot >= this.#maxColorSlots) return null;
		return this.#nextColorSlot++;
	}

	allocateRampSlot(): number {
		if (this.#freeRampSlots.length > 0) {
			return this.#freeRampSlots.pop()!;
		}

		if (this.#nextRampSlot >= this.#maxRampSlots) {
			console.warn(`[ScaleRegistry] Ramp slot limit reached (${this.#maxRampSlots}).`);
			throw new Error(`Ramp slot limit exceeded (${this.#maxRampSlots}).`);
		}

		return this.#nextRampSlot++;
	}

	allocatePaletteSlot(): number {
		if (this.#freePaletteSlots.length > 0) {
			return this.#freePaletteSlots.pop()!;
		}

		if (this.#nextPaletteSlot >= this.#maxPaletteSlots) {
			console.warn(`[ScaleRegistry] Palette slot limit reached (${this.#maxPaletteSlots}).`);
			throw new Error(`Palette slot limit exceeded (${this.#maxPaletteSlots}).`);
		}

		return this.#nextPaletteSlot++;
	}

	// ============================================================
	// SLOT RELEASE METHODS
	// ============================================================

	releaseColorSlot(slot: number): void {
		if (typeof slot === 'number' && slot >= 0 && slot < this.#nextColorSlot) {
			this.#freeColorSlots.push(slot);
		}
	}

	releaseRampSlot(slot: number): void {
		if (typeof slot === 'number' && slot >= 0 && slot < this.#nextRampSlot) {
			this.#freeRampSlots.push(slot);
		}
	}

	releasePaletteSlot(slot: number): void {
		if (typeof slot === 'number' && slot >= 0 && slot < this.#nextPaletteSlot) {
			this.#freePaletteSlots.push(slot);
		}
	}

	/** Whether there is a size slot left to allocate. */
	get hasSizeSlot(): boolean {
		return this.#freeSizeSlots.length > 0 || this.#nextSizeSlot < this.#maxSizeSlots;
	}

	allocateSizeSlot(): number {
		if (this.#freeSizeSlots.length > 0) {
			return this.#freeSizeSlots.pop()!;
		}

		if (this.#nextSizeSlot >= this.#maxSizeSlots) {
			throw new Error(`Size scale limit exceeded (${this.#maxSizeSlots}).`);
		}

		return this.#nextSizeSlot++;
	}

	releaseSizeSlot(slot: number): void {
		if (typeof slot === 'number' && slot >= 0 && slot < this.#nextSizeSlot) {
			this.#freeSizeSlots.push(slot);
		}
	}

	// ============================================================
	// DEBUG STATS
	// ============================================================

	getColorSlotStats() {
		return {
			color: {
				active: this.#nextColorSlot - this.#freeColorSlots.length,
				recycled: this.#freeColorSlots.length,
				highWaterMark: this.#nextColorSlot,
				capacity: this.#maxColorSlots
			},
			ramp: {
				active: this.#nextRampSlot - this.#freeRampSlots.length,
				recycled: this.#freeRampSlots.length,
				highWaterMark: this.#nextRampSlot,
				capacity: this.#maxRampSlots
			},
			palette: {
				active: this.#nextPaletteSlot - this.#freePaletteSlots.length,
				recycled: this.#freePaletteSlots.length,
				highWaterMark: this.#nextPaletteSlot,
				capacity: this.#maxPaletteSlots
			}
		};
	}

	// ============================================================
	// SCALE MANAGEMENT
	// ============================================================

	getOrCreateScale(
		name: string,
		type: string = 'linear',
		config: Record<string, unknown> = {},
		chartId: string | null = null
	): AnyScaleState {
		let scaleCreated = false;

		// Wrap map operations in untrack() to prevent SvelteMap reads from creating
		// reactive dependencies when called from $effect blocks (MarkColor, MarkSize, etc.)
		const scale = untrack(() => {
			let key: string;

			if (type === 'color') {
				// Color scales: one continuous scale per field, one ordinal (which
				// holds identity tables a ramp has no use for). The rest is mutable
				// state of that one scale: its scheme, transform (log, symlog, sqrt,
				// pow) and render type (sequential, diverging, cyclical) are set on
				// it (setScheme, setTransform), so a mark switching between them
				// keeps the scale's domain and GPU slot instead of starting a new
				// scale that has neither.
				const scaleType = (config.type as string) || 'sequential';
				const keyType = scaleType === 'ordinal' ? 'ordinal' : 'continuous';
				key = `${name}-color-${keyType}`;
			} else {
				// Other scales: key by full config (padding etc. matter)
				key = canonicalKey(name, type, config);
			}

			// Dynamic Map creation
			if (!this.scales[type]) {
				this.scales[type] = new SvelteMap();
			}

			if (!this.scales[type].has(key)) {
				scaleCreated = true;
				// A scale asks this registry which charts use it, so it needs the
				// reference. Built once rather than at each branch below, which is
				// five places that would each have to remember.
				const scaleOptions = { ...config, registry: this };
				// Factory Logic
				if (['linear', 'pow', 'identity'].includes(type)) {
					this.scales[type].set(
						key,
						new LinearScaleState(
							name,
							undefined,
							type,
							undefined,
							scaleOptions,
							this.#gpuCoordinator
						)
					);
				} else if (type === 'log') {
					this.scales[type].set(
						key,
						new LogScaleState(name, undefined, 'log', undefined, scaleOptions, this.#gpuCoordinator)
					);
				} else if (type === 'symlog') {
					this.scales[type].set(
						key,
						new SymlogScaleState(
							name,
							undefined,
							'symlog',
							undefined,
							{ ...scaleOptions, constant: config.constant as number | undefined },
							this.#gpuCoordinator
						)
					);
				} else if (type === 'time') {
					this.scales[type].set(
						key,
						new TimeScaleState(
							name,
							undefined,
							'time',
							undefined,
							scaleOptions,
							this.#gpuCoordinator
						)
					);
				} else if (type === 'band') {
					this.scales[type].set(
						key,
						new BandScaleState(name, [], {
							// `padding` is d3's shorthand for both, and it has to be resolved
							// HERE: defaulting inner and outer unconditionally leaves them
							// non-null on every scale, so the scale's own
							// `#paddingInner ?? #padding` fallback can never fire and a mark's
							// `padding` prop did nothing at all.
							//
							// `padding` itself is NOT forwarded: resolved here, both halves are
							// always set, so the scale's own fallback is dead through this path
							// and passing it would be a third place writing the same default.
							paddingInner:
								(config.paddingInner as number | undefined) ??
								(config.padding as number | undefined) ??
								0.1,
							paddingOuter:
								(config.paddingOuter as number | undefined) ??
								(config.padding as number | undefined) ??
								0.1,
							sourceField: config.sourceField as string | undefined,
							registry: this,
							// How a data transition reaches the animation loop.
							gpuCoordinator: this.#gpuCoordinator
						})
					);
				} else if (type === 'color') {
					// The theme's default scheme for the type: its palette or ramp, the
					// page's palette, or tableau10 and viridis (ThemeColors.scheme).
					const scaleType = config.type || 'sequential';
					const defaultScheme =
						scaleType === 'ordinal'
							? THEME_SCHEME.ordinal
							: scaleType === 'diverging'
								? THEME_SCHEME.diverging
								: THEME_SCHEME.sequential;

					this.scales[type].set(
						key,
						new ColorScaleState(
							{
								field: name,
								type: scaleType as ColorScaleType,
								scheme: (config.scheme as string | undefined) || defaultScheme,
								schemeIsDefault: !config.scheme,
								domain: (config.domain as number[] | undefined) || [],
								reverse: (config.reverse as boolean | undefined) ?? false,
								midpoint: config.midpoint as number | undefined,
								constant: config.constant as number | undefined,
								exponent: config.exponent as number | undefined,
								range: config.range as readonly string[] | undefined,
								pinnedDomain: config.pinnedDomain as readonly ColorDomainValue[] | undefined
							},
							this,
							this.#gpuCoordinator
						)
					);
				} else if (type === 'size') {
					this.scales[type].set(
						key,
						new SizeScaleState(
							{
								field: name,
								domain: (config.domain as number[] | undefined) || [],
								range: (config.range as [number, number] | undefined) || [2, 12]
							},
							this,
							this.#gpuCoordinator
						)
					);
				} else {
					// Fallback
					this.scales[type].set(
						key,
						new LinearScaleState(
							name,
							undefined,
							'linear',
							undefined,
							scaleOptions,
							this.#gpuCoordinator
						)
					);
				}
			}

			return this.scales[type].get(key);
		});

		if (chartId && scale) {
			untrack(() => {
				if (!this.scaleUsage.has(scale)) {
					this.scaleUsage.set(scale, new Set());
				}

				const chartIds = this.scaleUsage.get(scale)!;
				if (!chartIds.has(chartId)) {
					chartIds.add(chartId);
					// Render-loop metadata, without a full topology rebuild.
					this.#publishCharts(scale, chartIds);
				}
			});
		}

		// Only rebuild topology when a new scale enters the SSBO layout
		if (scaleCreated) {
			this.#notifyTopologyChange();
		}

		return scale;
	}

	/**
	 * Count `chartId` as a user of `scale`, for a holder that did not obtain it
	 * through getOrCreateScale.
	 *
	 * The refcount is what keeps a scale alive, and until now it was only ever
	 * incremented by the call that CREATED the scale. A component handed an
	 * existing instance by reference was therefore invisible to it — and a
	 * faceted container guarantees exactly that shape: it obtains the facet
	 * scale under its own chart id, hands the object to its cells, then stops
	 * being a chart itself. Its usage drops to zero while every cell is still
	 * using the object, and deregisterChart destroys it, drops it from
	 * scaleUsage and removes it from storage. That shape cost three stacked bugs
	 * to find, and the coordinator half — an evicted scale being invisible to
	 * #scaleIdToInstance and #scaleArray — was never fixed, only contained by
	 * holding the instance directly.
	 *
	 * Idempotent, and the exact inverse of deregisterChart, so a holder can pair
	 * them across its own lifecycle.
	 */
	registerChart(scale: AnyScaleState, chartId: string): void {
		if (!scale || !chartId) return;

		untrack(() => {
			if (!this.scaleUsage.has(scale)) {
				this.scaleUsage.set(scale, new Set());
			}
			const chartIds = this.scaleUsage.get(scale)!;
			if (chartIds.has(chartId)) return;

			chartIds.add(chartId);
			this.#publishCharts(scale, chartIds);
		});
	}

	/**
	 * How many holds each scale has for each chart (`retain`): a chart uses a
	 * scale while it has one.
	 */
	#holds = new Map<AnyScaleState, Map<string, number>>();

	/**
	 * A hold on `scale` for `chartId` (a mark's colour, size or series
	 * channel). Returns its release, for when the holder switches scales or
	 * goes: the chart stops using the scale once its last hold is released,
	 * and a scale no chart uses is destroyed and its GPU slots freed. Several
	 * marks of one chart on one field share the scale, so the chart's usage
	 * alone cannot say when it is free: one mark switching field would release
	 * it from under the others.
	 *
	 * Each call is its own hold, so a holder takes the new one before
	 * releasing the old: a re-run on the same scale then never lets it go.
	 * Obtain the scale without a chart id (`getOrCreateScale(..., null)`) and
	 * retain it in the same synchronous block. The release is idempotent.
	 */
	retain(scale: AnyScaleState, chartId: string): () => void {
		if (!scale || !chartId) return () => {};
		untrack(() => {
			let byChart = this.#holds.get(scale);
			if (!byChart) this.#holds.set(scale, (byChart = new Map()));
			byChart.set(chartId, (byChart.get(chartId) ?? 0) + 1);
		});
		this.registerChart(scale, chartId);
		let released = false;
		return () => {
			if (released) return;
			released = true;
			untrack(() => {
				// Gone with a destroyed scale or a departed chart: nothing to release.
				const byChart = this.#holds.get(scale);
				const count = byChart?.get(chartId);
				if (!byChart || !count) return;
				if (count > 1) return void byChart.set(chartId, count - 1);
				byChart.delete(chartId);
				if (byChart.size === 0) this.#holds.delete(scale);
				this.deregisterChart(scale, chartId);
			});
		};
	}

	/**
	 * The charts currently using `scale`, as the animation loop wants them.
	 *
	 * The live array, rebuilt only when usage changes — never copied per call,
	 * because this is read once per frame for every animating source. Empty for
	 * a scale this registry has never seen.
	 */
	chartsUsing(scale: AnyScaleState): string[] {
		return this.#chartsFor.get(scale) ?? NO_CHARTS;
	}

	/**
	 * Fill `out` with every chart drawing a scale on the categorical field
	 * `key` (by identity key), each once: the charts a selection fade on that
	 * field redraws. A superset of the charts whose marks read the field's
	 * activity, since every such mark draws through a scale on it; the extra
	 * charts (other groups, marks holding the scale without reading it) redraw
	 * for the 0.25 s of a fade. Read on every frame a fade runs.
	 */
	chartsDrawingField(key: string, out: string[]): string[] {
		for (const [scale, charts] of this.#chartsFor) {
			if ((scale as { identityKey?: string | null }).identityKey !== key) continue;
			for (let i = 0; i < charts.length; i++) {
				if (!out.includes(charts[i])) out.push(charts[i]);
			}
		}
		return out;
	}

	/** A brush is on the page (BrushTarget). Returns its release. */
	addBrushTarget(target: BrushTarget): () => void {
		untrack(() => {
			this.#brushTargets.add(target);
			this.#brushTargetsVersion++;
		});
		return () => {
			untrack(() => {
				if (this.#brushTargets.delete(target)) this.#brushTargetsVersion++;
			});
		};
	}

	/**
	 * The brushes on `scale`, or the axes under `linkKey`: oldest first, of the
	 * scale type `type`. By link key, brushes in charts that follow one
	 * themselves are left out: those are followed by name only. Reactive.
	 */
	brushesOn(scale: LinearScaleState): BrushTarget[] {
		return this.#brushes((target) => target.scale === scale);
	}

	brushesUnder(linkKey: string, type: string): BrushTarget[] {
		return this.#brushes(
			(target) => target.linkKey === linkKey && !target.follows && target.scale.type === type
		);
	}

	/**
	 * The brushes writing filter group `selection`, on scales of `type` other
	 * than `except`: what `useXSelection="<selection>"` follows, wherever they
	 * are (a cascade: a chart following one brush may carry the next). Reactive.
	 */
	brushesNamed(selection: string, type: string, except: LinearScaleState | null): BrushTarget[] {
		return this.#brushes(
			(target) =>
				target.selection === selection && target.scale !== except && target.scale.type === type
		);
	}

	#brushes(wanted: (target: BrushTarget) => boolean): BrushTarget[] {
		void this.#brushTargetsVersion;
		return [...this.#brushTargets].filter(wanted);
	}

	/** What a chart follows of a scale no brush is on: the same for each that does. */
	unbrushedSource(scale: LinearScaleState): BrushSource {
		let source = this.#unbrushed.get(scale);
		if (!source) this.#unbrushed.set(scale, (source = { scale, window: new BrushWindow() }));
		return source;
	}

	/**
	 * A mark colours by `field` (its colour scale's key): its place in the
	 * colour order, kept for the page. Idempotent; the first declaration wins.
	 */
	declareColorField(field: string): void {
		if (!this.#colorFieldOrder.includes(field)) this.#colorFieldOrder.push(field);
	}

	/**
	 * A colour scale's ranks, scheme or palette changed: record its block and,
	 * if that moved, place the fields again. Runs when categories arrive or a
	 * scheme changes, never per frame.
	 */
	reportColorField(scale: ColorScaleState): void {
		if (scale.isDestroyed) return;
		const size = scale.colorBlockSize;
		const palette = scale.paletteKey;
		const length = scale.paletteLength;
		const block = this.#colorBlocks.get(scale.field);
		if (block && block.size === size && block.palette === palette && block.length === length) {
			// Nothing moved for the others; this scale (perhaps a new instance for a
			// field seen before) still takes its place.
			untrack(() => scale.setRankBase(this.#colorBases.get(scale.field) ?? 0));
			return;
		}
		// The room it was placed in stays reserved on the same palette (below).
		const reserve = block && block.palette === palette ? block.reserve : 0;
		this.#colorBlocks.set(scale.field, { size, palette, length, reserve });
		this.#placeColorFields();
		untrack(() => {
			for (const other of this.scales.color?.values() ?? []) {
				if (other instanceof ColorScaleState && !other.isDestroyed)
					other.setRankBase(this.#colorBases.get(other.field) ?? 0);
			}
		});
	}

	/**
	 * Place the declared fields, in declaration order, per palette. A field is
	 * placed only if its whole block fits what is left of its palette, so its
	 * ranks stay below the palette's length: the shader's wrap and the
	 * legend's then cannot disagree, and no field wraps onto another's colours.
	 * One that does not fit cycles from the palette's first colour, as before.
	 *
	 * A field keeps the room it was once placed in (`reserve`), even after it
	 * outgrows it or opts out: the fields after it stay where they are. What
	 * still shifts later fields is an earlier field growing within its room's
	 * limits, which happens when its categories load.
	 */
	#placeColorFields(): void {
		this.#colorBases.clear();
		const used = new Map<string, number>();
		for (const field of this.#colorFieldOrder) {
			const block = this.#colorBlocks.get(field);
			if (!block) continue;
			const base = used.get(block.palette) ?? 0;
			if (block.size > 0 && base + block.size <= block.length) {
				this.#colorBases.set(field, base);
				block.reserve = Math.max(block.reserve, block.size);
				used.set(block.palette, base + block.reserve);
			} else if (block.reserve > 0) {
				used.set(block.palette, base + block.reserve);
			}
		}
	}

	/**
	 * Record that a mark of `chartId` colors by `scale` (a fill or stroke
	 * channel), which makes the scale a candidate for the chart's legend
	 * (`colorScalesOf`). `expression`: the scale is keyed by a SQL expression,
	 * not a column. `isActive`: optional reactive predicate (e.g.
	 * `presence.interactive`) read by `colorScalesOf` so crossfades swap legend
	 * candidates atomically on the exact tick presence targets flip, without
	 * waiting on effect flush order. Returns the mark's release callback.
	 */
	useAsColor(
		scale: ColorScaleState,
		chartId: string,
		expression = false,
		isActive?: () => boolean
	): () => void {
		if (!scale || !chartId) return () => {};
		// Distinct wrapper per registration so repeated registrations for the same
		// chart are individually reference-counted even when `isActive` is omitted.
		const activeCheck: () => boolean = isActive ? () => isActive() : () => true;
		untrack(() => {
			let use = this.#colorCharts.get(scale);
			if (!use) this.#colorCharts.set(scale, (use = { expression, charts: new Map() }));
			let entries = use.charts.get(chartId);
			if (!entries) {
				entries = new Set();
				use.charts.set(chartId, entries);
			}
			const wasEmpty = entries.size === 0;
			entries.add(activeCheck);
			if (wasEmpty) this.#colorChartsVersion++;
		});
		let released = false;
		return () => {
			if (released) return;
			released = true;
			untrack(() => {
				// Gone with a destroyed scale: nothing left to release.
				const use = this.#colorCharts.get(scale);
				const entries = use?.charts.get(chartId);
				if (!use || !entries) return;
				entries.delete(activeCheck);
				if (entries.size > 0) return;
				use.charts.delete(chartId);
				if (use.charts.size === 0) this.#colorCharts.delete(scale);
				this.#colorChartsVersion++;
			});
		};
	}

	/**
	 * The color scales `chartId`'s active marks color by, one per scale however
	 * many channels share it. Reactive: re-read when registrations change or a
	 * mark's `isActive` predicate (presence target) flips, never per frame.
	 */
	colorScalesOf(chartId: string): ColorUse[] {
		void this.#colorChartsVersion;
		const out: ColorUse[] = [];
		for (const [scale, use] of this.#colorCharts) {
			const entries = use.charts.get(chartId);
			if (!entries) continue;
			let active = false;
			for (const check of entries) {
				if (check()) active = true;
			}
			if (active) out.push({ scale, expression: use.expression });
		}
		return out;
	}

	/**
	 * Charts with marks that colour by a field whose scale is not made yet, and how
	 * many. Plain, as `#colorCharts`: a mark being destroyed reads state as it was
	 * before the update, and would count from that.
	 */
	#awaitingColor = new Map<string, number>();

	/** A mark of `chartId` colours by a field and has no scale yet. Returns the release. */
	awaitColor(chartId: string): () => void {
		const add = (n: number) => {
			const now = (this.#awaitingColor.get(chartId) ?? 0) + n;
			if (now > 0) this.#awaitingColor.set(chartId, now);
			else this.#awaitingColor.delete(chartId);
			untrack(() => this.#colorChartsVersion++);
		};
		add(1);
		return () => add(-1);
	}

	/** Whether a mark of the chart is still to get its colour scale: `colorScalesOf` has not all. Reactive. */
	awaitsColor(chartId: string): boolean {
		void this.#colorChartsVersion;
		return this.#awaitingColor.has(chartId);
	}

	/** Drop a destroyed scale's color use: its marks' releases then find nothing. */
	#dropColorUse(scale: AnyScaleState): void {
		if (this.#colorCharts.delete(scale as ColorScaleState)) this.#colorChartsVersion++;
	}

	/** Re-derive one scale's redraw list. The only writer. */
	#publishCharts(scale: AnyScaleState, chartIds: Set<string>): void {
		this.#chartsFor.set(scale, Array.from(chartIds));
	}

	deregisterChart(scale: AnyScaleState, chartId: string): void {
		if (!scale || !chartId) return;

		untrack(() => {
			// The chart still uses the scale through a holder (`retain`).
			if (this.#holds.get(scale)?.get(chartId)) return;
			if (this.scaleUsage.has(scale)) {
				const usage = this.scaleUsage.get(scale)!;
				if (usage.delete(chartId)) {
					if (usage.size === 0) {
						this.#dropColorUse(scale);
						// Scale destroyed — topology changes (SSBO layout shifts)
						if (scale.destroy) scale.destroy();
						this.scaleUsage.delete(scale);
						this.#chartsFor.delete(scale);
						this._removeScaleFromStorage(scale);
						this.#notifyTopologyChange();
					} else {
						// Scale survives — just update render-loop metadata
						this.#publishCharts(scale, usage);
					}
				}
			}
		});
	}

	removeChartUsage(chartId: string): void {
		if (!chartId) return;

		untrack(() => {
			let scaleDestroyed = false;

			// The chart is gone: so are its holders.
			for (const [scale, byChart] of this.#holds) {
				if (byChart.delete(chartId) && byChart.size === 0) this.#holds.delete(scale);
			}

			for (const [scale, usageSet] of this.scaleUsage) {
				if (usageSet.has(chartId)) {
					usageSet.delete(chartId);

					if (usageSet.size === 0) {
						this.#dropColorUse(scale);
						if (scale.destroy) scale.destroy();
						this.scaleUsage.delete(scale);
						this.#chartsFor.delete(scale);
						this._removeScaleFromStorage(scale);
						scaleDestroyed = true;
					} else {
						// Update render-loop metadata directly
						this.#publishCharts(scale, usageSet);
					}
				}
			}

			if (scaleDestroyed) {
				this.#notifyTopologyChange();
			}
		});
	}

	_removeScaleFromStorage(scaleInstance: AnyScaleState): void {
		this.#holds.delete(scaleInstance);

		// Release GPU slots if this is a color or size scale
		if ('gpuSlots' in scaleInstance && typeof scaleInstance.gpuSlots === 'object') {
			const slots = scaleInstance.gpuSlots as GPUSlots;

			if (typeof slots.configSlot === 'number') {
				this.releaseColorSlot(slots.configSlot);
			}
			if (typeof slots.rampSlot === 'number') {
				this.releaseRampSlot(slots.rampSlot);
			}
			if (typeof slots.paletteSlot === 'number') {
				this.releasePaletteSlot(slots.paletteSlot);
			}
			if (typeof slots.sizeConfigSlot === 'number') {
				this.releaseSizeSlot(slots.sizeConfigSlot);
			}
		}

		// Remove from storage maps
		for (const map of Object.values(this.scales)) {
			for (const [key, scale] of map) {
				if (scale === scaleInstance) {
					map.delete(key);
					return;
				}
			}
		}
	}

	invalidateChartsUsingScale(scale: AnyScaleState): void {
		if (!this.#gpuCoordinator) return;

		untrack(() => {
			const chartIds = this.scaleUsage.get(scale);
			if (!chartIds || chartIds.size === 0) return;

			for (const chartId of chartIds) {
				this.#gpuCoordinator!.invalidateChart(chartId);
			}
		});
	}

	/**
	 * Look up a scale by name/type/config without creating it.
	 * Returns null if no matching scale exists. The read on the
	 * SvelteMap is reactive, so callers inside $effect will re-run
	 * when the scale is later created.
	 */
	findScale(
		name: string,
		type: string,
		config: Record<string, unknown> = {}
	): AnyScaleState | null {
		const bucket = this.scales[type];
		if (!bucket) return null;
		return bucket.get(canonicalKey(name, type, config)) ?? null;
	}

	getScaleByField(field: string, type: string): AnyScaleState | null {
		const scaleMap = this.scales[type];
		if (!scaleMap) return null;
		for (const [_key, scale] of scaleMap) {
			const name = 'field' in scale ? scale.field : 'name' in scale ? scale.name : null;
			if (name === field) return scale as AnyScaleState;
		}
		return null;
	}
}

export function setScaleRegistry(theme?: FjaderTheme): ScaleRegistry {
	const state = new ScaleRegistry(theme);
	return setContext('scale-registry', state);
}
