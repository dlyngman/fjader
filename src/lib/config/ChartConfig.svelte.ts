// =============================================================================
// ChartConfig — Per-chart reactive configuration store
//
// Two-layer model using writable $derived:
// - Props are the base layer (Svelte template reactivity)
// - Palette/programmatic writes are overrides (stick until prop changes)
//
// Each entry property is backed by a writable $derived from the mark's prop
// getter. Writing to an entry property overrides the derived value. When the
// prop changes upstream, the override is automatically cleared.
//
// The entry outlives MarkLifecycle — registerMark returns the existing entry
// on re-registration, preventing infinite loops.
// =============================================================================

import {
	bareBinKeys,
	binClaimsOf,
	distributionKeyOf,
	kdeCommonParam,
	resolveAdoptedCommon,
	resolveBinInheritance,
	resolveStatAdoption,
	statOffersOf,
	type BinClaim,
	type StatOffer
} from './same-chart';
import { binStatProblem } from '$lib/components/marks/lifecycle/distribution-axis';
import type { FitDomainProp } from '$lib/components/marks/utils/fit-domain';
import type { SideOnX, SideOnY } from '$lib/components/marks/utils/band-spread';
import { untrack } from 'svelte';
import { SvelteMap } from 'svelte/reactivity';
import { EntranceGate } from '$lib/animation/EntranceGate';
import { EntityClocks } from '$lib/animation/EntityClock';
import { CrossfadeHandoff } from '$lib/lod/MarkHandoff.svelte';
import { createOverridable, type Overridable, type Override } from './overridable.svelte';
import type { BandGroup } from '$lib/components/axes/group-row';
import { DEFAULT_MARGIN } from '$lib/components/figure/figure-margin';
import type { Margin } from '$lib/types';
import type { SelectionResponse } from '$lib/components/rendering/activity-reads';
import type {
	FieldRef,
	LODConfig,
	SortConfig,
	ColorScheme,
	CurveType,
	NullsResponse,
	Transform
} from '$lib/types';
import type { MarkParamSurface } from '$lib/lod/param-types';
import type { MarkPresence } from '$lib/lod/MarkPresence.svelte';
import type { MarkSpec } from '$lib/spec/types';

/** A dynamically mounted layer owned by ChartConfig and rendered by ChartContainer. */
export interface DynamicLayer {
	readonly id: string;
	readonly spec: MarkSpec;
	/** The static mark this layer replaced (`replaceMark`), hidden while it stands in. */
	readonly replacedId?: string;
	/** The mark this layer was laid over (`layerMark`), dimmed under it. */
	readonly overId?: string;
	/** That mark's opacity before it was dimmed, given back when the layer goes (`removeLayer`). */
	readonly overOpacity?: number;
	/** The opacity prop `overOpacity` was read over: changed since, the app's own stays. */
	readonly overOpacityBase?: number;
}

/**
 * A handoff-owned derived layer (e.g. a smoothing overlay) whose props follow
 * its base mark reactively. Kept separate from `dynamicLayers` so user undo
 * snapshots never yank it mid-handoff — its owner's reactive state (which IS in
 * undo snapshots) drives mounting and unmounting through `MarkHandoff`.
 */
export interface DerivedLayer {
	readonly id: string;
	/** Spec mark type key in MARK_REGISTRY (e.g. 'line'). */
	readonly mark: string;
	/** Base mark id that owns this derived layer. */
	readonly parentId: string;
	/** Reactive getter returning live component props following the base entry. */
	readonly props: () => Record<string, unknown>;
}

/** One overridden param value, tagged with the authored base it overrode. */
export interface ParamOverride {
	readonly value: number | string;
	readonly base: number | string;
}

/** Per-mark map of active param overrides (stored on MarkEntry.params). */
export type ParamOverrides = Readonly<Record<string, ParamOverride>>;

const EMPTY_PARAMS: ParamOverrides = Object.freeze({});

// ---- MarkEntry ----

export interface MarkEntry {
	readonly id: string;
	readonly markType: string;
	table: string;
	x?: FieldRef | null;
	x1?: FieldRef | number | null;
	x2?: FieldRef | null;
	y?: FieldRef | null;
	y1?: FieldRef | number | null;
	y2?: FieldRef | null;
	fill?: FieldRef | null;
	stroke?: FieldRef | string | null;
	r?: number | string | ((point: { x: number; y: number }) => number) | null;
	radiusRange?: [number, number];
	/**
	 * What a mark's units are: one dot or label each, by a column (DotsMark,
	 * TextMark), or one line or area path each, by a column or an expression.
	 */
	by?: FieldRef | null;
	/** The part of its band a dot is spread over (DotsMark). */
	jitter?: boolean | number;
	/** Side by side in the band: by the colour's field (`true`), or a field (MarkGroup). */
	group?: boolean | FieldRef | null;
	/** How wide a violin is at each point (AreaMarkX, AreaMarkY over a category): default a count. */
	spread?: FieldRef | null;
	/** Where a violin is drawn in its band: both ways from the middle (the default), one half, or two groups back to back. */
	side?: SideOnX | SideOnY;
	/** Whether series stack: unset, the mark decides (withImplicitStack). */
	stack?: boolean;
	opacity?: number;
	fillOpacity?: number;
	scheme?: ColorScheme;
	transforms?: Transform[];
	selection?: string;
	selectionResponse?: SelectionResponse;
	contributeDomain?: boolean;
	nulls?: NullsResponse;
	holdsEntrance?: boolean;
	limit?: number;
	preferredXScaleType?: string | null;
	preferredYScaleType?: string | null;
	sort?: SortConfig | null;
	tooltip?: boolean | { sortTable?: boolean };
	tooltipProximity?: 'x' | 'y' | 'xy';
	tip?: (FieldRef | '*')[] | false;
	lod?: LODConfig | boolean;
	curve?: CurveType;
	strokeWidth?: number;
	/** The part of its band a tick spans. */
	width?: number;
	dotRadius?: number;
	autoDots?: boolean;
	padding?: number;
	paddingInner?: number;
	paddingOuter?: number;
	inset?: number;
	dx?: number;
	dy?: number;
	fitDomain?: FitDomainProp;
	/** A histogram's bins as totals, per unit of the binned axis, or a density (binStat). */
	stat?: 'count' | 'density' | 'rate';
	/** A density's total: the facet's (true) or each series' own. */
	common?: boolean;
	/** Non-destructive hide flag: tears down lifecycle/scales while preserving the entry. */
	hidden?: boolean;
	/** Overridden param values (written via ChartConfig.setParam; never exported raw). */
	params?: ParamOverrides;
	/** True for internal derived overlay marks (omitted from exportSpec). */
	derived?: boolean;
	[key: string]: unknown;
}

/** Prop getters keyed by property name. */
export type PropGetters = Record<string, () => unknown>;

// ---- Chart-level props ----

export interface ChartProps {
	marginTop: number;
	marginRight: number;
	marginBottom: number;
	marginLeft: number;
	binStepMultiplier?: number;
	[key: string]: unknown;
}

// ---- Snapshot type for undo/redo ----

/**
 * What was set over the props of one mark, or of the chart, by channel. A
 * channel not in it followed its prop. Never the props' own values: those are
 * the app's, and undo must not write them back over what the app says now.
 */
type OverrideSnapshot = Map<string, Override>;

/** By mark: every mark registered at the time, with an empty map when nothing was overridden. */
type ChannelSnapshot = Map<string, OverrideSnapshot>;

const sameOverride = (a: Override | undefined, b: Override | undefined): boolean =>
	a === b || (!!a && !!b && Object.is(a.value, b.value) && Object.is(a.base, b.base));

function overridesOf(channels: Map<string, Overridable<unknown>>): OverrideSnapshot {
	const overrides: OverrideSnapshot = new Map();
	for (const [key, ch] of channels) {
		const override = ch.override;
		if (override) overrides.set(key, override);
	}
	return overrides;
}

/** Restore every channel, those with no override in `overrides` to their props. */
function restoreOverrides(
	channels: Map<string, Overridable<unknown>>,
	overrides: OverrideSnapshot
): void {
	for (const [key, ch] of channels) ch.restore(overrides.get(key));
}

/**
 * Take back what changed between `before` and `after`, on the channels that
 * still hold what they held after: one changed since, by the reader or by
 * the app, stays.
 */
function invertOverrides(
	channels: Map<string, Overridable<unknown>>,
	before: OverrideSnapshot,
	after: OverrideSnapshot
): void {
	for (const [key, ch] of channels) {
		const was = before.get(key);
		const became = after.get(key);
		if (sameOverride(was, became)) continue;
		if (sameOverride(ch.override, became)) ch.restore(was);
	}
}

interface UndoEntry {
	description?: string;
	snapshot: ChannelSnapshot;
	chartSnapshot?: OverrideSnapshot;
	dynamicLayers: readonly DynamicLayer[];
}

// ---- Problems ----

/**
 * `fatal`: the mark draws nothing. `warning`: it draws, but something its
 * author asked for was left out.
 */
export type ProblemSeverity = 'fatal' | 'warning';

/** Something wrong with a chart that its reader should know of. */
export interface ChartProblem {
	/** The mark, or null for a problem of the chart itself (its facet). */
	readonly markId: string | null;
	/**
	 * What kind. One a mark at a time: a report replaces its predecessor of
	 * the same kind. A kind of one channel names it (`identity:x`), so two
	 * broken channels of one mark stand side by side.
	 */
	readonly kind: string;
	readonly severity: ProblemSeverity;
	/** For the chart's reader: what, and where it can be said, what to do about it. */
	readonly message: string;
	/**
	 * The mark draws nothing while this stands, though it is no failure: a
	 * setup that has stalled (setup-stall.ts) may still complete. Shown as a
	 * fatal problem is, over the plot when no mark draws, and not in red.
	 * A fatal problem draws nothing by definition, without saying so.
	 */
	readonly drawsNothing?: boolean;
}

const NO_PROBLEMS: readonly ChartProblem[] = Object.freeze([]);

/** Mark types whose drivers report commit-settled rest (including empty results) via `notifyRest`. */
const REST_REPORTING_MARKS = new Set(['dot', 'rect']);

/**
 * How long a crossfade waits for its incoming mark's rest before asking
 * whether the mark is still reading. While it reads (a slow query, columns
 * still landing) the wait starts again; when it does not, the crossfade
 * stops waiting and fades to the incoming mark as it is.
 */
export const HANDOFF_TIMEOUT_MS = 5000;

interface ActiveCrossfade {
	readonly handoff: CrossfadeHandoff;
	readonly incomingId: string;
	readonly outgoingIds: readonly string[];
}

/**
 * How a chart is doing, for its host to draw its own loading and error
 * chrome with: the library draws no loading indicator of its own.
 */
export interface ChartStatus {
	/**
	 * True until the chart has entered: its marks have their first data (or
	 * cannot have any), and a faceted chart knows its categories. The INITIAL
	 * load only: a brush, a pan, a rebin or a reload never sets it again.
	 *
	 * It is the chart's entrance gate, so it turns false a second after the
	 * chart's first mark has landed even when a slower one is still on its
	 * way, and a mark with `holdsEntrance={false}` is not waited for.
	 */
	readonly loading: boolean;
	/** What is wrong with the chart now, its own problems first; empty when nothing is. */
	readonly problems: readonly ChartProblem[];
}

/** What a chart's container knows of it that its marks do not: its facet. */
export interface ChartFacts {
	/**
	 * Whether the chart is loading, where the container knows better than the
	 * entrance gate (a faceted chart before its categories are known, or one
	 * that is refused); null: the gate says.
	 */
	readonly loading: () => boolean | null;
	/** The chart's own problems (its facet's refusal or warning); the same array while none. */
	readonly problems: () => readonly ChartProblem[];
}

// ---- ChartConfig ----

export class ChartConfig {
	/**
	 * Holds the chart's entrance until its marks have their first data. One per
	 * container, shared by its facet cells, as this config is.
	 */
	readonly entrance = new EntranceGate();

	/** The clocks its marks drawn one an entity travel on, one a table version and `by` (EntityClock). */
	readonly entityClocks = new EntityClocks();

	/**
	 * What is wrong with the chart now, in the order first reported: the SAME
	 * empty array while nothing is. A new array on every change, so a reader
	 * of the list is told; nothing is written, and nothing allocated, for a
	 * chart with no problem.
	 */
	#problems = $state.raw<readonly ChartProblem[]>(NO_PROBLEMS);

	get problems(): readonly ChartProblem[] {
		return this.#problems;
	}

	/** Whether the entrance gate has opened: set by the gate itself, once. */
	#entered = $state(false);

	constructor() {
		// For the chart's life: the gate drops its listeners with the chart.
		this.entrance.onOpen(() => {
			this.#entered = true;
		});
	}

	/** The container's side of the status (`describe`). */
	#facts = $state.raw<ChartFacts | null>(null);

	/** The container says what it knows of the chart, as getters it keeps true. */
	describe(facts: ChartFacts): void {
		this.#facts = facts;
	}

	#loading: boolean = $derived.by(() => this.#facts?.loading() ?? !this.#entered);

	#allProblems: readonly ChartProblem[] = $derived.by(() => {
		const own = this.#facts?.problems() ?? NO_PROBLEMS;
		const marks = this.#problems;
		return own.length === 0 ? marks : [...own, ...marks];
	});

	/**
	 * The chart's status: one object for the chart's life, its fields read
	 * when asked, so whatever reads them follows them. Nothing is computed
	 * for a chart nobody asks.
	 */
	readonly status: ChartStatus = Object.defineProperties({} as ChartStatus, {
		// Arrow functions, so `this.#x` is this class's own access to its
		// state: through any other name for the object it would not be read
		// as state at all.
		loading: { get: () => this.#loading, enumerable: true },
		problems: { get: () => this.#allProblems, enumerable: true }
	});

	/**
	 * Tell a host of the chart's status when it changes: `listener` is asked
	 * for the host's callback each time (a getter, so a callback replaced is
	 * the one called), and nothing is read or called while it gives none.
	 *
	 * The callback is handed a plain copy, after the change, never during the
	 * chart's mount: a chart starts `{ loading: true, problems: [] }`, and its
	 * first call is the first change from that.
	 *
	 * An effect, created here: call during a component's initialisation. It
	 * is what `$effect` is for, state leaving Svelte for its host.
	 */
	watchStatus(listener: () => ((status: ChartStatus) => void) | undefined | null): void {
		let told: ChartStatus = { loading: true, problems: NO_PROBLEMS };
		$effect(() => {
			const tell = listener();
			if (!tell) return;
			const loading = this.#loading;
			const problems = this.#allProblems;
			if (loading === told.loading && problems === told.problems) return;
			told = { loading, problems };
			untrack(() => tell(told));
		});
	}

	/**
	 * Say that something is wrong. The same problem again (mark, kind,
	 * severity and message) changes nothing; another of the same mark and
	 * kind takes its predecessor's place in the list.
	 *
	 * A fatal problem of a mark releases its hold on the chart's entrance: it
	 * has nothing to enter with, and must not keep the marks beside it behind
	 * a closed gate.
	 */
	report(problem: ChartProblem): void {
		if (problem.severity === 'fatal' && problem.markId !== null) {
			this.entrance.release(problem.markId);
			const active = this.#activeCrossfades.get(problem.markId);
			if (active) {
				// Incoming mark of a waiting crossfade failed fatally: cancel the
				// handoff, revert intent to the outgoing mark(s), and surface the
				// failure as a non-blocking warning strip above the restored chart.
				active.handoff.onIncomingFatal(problem.message);
				return;
			}
		}
		const problems = this.#problems;
		const at = problems.findIndex((p) => p.markId === problem.markId && p.kind === problem.kind);
		if (at < 0) {
			this.#problems = [...problems, problem];
			return;
		}
		const was = problems[at];
		if (was.severity === problem.severity && was.message === problem.message) return;
		const next = problems.slice();
		next[at] = problem;
		this.#problems = next;
	}

	/**
	 * Of a mark's problems, keep only those of `kinds`: the rest were said by
	 * a lifecycle the mark no longer has, and its current one has not said
	 * them. Nothing changes when there is none.
	 */
	resolveExcept(markId: string, kinds: { has(kind: string): boolean }): void {
		const problems = this.#problems;
		if (!problems.some((p) => p.markId === markId && !kinds.has(p.kind))) return;
		const rest = problems.filter((p) => p.markId !== markId || kinds.has(p.kind));
		this.#problems = rest.length === 0 ? NO_PROBLEMS : rest;
	}

	/** What was wrong is not any more. Nothing changes when it was not reported. */
	resolve(markId: string | null, kind: string): void {
		const problems = this.#problems;
		const at = problems.findIndex((p) => p.markId === markId && p.kind === kind);
		if (at < 0) return;
		this.#problems =
			problems.length === 1 ? NO_PROBLEMS : problems.filter((_, index) => index !== at);
	}

	/** Overridable channels per mark, for reset support. */
	#channels = new Map<string, Map<string, Overridable<unknown>>>();

	/** Reactive entries — SvelteMap so iteration/size reads are tracked. */
	#entries = new SvelteMap<string, MarkEntry>();
	/** The marks' groupings, by mark: what a band axis names its sub-bands from. */
	#groups = new SvelteMap<string, BandGroup>();
	/** Each mark's place in declaration order (`orderFor`). */
	#orders = new Map<string, number>();
	#nextOrder = 0;

	/** Mark param surfaces — SvelteMap so palette reacts to mark hide/show & lifecycle rebuilds. */
	#markParams = new SvelteMap<string, MarkParamSurface>();
	/** Per-mark presence controllers (intent vs mounted/alpha state). */
	#presences = new Map<string, MarkPresence>();

	/** Dynamically added layers (undoable intent) rendered by ChartContainer. */
	#dynamicLayers = $state.raw<readonly DynamicLayer[]>([]);
	/**
	 * Dynamic layers removed from `#dynamicLayers` (intent) that stay mounted
	 * until their `MarkPresence` finishes fading out (or while held for a
	 * crossfade). Re-entering `#dynamicLayers` (e.g. mid-fade Cmd+Z) rescues
	 * the layer in place without unmounting.
	 */
	#exitingDynamicLayers = $state.raw<readonly DynamicLayer[]>([]);
	/** Handoff-owned derived layers rendered alongside static & dynamic marks (outside undo). */
	#derivedLayers = $state.raw<readonly DerivedLayer[]>([]);
	/** Per-layer rest callbacks for derived layers (`mountDerivedLayer`). */
	#restListeners = new Map<string, () => void>();
	/** Per-layer rest callbacks for active waiting crossfade handoffs. */
	#crossfadeRestListeners = new Map<string, () => void>();
	/** Reactive version bumped whenever any rest listener is added or removed. */
	#restListenersVersion = $state(0);
	/** Active crossfade handoffs waiting for their incoming mark to report commit rest. */
	#activeCrossfades = new Map<string, ActiveCrossfade>();
	/** Marks a crossfade stopped waiting for (timed out), until they rest or leave. */
	#stalled = new Set<string>();
	#nextDynamicId = 0;
	/** Restored channel overrides awaiting a dynamic layer's remount after undo/redo. */
	#pendingRestores = new Map<string, OverrideSnapshot>();

	/** Preview stack — records what each channel held for cancel (undefined: its prop). */
	#previewStack: Array<{ id: string; key: string; prev: Override | undefined }> = [];

	/** Chart-level overridable props (margins, etc.). */
	#chartChannels = new Map<string, Overridable<unknown>>();
	#chartProps: ChartProps | null = null;

	/** Undo/redo stacks. */
	#undoStack: UndoEntry[] = [];
	#redoStack: UndoEntry[] = [];

	/** Marks with no entry, for export (registerStaticMark), by the order they mounted in. */
	#staticMarks = new Map<number, () => MarkSpec | null>();

	/**
	 * A mark drawn from constants (a rule at 0): it has no table, so no entry,
	 * and `spec` is all the chart knows of it. Null while it is hidden. Returns
	 * what takes it off the chart.
	 */
	registerStaticMark(spec: () => MarkSpec | null): () => void {
		const order = this.#nextOrder++;
		this.#staticMarks.set(order, spec);
		return () => void this.#staticMarks.delete(order);
	}

	/**
	 * The specs of the marks with no entry that mounted after `from` and before
	 * the entry `id` (or, with no id, all the rest), in order.
	 */
	staticMarksBefore(id: string | null, from: number): { specs: MarkSpec[]; upTo: number } {
		const upTo = id === null ? Infinity : (this.#orders.get(id) ?? from);
		const specs: MarkSpec[] = [];
		for (const [order, read] of this.#staticMarks) {
			if (order < from || order >= upTo) continue;
			const spec = read();
			if (spec) specs.push(spec);
		}
		return { specs, upTo: Math.max(from, upTo) };
	}

	/**
	 * Register a mark with prop getters for each configurable property.
	 * Returns the reactive entry that the mark reads from.
	 *
	 * Each entry property is a writable $derived backed by the getter.
	 * Writing to entry.fill overrides the derived; when the prop changes
	 * upstream the override is automatically cleared.
	 *
	 * If an entry already exists for this ID (MarkLifecycle recreation),
	 * the existing entry is returned unchanged.
	 */
	registerMark(id: string, markType: string, propGetters: PropGetters): MarkEntry {
		const existing = this.#entries.get(id);
		if (existing) return existing;
		// Preserve prior draw order when a dynamic layer remounts under its stable id.
		if (!this.#orders.has(id)) {
			this.#orders.set(id, this.#nextOrder++);
		}

		const isDerived = this.isDerivedLayer(id) || untrack(() => propGetters.derived?.()) === true;

		const channels = new Map<string, Overridable<unknown>>();
		const entry = { id, markType } as MarkEntry;

		const allGetters: PropGetters = {
			...('params' in propGetters ? {} : { params: () => EMPTY_PARAMS }),
			...('hidden' in propGetters ? {} : { hidden: () => false }),
			...(isDerived && !('derived' in propGetters) ? { derived: () => true } : {}),
			...propGetters
		};
		for (const [key, getter] of Object.entries(allGetters)) {
			const ch = createOverridable(getter);
			channels.set(key, ch);
			Object.defineProperty(entry, key, {
				get() {
					return ch.current;
				},
				set(v: unknown) {
					ch.current = v;
				},
				enumerable: true,
				configurable: true
			});
		}

		const pending = this.#pendingRestores.get(id);
		if (pending) {
			this.#pendingRestores.delete(id);
			untrack(() => restoreOverrides(channels, pending));
		}
		const initiallyHidden = untrack(() => entry.hidden) === true;

		// A data mark holds the chart's entrance from the moment it mounts, which
		// is now: its lifecycle is built later, in an effect that waits for the
		// chart's scales, and until something holds the gate the chart looks
		// like one with no data marks and enters on its first drawable layer.
		// Derived layers (e.g. smoothing overlays) never block chart entrance.
		if (
			untrack(() => propGetters.table?.()) &&
			untrack(() => propGetters.holdsEntrance?.()) !== false &&
			!initiallyHidden &&
			!isDerived
		) {
			this.entrance.hold(id);
		}

		this.#channels.set(id, channels);
		this.#entries.set(id, entry);

		return entry;
	}

	/**
	 * Where a mark's layers stand among the chart's, in the order its marks
	 * were declared: lower draws first. A mark registers as its component is
	 * created, which is declaration order; its renderers are created later,
	 * whenever its first data arrives, and register later still, so neither
	 * moment says which mark was written first. The same number for every
	 * renderer of one mark, and across a renderer's remounts.
	 *
	 * Without a registered mark (a layer that belongs to none), the next place.
	 */
	orderFor(markId?: string): number {
		const order = markId ? this.#orders.get(markId) : undefined;
		return order ?? this.#nextOrder++;
	}

	/** Every mark's grouping, those of marks not grouped now included (groupToName). */
	get groups(): Iterable<BandGroup> {
		return this.#groups.values();
	}

	/** A mark's grouping, from its mount until the returned call. */
	addGroup(markId: string, group: BandGroup): () => void {
		this.#groups.set(markId, group);
		return () => void this.#groups.delete(markId);
	}

	unregisterMark(id: string): void {
		// A mark that leaves before its first data must not hold the chart.
		this.entrance.release(id);
		// Nor does what was wrong with it outlive it.
		if (this.#problems.some((p) => p.markId === id)) {
			const rest = this.#problems.filter((p) => p.markId !== id);
			this.#problems = rest.length === 0 ? NO_PROBLEMS : rest;
		}
		// Keep `#orders` entry so a dynamic layer restored by undo/redo retains its
		// original draw order instead of jumping to the top.
		this.#entries.delete(id);
		this.#channels.delete(id);
	}

	// ---- Chart-level props ----

	/** The chart's margins where nobody gave any (a chart in a figure has its own): what an export leaves out. */
	defaultMargin: () => Readonly<Margin> = () => DEFAULT_MARGIN;

	/**
	 * Register chart-level props (margins, etc.) with overridable getters.
	 * Returns the reactive ChartProps object that the layout reads from.
	 */
	registerChart(propGetters: Record<string, () => unknown>): ChartProps {
		if (this.#chartProps) return this.#chartProps;

		const props = {} as ChartProps;
		for (const [key, getter] of Object.entries(propGetters)) {
			const ch = createOverridable(getter);
			this.#chartChannels.set(key, ch);
			Object.defineProperty(props, key, {
				get() {
					return ch.current;
				},
				set(v: unknown) {
					ch.current = v;
				},
				enumerable: true,
				configurable: true
			});
		}
		this.#chartProps = props;
		return props;
	}

	get chartProps(): ChartProps | null {
		return this.#chartProps;
	}

	setChartProp(key: string, value: unknown): void {
		if (!this.#chartChannels.has(key)) return;
		if (this.#chartProps) (this.#chartProps as Record<string, unknown>)[key] = value;
	}

	revertChart(): void {
		for (const ch of this.#chartChannels.values()) {
			ch.reset();
		}
	}

	// ---- Param overrides (single source of truth for scrubbable/palette params) ----

	/**
	 * Pure read of the effective value of `paramId` for `markId`: returns the
	 * active override only while its recorded authored base still matches `base`.
	 */
	getParam<T extends number | string>(markId: string, paramId: string, base: T): T {
		const entry = this.#entries.get(markId);
		const override = entry?.params?.[paramId];
		if (override !== undefined && override.base === base) {
			return override.value as T;
		}
		return base;
	}

	/**
	 * Write a param override on `markId`'s `params` channel. Writing a value
	 * equal to `base` removes the override entry so `params` holds overrides only.
	 */
	setParam(markId: string, paramId: string, value: number | string, base: number | string): void {
		const entry = this.#entries.get(markId);
		if (!entry) return;
		const current = entry.params ?? EMPTY_PARAMS;
		if (value === base) {
			if (!(paramId in current)) return;
			const next: Record<string, ParamOverride> = { ...current };
			delete next[paramId];
			entry.params = Object.keys(next).length > 0 ? next : EMPTY_PARAMS;
			return;
		}
		const existing = current[paramId];
		if (existing !== undefined && existing.value === value && existing.base === base) {
			return;
		}
		entry.params = { ...current, [paramId]: { value, base } };
	}

	/** Clear a single param override on `markId`. */
	clearParam(markId: string, paramId: string): void {
		const entry = this.#entries.get(markId);
		const current = entry?.params;
		if (!entry || !current || !(paramId in current)) return;
		const next: Record<string, ParamOverride> = { ...current };
		delete next[paramId];
		entry.params = Object.keys(next).length > 0 ? next : EMPTY_PARAMS;
	}

	/** Reactive view of `markId`'s active param overrides (for tracking in effects). */
	paramOverrides(markId: string): ParamOverrides {
		return this.#entries.get(markId)?.params ?? EMPTY_PARAMS;
	}

	// ---- MarkPresence registration ----

	registerPresence(markId: string, presence: MarkPresence): void {
		this.#presences.set(markId, presence);
	}

	unregisterPresence(markId: string, presence: MarkPresence): void {
		if (this.#presences.get(markId) === presence) {
			this.#presences.delete(markId);
		}
		// Incoming or outgoing: a crossfade cannot finish without it, and its
		// timeout must not outlive the chart.
		this.#cancelCrossfadesInvolving(markId);
		this.#dropStalled(markId);
	}

	/** Whether `markId` is currently the incoming side of a waiting crossfade. */
	isCrossfadeIncoming(markId: string): boolean {
		return this.#activeCrossfades.has(markId);
	}

	/**
	 * The `bin()` grids `select`'s bare `bin()`s on `table` inherit from the
	 * mark's siblings (same-chart.ts), as one string, for its derived
	 * select. '{}' at once, reading no sibling, for a mark that does not take
	 * part (a kde() of density or rate) or has no bare `bin()`: it takes no
	 * dependency on the chart's other marks. Else of the visible entries only
	 * (not a derived overlay, a hidden mark or a dynamic layer leaving, as
	 * exportSpec reads them), and of its own bare bins' fields only, so a
	 * change on another field leaves the string as it is.
	 */
	binInheritanceFor(
		table: string | null | undefined,
		select: Record<string, unknown>,
		takesPart: boolean
	): string {
		if (!takesPart || typeof table !== 'string') return '{}';
		const keys = bareBinKeys(select);
		if (keys.length === 0) return '{}';
		const claims: BinClaim[] = [];
		for (const entry of this.#entries.values()) {
			if (entry.derived || entry.hidden || this.isDynamicLayerExiting(entry.id)) continue;
			claims.push(...binClaimsOf(entry));
		}
		return resolveBinInheritance(claims, table, keys);
	}

	/** The stat offers on `table` for `key` of the visible entries (statOffersOf). */
	#statOffers(table: string, key: string): StatOffer[] {
		const offers: StatOffer[] = [];
		for (const entry of this.#entries.values()) {
			if (entry.derived || entry.hidden || this.isDynamicLayerExiting(entry.id)) continue;
			for (const o of statOffersOf(entry)) if (o.table === table && o.key === key) offers.push(o);
		}
		return offers;
	}

	/**
	 * The stat a rect histogram with none of its own adopts from a sibling
	 * kde() (same-chart.ts): 'density', 'rate', or '' for none. '' at once,
	 * reading no sibling, when it states a `stat` (`count` included: its
	 * opt-out) or is no total over bins. Not `common`: that is
	 * adoptedCommonFor's, read when the query is assembled, so the kde()'s
	 * palette toggle re-queries the histogram without rebuilding it.
	 */
	statAdoptionFor(
		table: string | null | undefined,
		select: Record<string, unknown>,
		ownStat: string | null | undefined
	): string {
		if (ownStat != null || typeof table !== 'string') return '';
		if (binStatProblem('density', select)) return '';
		const key = distributionKeyOf(select);
		if (!key) return '';
		return resolveStatAdoption(this.#statOffers(table, key)) ?? '';
	}

	/**
	 * The `common` a histogram adopting a density takes: its sibling kde()s'
	 * effective one (the palette's `kde.common`, else the authored), true where
	 * they disagree. Where the author gave none, the histogram's own geometry
	 * says: `stacked` bars share a total, so they add up to area 1 whatever the
	 * curves beside them do. The override is then asked for against that, not
	 * the kde()'s own default: of two values, one stored against the other
	 * default is the histogram's already. Read by its binStat when the query is
	 * assembled.
	 */
	adoptedCommonFor(
		table: string | null | undefined,
		select: Record<string, unknown>,
		stacked = true
	): boolean {
		const key = typeof table === 'string' ? distributionKeyOf(select) : null;
		if (!key || typeof table !== 'string') return true;
		const offers = this.#statOffers(table, key).filter((o) => o.stat === 'density');
		return resolveAdoptedCommon(
			offers,
			(o) =>
				this.getParam(o.markId, 'kde.common', kdeCommonParam(o.common() ?? stacked)) ===
				kdeCommonParam(true)
		);
	}

	/** Whether `markId` is a removed dynamic layer staying mounted while fading out. */
	isDynamicLayerExiting(markId: string): boolean {
		return (
			this.#exitingDynamicLayers.some((l) => l.id === markId) &&
			!this.#dynamicLayers.some((l) => l.id === markId)
		);
	}

	/** Called by `MarkPresence` once a fade-out finishes (`mounted: true → false`). */
	onPresenceSettledHidden(markId: string): void {
		if (!this.#exitingDynamicLayers.some((l) => l.id === markId)) return;
		this.#exitingDynamicLayers = this.#exitingDynamicLayers.filter((l) => l.id !== markId);
	}

	presenceFor(markId: string): MarkPresence | null {
		return this.#presences.get(markId) ?? null;
	}

	/**
	 * Presence controller that owns `markId`'s GPU renderers: for a derived
	 * layer (e.g. a smoothing overlay), routes to its parent mark's presence so
	 * base and overlay fade out/in together in lockstep.
	 */
	presenceForRenderer(markId: string): MarkPresence | null {
		const derived = this.#derivedLayers.find((l) => l.id === markId);
		if (derived) return this.#presences.get(derived.parentId) ?? null;
		return this.#presences.get(markId) ?? null;
	}

	/**
	 * Whether `markId` participates in interaction (tooltips, Shift+scroll,
	 * palette params): true when no presence is registered or its presence
	 * target is `1`.
	 */
	isMarkInteractive(markId: string): boolean {
		const presence = this.#presences.get(markId);
		return presence ? presence.interactive : true;
	}

	// ---- MarkParamSurface registration ----

	registerMarkParams(markId: string, surface: MarkParamSurface): void {
		this.#markParams.set(markId, surface);
	}

	unregisterMarkParams(markId: string): void {
		this.#markParams.delete(markId);
	}

	getMarkParams(markId: string): MarkParamSurface | undefined {
		if (!this.isMarkInteractive(markId)) return undefined;
		return this.#markParams.get(markId);
	}

	/**
	 * A mark with bins (`bin.multiplier`), for a Shift+scroll over no mark the
	 * chart knows: any such mark, the step multiplier being the chart's. Through
	 * its bin param the gesture keeps the bounds it is held at and says what it
	 * set. A mark whose data just changed is out of the tooltip manager until its
	 * table is rewritten, so this covers a gesture's second half after a pause.
	 */
	binnedMarkParams(): MarkParamSurface | null {
		for (const [markId, surface] of this.#markParams) {
			if (!this.isMarkInteractive(markId)) continue;
			if (surface.getParams().some((p) => p.id === 'bin.multiplier')) return surface;
		}
		return null;
	}

	/**
	 * When the chart has no binned mark and exactly one mark exposing a
	 * Shift+scroll-scrubbable param, return that mark's surface as fallback.
	 */
	singleScrubParams(): MarkParamSurface | null {
		let found: MarkParamSurface | null = null;
		for (const [markId, surface] of this.#markParams) {
			if (!this.isMarkInteractive(markId)) continue;
			if (surface.getScrubParam()) {
				if (found) return null;
				found = surface;
			}
		}
		return found;
	}

	/** The mark whose param surface `surface` is; null when it is none of this chart's. */
	markIdOfParams(surface: MarkParamSurface): string | null {
		for (const [markId, own] of this.#markParams) {
			if (own === surface) return markId;
		}
		return null;
	}

	/** The one interactive mark with bins (`bin.multiplier`); null when none or several. */
	soleBinnedMarkId(): string | null {
		let found: string | null = null;
		for (const [markId, surface] of this.#markParams) {
			if (!this.isMarkInteractive(markId)) continue;
			if (!surface.getParams().some((p) => p.id === 'bin.multiplier')) continue;
			if (found) return null;
			found = markId;
		}
		return found;
	}

	// ---- Dynamic layers & visibility ----

	/** Dynamic layers currently in intent (immutable array replaced on change; snapshotted by undo). */
	get dynamicLayers(): readonly DynamicLayer[] {
		return this.#dynamicLayers;
	}

	/**
	 * Dynamic layers to keep mounted in `ChartContainer`: current intent layers
	 * plus any recently removed layers still fading out (`#exitingDynamicLayers`).
	 */
	get mountedDynamicLayers(): readonly DynamicLayer[] {
		if (this.#exitingDynamicLayers.length === 0) return this.#dynamicLayers;
		const liveIds = new Set(this.#dynamicLayers.map((l) => l.id));
		const exiting = this.#exitingDynamicLayers.filter((l) => !liveIds.has(l.id));
		return exiting.length === 0 ? this.#dynamicLayers : [...this.#dynamicLayers, ...exiting];
	}

	/**
	 * Add a dynamic mark layer with a ChartConfig-assigned stable ID.
	 * ChartContainer renders each dynamic layer inside its chartCanvas snippet.
	 */
	addMark(spec: MarkSpec, options?: { id?: string }): string {
		const id = options?.id ?? `dyn-${spec.mark}-${++this.#nextDynamicId}`;
		const layer: DynamicLayer = { id, spec };
		const prev = this.#dynamicLayers;
		const next = [...prev, layer];
		this.#setDynamicLayers(prev, next);
		return id;
	}

	/** Remove a dynamic layer by id. Returns true if a dynamic layer was removed. */
	removeMark(id: string): boolean {
		if (!this.#dynamicLayers.some((l) => l.id === id)) return false;
		this.#cancelCrossfadesInvolving(id);
		const prev = this.#dynamicLayers;
		const next = prev.filter((l) => l.id !== id);
		this.#setDynamicLayers(prev, next);
		this.#pendingRestores.delete(id);
		this.#dropUnwantedStalled();
		return true;
	}

	/**
	 * Update `#dynamicLayers` (intent) while keeping removed layers with live
	 * renderers mounted in `#exitingDynamicLayers` until their fade-out rests,
	 * and rescuing any returning layer in place (e.g. mid-fade undo).
	 */
	#setDynamicLayers(prev: readonly DynamicLayer[], next: readonly DynamicLayer[]): void {
		const nextIds = new Set(next.map((l) => l.id));
		let exiting = this.#exitingDynamicLayers.filter((l) => !nextIds.has(l.id));
		const exitingIds = new Set(exiting.map((l) => l.id));
		for (const layer of prev) {
			if (nextIds.has(layer.id) || exitingIds.has(layer.id)) continue;
			const presence = this.#presences.get(layer.id);
			if (presence && presence.mounted && (presence.rendererCount > 0 || presence.heldAtOne)) {
				exiting = [...exiting, layer];
				exitingIds.add(layer.id);
			}
		}
		this.#exitingDynamicLayers = exiting;
		this.#dynamicLayers = next;
	}

	// ---- Derived layers (handoff-owned, outside user undo) ----

	/** Derived layers currently mounted on this chart. */
	get derivedLayers(): readonly DerivedLayer[] {
		return this.#derivedLayers;
	}

	/** Whether `id` is registered as a derived layer (passive on scales, omitted from export/palette). */
	isDerivedLayer(id: string): boolean {
		return this.#derivedLayers.some((l) => l.id === id);
	}

	/**
	 * Mount a handoff-owned derived layer whose reactive `props` follow its base
	 * mark. Optionally registers `onRest`, invoked when the layer reports its
	 * current commit is at rest.
	 */
	mountDerivedLayer(opts: {
		id?: string;
		mark: string;
		parentId: string;
		props: () => Record<string, unknown>;
		onRest?: () => void;
	}): string {
		const id = opts.id ?? `derived-${opts.mark}-${++this.#nextDynamicId}`;
		const layer: DerivedLayer = {
			id,
			mark: opts.mark,
			parentId: opts.parentId,
			props: opts.props
		};
		if (opts.onRest) {
			this.#restListeners.set(id, opts.onRest);
		} else {
			this.#restListeners.delete(id);
		}
		this.#restListenersVersion++;
		const idx = this.#derivedLayers.findIndex((l) => l.id === id);
		if (idx >= 0) {
			const next = this.#derivedLayers.slice();
			next[idx] = layer;
			this.#derivedLayers = next;
		} else {
			this.#derivedLayers = [...this.#derivedLayers, layer];
		}
		return id;
	}

	/** Unmount a derived layer and clear its rest listener. */
	unmountDerivedLayer(id: string): boolean {
		if (this.#restListeners.delete(id)) this.#restListenersVersion++;
		if (!this.#derivedLayers.some((l) => l.id === id)) return false;
		this.#derivedLayers = this.#derivedLayers.filter((l) => l.id !== id);
		return true;
	}

	/** Whether a rest callback is currently registered for `markId`. */
	hasRestListener(markId: string): boolean {
		void this.#restListenersVersion;
		return this.#restListeners.has(markId) || this.#crossfadeRestListeners.has(markId);
	}

	/** Notify any handoff waiting for `markId`'s current commit to rest. */
	notifyRest(markId: string): void {
		this.#restListeners.get(markId)?.();
		this.#crossfadeRestListeners.get(markId)?.();
	}

	/** Non-destructively hide or show any mark (static child or dynamic layer). */
	setMarkHidden(id: string, hidden: boolean): void {
		this.setMarkProp(id, 'hidden', hidden);
	}

	/**
	 * Replace `targetId` with a new dynamic layer: removes `targetId` if it is a
	 * dynamic layer, or hides it non-destructively if it is a static mark, then
	 * mounts `newSpec` as a dynamic layer and returns its assigned ID. The new
	 * layer remembers the static mark it replaced (`replacedId`), so it can be
	 * switched back to (`restoreReplacedMark`).
	 *
	 * When `targetId` has live renderers and `newSpec.mark` reports commit rest,
	 * holds `targetId` at full visibility until the replacement commits and rests,
	 * then fades both in lockstep (reverting intent if the replacement fails).
	 * With `checkpoint`, takes its own undo checkpoint, taken back if it fails.
	 */
	replaceMark(
		targetId: string,
		newSpec: MarkSpec,
		options?: { id?: string; checkpoint?: string }
	): string {
		const newId = options?.id ?? `dyn-${newSpec.mark}-${++this.#nextDynamicId}`;
		this.#switchMarks(targetId, newId, newSpec.mark, options?.checkpoint, () => {
			const prevDynamic = this.#dynamicLayers;
			const target = prevDynamic.find((l) => l.id === targetId);
			const replacedId = target ? target.replacedId : targetId;
			if (target) {
				this.#pendingRestores.delete(targetId);
			} else {
				this.setMarkHidden(targetId, true);
			}
			const layer: DynamicLayer = replacedId
				? { id: newId, spec: newSpec, replacedId }
				: { id: newId, spec: newSpec };
			const base = target ? prevDynamic.filter((l) => l.id !== targetId) : prevDynamic;
			this.#setDynamicLayers(prevDynamic, [...base, layer]);
		});
		return newId;
	}

	/**
	 * The kind of mark (`markType`) the dynamic layer `markId` replaced, while
	 * that mark is still registered and hidden: what `restoreReplacedMark`
	 * would bring back. Null otherwise (none, or shown again by hand).
	 */
	replacedMarkType(markId: string): string | null {
		const replacedId = this.#dynamicLayers.find((l) => l.id === markId)?.replacedId;
		const entry = replacedId ? this.#entries.get(replacedId) : undefined;
		return entry?.hidden ? entry.markType : null;
	}

	/**
	 * Switch the dynamic layer `markId` back to the mark it replaced: remove the
	 * layer and show that mark again, crossfading as `replaceMark` does. False
	 * when there is nothing to restore (`replacedMarkType`).
	 */
	restoreReplacedMark(markId: string, options?: { checkpoint?: string }): boolean {
		const replacedType = this.replacedMarkType(markId);
		const replacedId = this.#dynamicLayers.find((l) => l.id === markId)?.replacedId;
		if (!replacedType || !replacedId) return false;
		this.#switchMarks(markId, replacedId, replacedType, options?.checkpoint, () => {
			const prev = this.#dynamicLayers;
			this.#setDynamicLayers(
				prev,
				prev.filter((l) => l.id !== markId)
			);
			this.#pendingRestores.delete(markId);
			this.setMarkHidden(replacedId, false);
		});
		return true;
	}

	/**
	 * Lay `spec` over `overId` as a new dynamic layer, `overId` staying, dimmed
	 * to `dim` (its opacity param) as the layer fades in: dots over the binned
	 * rects they are the rows of. Returns the layer's id.
	 *
	 * A layer whose mark reports rest waits at alpha 0 for its first rest, as a
	 * replacement does, and only then fades in and dims `overId`: nothing dims
	 * while it loads. If it fails, the step and its `checkpoint` are taken back.
	 */
	layerMark(
		overId: string,
		spec: MarkSpec,
		options?: { checkpoint?: string; dim?: number; id?: string }
	): string {
		this.resolve(null, 'handoff:failed');
		const pushed =
			options?.checkpoint !== undefined ? this.#pushCheckpoint(options.checkpoint) : null;
		const id = options?.id ?? `dyn-${spec.mark}-${++this.#nextDynamicId}`;
		const base = this.#entries.get(overId)?.opacity;
		const overOpacity =
			typeof base === 'number' ? this.getParam(overId, 'opacity', base) : undefined;
		const before: UndoEntry = {
			snapshot: this.#takeSnapshot(),
			dynamicLayers: this.#dynamicLayers
		};
		const layer: DynamicLayer =
			typeof base === 'number'
				? { id, spec, overId, overOpacity, overOpacityBase: base }
				: { id, spec, overId };
		this.#setDynamicLayers(this.#dynamicLayers, [...this.#dynamicLayers, layer]);
		const after: UndoEntry = { snapshot: this.#takeSnapshot(), dynamicLayers: this.#dynamicLayers };
		// What was just laid is what one tunes next.
		this.#chosen = id;
		const dim = () => {
			if (typeof base === 'number' && options?.dim !== undefined) {
				this.setParam(overId, 'opacity', options.dim, base);
			}
		};
		if (REST_REPORTING_MARKS.has(spec.mark)) {
			this.#beginCrossfade(
				id,
				[],
				() => {
					this.#invertStep(before, after);
					if (pushed) this.#takeBackCheckpoint(pushed);
				},
				dim
			);
		} else {
			dim();
		}
		return id;
	}

	/**
	 * The mark Shift+scroll tunes, chosen (j/k, ↑/↓): null, the one hovered.
	 * Exploration state, not intent: outside undo. Read through `chosenMark`,
	 * which forgets a mark no longer tunable.
	 */
	#chosen: string | null = null;

	/** Whether `markId` has a Shift+scroll param and is interactive: one to choose. */
	#tunable(markId: string): boolean {
		return this.isMarkInteractive(markId) && !!this.#markParams.get(markId)?.getScrubParam();
	}

	/** The mark chosen for Shift+scroll, while it is still tunable; null: none chosen. */
	get chosenMark(): string | null {
		const chosen = this.#chosen;
		return chosen !== null && this.#tunable(chosen) ? chosen : null;
	}

	/** Choose `markId` for Shift+scroll (null: none, the hovered mark again). */
	chooseMark(markId: string | null): void {
		this.#chosen = markId;
	}

	/**
	 * Choose the tunable mark `step` along (-1 up, toward the top; +1 down),
	 * top first by draw order, kept at the ends. With none chosen, `from`
	 * (the hovered mark) if tunable, else the top or the bottom. Null when
	 * nothing is tunable.
	 */
	chooseNext(step: number, from: string | null): string | null {
		const marks: string[] = [];
		for (const markId of this.#markParams.keys()) {
			if (this.#tunable(markId)) marks.push(markId);
		}
		if (marks.length === 0) return null;
		marks.sort((a, b) => (this.#orders.get(b) ?? 0) - (this.#orders.get(a) ?? 0));
		const chosen = this.chosenMark;
		let next: string;
		if (chosen !== null) {
			const at = marks.indexOf(chosen);
			next = marks[Math.max(0, Math.min(marks.length - 1, at + step))];
		} else if (from !== null && marks.includes(from)) {
			next = from;
		} else {
			next = step < 0 ? marks[0] : marks[marks.length - 1];
		}
		this.#chosen = next;
		return next;
	}

	/** How many marks Shift+scroll could tune: with more than one, the readout names the one it does. */
	get tunableCount(): number {
		let n = 0;
		for (const markId of this.#markParams.keys()) if (this.#tunable(markId)) n++;
		return n;
	}

	/**
	 * The stack `markId` is in, bottom to top: the mark under, then the layers
	 * laid over it (`layerMark`), in the order laid. A mark with none is a
	 * stack of one.
	 */
	stackOf(markId: string): string[] {
		const base = this.#dynamicLayers.find((l) => l.id === markId)?.overId ?? markId;
		const stack = [base];
		for (const layer of this.#dynamicLayers) {
			if (layer.overId === base) stack.push(layer.id);
		}
		return stack;
	}

	/** The live layer laid over `markId` (`layerMark`), or null. */
	layerOver(markId: string): string | null {
		return this.#dynamicLayers.find((l) => l.overId === markId)?.id ?? null;
	}

	/** The kind of mark (`markType`) the layer `markId` was laid over, while it is there; else null. */
	laidOverMarkType(markId: string): string | null {
		const overId = this.#dynamicLayers.find((l) => l.id === markId)?.overId;
		return overId ? (this.#entries.get(overId)?.markType ?? null) : null;
	}

	/**
	 * Take away the layer `markId` laid over another (`layerMark`): it fades
	 * out, and the mark under it gets back the opacity it had, or its prop's
	 * where the app has changed that since. False when it is no such layer.
	 */
	removeLayer(markId: string, options?: { checkpoint?: string }): boolean {
		const layer = this.#dynamicLayers.find((l) => l.id === markId);
		if (!layer?.overId) return false;
		if (options?.checkpoint !== undefined) this.checkpoint(options.checkpoint);
		this.removeMark(markId);
		const base = this.#entries.get(layer.overId)?.opacity;
		if (typeof base === 'number') {
			if (layer.overOpacity !== undefined && layer.overOpacityBase === base) {
				this.setParam(layer.overId, 'opacity', layer.overOpacity, base);
			} else {
				this.clearParam(layer.overId, 'opacity');
			}
		}
		return true;
	}

	/**
	 * Switch from `outgoingId` to `incomingId` by `mutate` (the intent change):
	 * when the outgoing mark is drawn and the incoming one reports rest, hold
	 * the outgoing at full visibility until the incoming rests, then crossfade;
	 * if the incoming fails, take the step back (#invertStep), and with it the
	 * `checkpoint` the switch took, unless an edit has been checkpointed since.
	 */
	#switchMarks(
		outgoingId: string,
		incomingId: string,
		incomingMark: string,
		checkpoint: string | undefined,
		mutate: () => void
	): void {
		this.resolve(null, 'handoff:failed');
		this.#cancelCrossfadesInvolving(outgoingId, true);
		const pushed = checkpoint !== undefined ? this.#pushCheckpoint(checkpoint) : null;

		const outgoingPresence = this.#presences.get(outgoingId);
		const incomingPresence = this.#presences.get(incomingId);
		const incomingAlreadyLive = Boolean(
			incomingPresence?.mounted && incomingPresence.rendererCount > 0
		);
		const shouldWait = Boolean(
			outgoingPresence?.mounted &&
				outgoingPresence.rendererCount > 0 &&
				!incomingAlreadyLive &&
				REST_REPORTING_MARKS.has(incomingMark)
		);
		if (shouldWait) outgoingPresence!.holdCrossfadeOut();
		const before: UndoEntry | null = shouldWait
			? { snapshot: this.#takeSnapshot(), dynamicLayers: this.#dynamicLayers }
			: null;

		mutate();

		if (!before) {
			// No wait (a mid-fade reversal, or nothing drawn to hold): both sides
			// reconciled now, outgoing first, so their interactive predicates
			// (legend, tooltips) swap at once rather than in effect order, as
			// an undo's do.
			this.#presences.get(outgoingId)?.sync();
			this.#presences.get(incomingId)?.sync();
		}
		if (before) {
			const after: UndoEntry = {
				snapshot: this.#takeSnapshot(),
				dynamicLayers: this.#dynamicLayers
			};
			this.#beginCrossfade(incomingId, [outgoingId], () => {
				this.#invertStep(before, after);
				if (pushed) this.#takeBackCheckpoint(pushed);
			});
		}
		this.#dropUnwantedStalled();
	}

	/**
	 * Register a waiting crossfade handoff between `outgoingIds` (already held at
	 * alpha 1) and `incomingId` (held at alpha 0 until its first commit rests).
	 */
	#beginCrossfade(
		incomingId: string,
		outgoingIds: readonly string[],
		revert: () => void,
		onFade?: () => void
	): void {
		const incomingPresence = this.#presences.get(incomingId);
		if (incomingPresence) {
			incomingPresence.holdCrossfadeIn();
		}

		const cleanup = () => {
			this.#activeCrossfades.delete(incomingId);
			if (this.#crossfadeRestListeners.delete(incomingId)) {
				this.#restListenersVersion++;
			}
		};

		const handoff = new CrossfadeHandoff({
			incomingId,
			outgoingIds,
			timeoutMs: HANDOFF_TIMEOUT_MS,
			reading: () => this.#presences.get(incomingId)?.reading ?? false,
			onTimeout: () => {
				cleanup();
				// Neither rested nor reading: stop waiting and fade to what the
				// user asked for as it is, so intent and screen agree. Said until
				// the mark rests after all.
				for (const outId of outgoingIds) {
					this.#presences.get(outId)?.releaseCrossfadeOut();
				}
				this.#presences.get(incomingId)?.releaseCrossfadeIn();
				onFade?.();
				this.report({
					markId: incomingId,
					kind: 'handoff:stalled',
					severity: 'warning',
					message: 'The new mark has not finished drawing.'
				});
				this.#stalled.add(incomingId);
				this.#crossfadeRestListeners.set(incomingId, () => this.#dropStalled(incomingId));
				this.#restListenersVersion++;
			},
			onStartFade: () => {
				cleanup();
				// Release outgoing before incoming in the same turn so their
				// TransitionClocks start on the exact same frame (`out: 1 → 0`,
				// `in: 0 → 1`) and legend/interaction predicates never overlap.
				for (const outId of outgoingIds) {
					this.#presences.get(outId)?.releaseCrossfadeOut();
				}
				this.#presences.get(incomingId)?.releaseCrossfadeIn();
				onFade?.();
			},
			onCancel: (deferSync) => {
				cleanup();
				if (deferSync) {
					this.#presences.get(incomingId)?.clearCrossfadeHolds();
					for (const outId of outgoingIds) {
						this.#presences.get(outId)?.clearCrossfadeHolds();
					}
				} else {
					this.#presences.get(incomingId)?.releaseCrossfadeIn();
					for (const outId of outgoingIds) {
						this.#presences.get(outId)?.releaseCrossfadeOut();
					}
				}
			},
			onFatalRevert: (message) => {
				cleanup();
				// Drop any fatal problems recorded for the failed incoming mark so the
				// restored chart isn't covered by a fatal panel; surface as a warning strip.
				const remaining = this.#problems.filter((p) => p.markId !== incomingId);
				this.#problems = remaining.length === 0 ? NO_PROBLEMS : remaining;
				revert();
				// Settle incoming immediately at alpha 0 (never fade it in): if it was a
				// dynamic layer removed by `revert()`, destroy its presence now so it
				// never briefly flips `interactive = true` before Svelte unmounts it; if
				// static, `sync()` sees `hidden === true` while held at 0 and unmounts.
				const incomingPresence = this.#presences.get(incomingId);
				if (incomingPresence) {
					if (
						!this.mountedDynamicLayers.some((l) => l.id === incomingId) &&
						!this.#entries.get(incomingId)?.hidden
					) {
						incomingPresence.destroy();
					} else {
						incomingPresence.sync();
					}
				}
				// Release outgoing (now wanted again → stays smoothly at alpha 1).
				for (const outId of outgoingIds) {
					this.#presences.get(outId)?.releaseCrossfadeOut();
				}
				this.report({
					markId: null,
					kind: 'handoff:failed',
					severity: 'warning',
					message: `Couldn't switch mark: ${message}`
				});
			}
		});

		this.#activeCrossfades.set(incomingId, { handoff, incomingId, outgoingIds });
		this.#crossfadeRestListeners.set(incomingId, () => handoff.onIncomingRest());
		this.#restListenersVersion++;
	}

	/** A stalled mark rested or left: its warning and the listener waiting to clear it go. */
	#dropStalled(markId: string): void {
		if (!this.#stalled.delete(markId)) return;
		this.resolve(markId, 'handoff:stalled');
		if (this.#crossfadeRestListeners.delete(markId)) this.#restListenersVersion++;
	}

	/**
	 * Stalled marks no longer wanted (replaced, removed, hidden, undone) leave
	 * without unregistering when they stay registered hidden or never mounted.
	 */
	#dropUnwantedStalled(): void {
		if (this.#stalled.size === 0) return;
		const wanted = this.#wantedMarkIds();
		for (const id of [...this.#stalled]) {
			if (!wanted.has(id)) this.#dropStalled(id);
		}
	}

	#cancelCrossfadesInvolving(markId: string, deferSync = false): void {
		for (const active of [...this.#activeCrossfades.values()]) {
			if (active.incomingId === markId || active.outgoingIds.includes(markId)) {
				active.handoff.cancel(deferSync);
			}
		}
	}

	#cancelAllCrossfades(deferSync = false): void {
		for (const active of [...this.#activeCrossfades.values()]) {
			active.handoff.cancel(deferSync);
		}
	}

	/** Set of non-derived mark IDs currently wanted visible in intent. */
	#wantedMarkIds(): Set<string> {
		const wanted = new Set<string>();
		const liveDynamicIds = new Set(this.#dynamicLayers.map((l) => l.id));
		for (const id of liveDynamicIds) {
			const entry = this.#entries.get(id);
			if (!entry || !entry.hidden) wanted.add(id);
		}
		for (const [id, entry] of this.#entries) {
			if (entry.derived || liveDynamicIds.has(id) || this.isDynamicLayerExiting(id)) continue;
			if (!entry.hidden) wanted.add(id);
		}
		return wanted;
	}

	#markTypeOf(markId: string): string | null {
		const dyn = this.#dynamicLayers.find((l) => l.id === markId);
		if (dyn) return dyn.spec.mark;
		return this.#entries.get(markId)?.markType ?? null;
	}

	// ---- Mutation (palette / programmatic) ----

	setMarkProp(id: string, key: string, value: unknown): void {
		if (!this.#channels.get(id)?.has(key)) return;
		const entry = this.#entries.get(id);
		if (entry) (entry as Record<string, unknown>)[key] = value;
		if (key === 'hidden' && value) this.#dropUnwantedStalled();
	}

	revertMarkProp(id: string, key: string): void {
		const ch = this.#channels.get(id)?.get(key);
		if (ch) ch.reset();
	}

	revertMark(id: string): void {
		const channels = this.#channels.get(id);
		if (!channels) return;
		for (const ch of channels.values()) {
			ch.reset();
		}
	}

	// ---- Preview ----

	/** Preview a property change. Renders immediately; cancelPreview reverts.
	 *  Use id='__chart__' for chart-level props. */
	beginPreview(id: string, key: string, value: unknown): void {
		const ch = this.#channel(id, key);
		if (!ch) return;
		this.#previewStack.push({ id, key, prev: ch.override });
		ch.current = value;
	}

	#channel(id: string, key: string): Overridable<unknown> | undefined {
		return (id === '__chart__' ? this.#chartChannels : this.#channels.get(id))?.get(key);
	}

	/** Accept the previewed changes. */
	commitPreview(): void {
		this.#previewStack = [];
	}

	/** Revert all previewed changes in reverse order. */
	cancelPreview(): void {
		for (let i = this.#previewStack.length - 1; i >= 0; i--) {
			const { id, key, prev } = this.#previewStack[i];
			this.#channel(id, key)?.restore(prev);
		}
		this.#previewStack = [];
	}

	/** Whether a preview is currently active. */
	get previewing(): boolean {
		return this.#previewStack.length > 0;
	}

	// ---- Undo / Redo ----

	/** Snapshot current state for undo. Call before making changes. */
	checkpoint(description?: string): void {
		this.#undoStack.push({
			description,
			snapshot: this.#takeSnapshot(),
			chartSnapshot: this.#takeChartSnapshot(),
			dynamicLayers: this.#dynamicLayers
		});
		this.#redoStack = [];
	}

	/** Push a checkpoint, remembering the redo stack it cleared (`#takeBackCheckpoint`). */
	#pushCheckpoint(description: string): { entry: UndoEntry; redo: UndoEntry[] } {
		const redo = this.#redoStack;
		this.checkpoint(description);
		return { entry: this.#undoStack[this.#undoStack.length - 1], redo };
	}

	/**
	 * Take back a checkpoint for a step that did not happen, and the redo stack
	 * it cleared, unless another checkpoint has been pushed since.
	 */
	#takeBackCheckpoint(pushed: { entry: UndoEntry; redo: UndoEntry[] }): void {
		if (this.#undoStack.at(-1) !== pushed.entry) return;
		this.#undoStack.pop();
		if (this.#redoStack.length === 0) this.#redoStack = pushed.redo;
	}

	/**
	 * Snapshot current state before running `fn`, pushing the checkpoint (and
	 * clearing redo) only when `fn` returns true. Leaves both stacks untouched
	 * on a no-op (e.g. Shift+scroll at a bound or under a step threshold).
	 */
	checkpointIf(fn: () => boolean, description?: string): boolean {
		const entry: UndoEntry = {
			description,
			snapshot: this.#takeSnapshot(),
			chartSnapshot: this.#takeChartSnapshot(),
			dynamicLayers: this.#dynamicLayers
		};
		const changed = fn();
		if (changed) {
			this.#undoStack.push(entry);
			this.#redoStack = [];
		}
		return changed;
	}

	/** Undo to the last checkpoint. */
	undo(): boolean {
		const prev = this.#undoStack.pop();
		if (!prev) return false;
		const current: UndoEntry = {
			snapshot: this.#takeSnapshot(),
			chartSnapshot: this.#takeChartSnapshot(),
			dynamicLayers: this.#dynamicLayers
		};
		this.#redoStack.push(current);
		this.#applyUndoRedoTransition(prev, current, 'undo');
		return true;
	}

	/** Redo the last undone change. */
	redo(): boolean {
		const next = this.#redoStack.pop();
		if (!next) return false;
		const current: UndoEntry = {
			snapshot: this.#takeSnapshot(),
			chartSnapshot: this.#takeChartSnapshot(),
			dynamicLayers: this.#dynamicLayers
		};
		this.#undoStack.push(current);
		this.#applyUndoRedoTransition(next, current, 'redo');
		return true;
	}

	/**
	 * Apply an undo or redo snapshot, preserving deferred dynamic-layer fade-outs
	 * and engaging the "outgoing waits for incoming rest" crossfade rule whenever
	 * the step swaps out live mark(s) for an incoming mark that is not yet drawn.
	 * Mid-fade reversals skip the wait and reverse immediately from current alpha.
	 */
	#applyUndoRedoTransition(
		target: UndoEntry,
		rollback: UndoEntry,
		direction: 'undo' | 'redo'
	): void {
		this.resolve(null, 'handoff:failed');
		this.#cancelAllCrossfades(true);

		const prevWanted = this.#wantedMarkIds();
		const prevDynamic = this.#dynamicLayers;

		// Predict which marks are leaving and entering so outgoing holds can be
		// engaged before dynamic-layer exit / hidden flags flip.
		const nextDynamicIds = new Set(target.dynamicLayers.map((l) => l.id));
		const nextWanted = new Set<string>();
		for (const id of nextDynamicIds) {
			if (!this.#hiddenIn(target.snapshot, id)) nextWanted.add(id);
		}
		for (const [id, entry] of this.#entries) {
			if (entry.derived || nextDynamicIds.has(id)) continue;
			// A dynamic layer that is not in target.dynamicLayers is leaving.
			if (prevDynamic.some((l) => l.id === id) || this.isDynamicLayerExiting(id)) continue;
			if (!this.#hiddenIn(target.snapshot, id)) nextWanted.add(id);
		}

		const outgoingIds = [...prevWanted].filter((id) => !nextWanted.has(id));
		const incomingIds = [...nextWanted].filter((id) => !prevWanted.has(id));
		const liveOutgoing = outgoingIds.filter((id) => {
			const p = this.#presences.get(id);
			return Boolean(p?.mounted && p.rendererCount > 0);
		});

		const incomingId = incomingIds.length === 1 ? incomingIds[0] : null;
		const incomingAlreadyLive = Boolean(
			incomingId &&
				this.#presences.get(incomingId)?.mounted &&
				(this.#presences.get(incomingId)?.rendererCount ?? 0) > 0
		);
		const incomingMarkType =
			incomingId != null
				? (target.dynamicLayers.find((l) => l.id === incomingId)?.spec.mark ??
					this.#markTypeOf(incomingId))
				: null;
		const shouldWait = Boolean(
			incomingId &&
				liveOutgoing.length > 0 &&
				!incomingAlreadyLive &&
				incomingMarkType &&
				REST_REPORTING_MARKS.has(incomingMarkType)
		);

		if (shouldWait) {
			for (const outId of liveOutgoing) {
				this.#presences.get(outId)?.holdCrossfadeOut();
			}
		}

		this.#setDynamicLayers(prevDynamic, target.dynamicLayers);
		this.#restoreSnapshot(target.snapshot);
		if (target.chartSnapshot) restoreOverrides(this.#chartChannels, target.chartSnapshot);
		this.#dropUnwantedStalled();

		if (shouldWait && incomingId) {
			this.#beginCrossfade(incomingId, liveOutgoing, () => {
				this.#invertStep(rollback, target);
				// The step did not happen: its entry goes back to the stack it came
				// from, and the entry pushed for it comes off, unless either stack
				// moved while the handoff waited (an edit checkpointed in between).
				const [from, to] =
					direction === 'undo'
						? [this.#undoStack, this.#redoStack]
						: [this.#redoStack, this.#undoStack];
				if (to.at(-1) === rollback) {
					to.pop();
					from.push(target);
				}
			});
		} else if (!shouldWait) {
			// Mid-fade reversal or non-waiting transition: reconcile outgoing and
			// incoming presences synchronously in the same turn so their interactive
			// predicates (legend/tooltips) swap atomically without waiting for
			// staggered child $effect flushes.
			for (const outId of outgoingIds) {
				this.#presences.get(outId)?.sync();
			}
			for (const inId of incomingIds) {
				this.#presences.get(inId)?.sync();
			}
		}
	}

	/**
	 * Take back one step of intent, from `before` to `after`, leaving whatever
	 * changed since: the dynamic layers it added go, the ones it removed come
	 * back, and a channel goes back to its `before` value only while it still
	 * holds its `after` value. An edit made while a handoff waited survives
	 * the handoff's revert.
	 */
	#invertStep(before: UndoEntry, after: UndoEntry): void {
		const beforeIds = new Set(before.dynamicLayers.map((l) => l.id));
		const afterIds = new Set(after.dynamicLayers.map((l) => l.id));
		const current = this.#dynamicLayers;
		const next = current.filter((l) => beforeIds.has(l.id) || !afterIds.has(l.id));
		before.dynamicLayers.forEach((layer, index) => {
			if (afterIds.has(layer.id) || next.some((l) => l.id === layer.id)) return;
			next.splice(Math.min(index, next.length), 0, layer);
		});
		for (const id of afterIds) {
			if (!beforeIds.has(id)) this.#pendingRestores.delete(id);
		}
		if (next.length !== current.length || next.some((l, i) => l !== current[i])) {
			this.#setDynamicLayers(current, next);
		}

		for (const [id, was] of before.snapshot) {
			const channels = this.#channels.get(id);
			const became = after.snapshot.get(id);
			if (channels) {
				if (became) invertOverrides(channels, was, became);
			} else if (next.some((l) => l.id === id)) {
				// A layer back in intent but not yet remounted: what it held comes
				// back with it, on registration.
				this.#pendingRestores.set(id, was);
			}
		}

		if (before.chartSnapshot && after.chartSnapshot) {
			invertOverrides(this.#chartChannels, before.chartSnapshot, after.chartSnapshot);
		}
	}

	get canUndo(): boolean {
		return this.#undoStack.length > 0;
	}

	get canRedo(): boolean {
		return this.#redoStack.length > 0;
	}

	#takeSnapshot(): ChannelSnapshot {
		const snapshot: ChannelSnapshot = new Map();
		for (const [id, channels] of this.#channels) snapshot.set(id, overridesOf(channels));
		return snapshot;
	}

	#restoreSnapshot(snapshot: ChannelSnapshot): void {
		const liveDynamicIds = new Set(this.#dynamicLayers.map((l) => l.id));
		for (const id of this.#pendingRestores.keys()) {
			if (!liveDynamicIds.has(id)) this.#pendingRestores.delete(id);
		}
		for (const [id, overrides] of snapshot) {
			const channels = this.#channels.get(id);
			if (channels) restoreOverrides(channels, overrides);
			else if (liveDynamicIds.has(id)) this.#pendingRestores.set(id, overrides);
		}
	}

	/** Whether mark `id` is hidden once `snapshot` is restored; one not in it stays as it is. */
	#hiddenIn(snapshot: ChannelSnapshot, id: string): boolean {
		const overrides = snapshot.get(id);
		const channel = this.#channels.get(id)?.get('hidden');
		// Not mounted, a layer to come back: a spec cannot say hidden, only an override.
		if (!channel) return Boolean(overrides?.get('hidden')?.value);
		return Boolean(overrides ? channel.valueOf(overrides.get('hidden')) : channel.current);
	}

	#takeChartSnapshot(): OverrideSnapshot | undefined {
		return this.#chartChannels.size ? overridesOf(this.#chartChannels) : undefined;
	}

	// ---- Read access ----

	/** All mark entries — reactive, updates when marks added/removed. */
	get entries(): Map<string, MarkEntry> {
		return this.#entries;
	}
}
