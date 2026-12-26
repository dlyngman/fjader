import { getContext, onDestroy, untrack } from 'svelte';
import { getGPUContext } from '$lib/gpu';
import type { GPUCoordinator } from '$lib/gpu/GPUCoordinator.svelte';
import type { MarkEntry, PropGetters } from '$lib/config/ChartConfig.svelte';
import type { MarkPresence } from '$lib/lod/MarkPresence.svelte';
import type { FilterGroup } from '$lib/query-engine/FilterGroup.svelte';
import type { FilterGroupRegistry } from '$lib/query-engine/FilterGroupRegistry.svelte';
import type { QueryEngine } from '$lib/query-engine/QueryEngine';
import type { ScaleRegistry } from '$lib/scales/ScaleRegistry.svelte';
import type { ChartContext, WebGPUCanvasContext } from '$lib/types';
import { MarkLifecycleV2 } from './MarkLifecycleV2.svelte';
import { createMarkPresence, LifecycleMount } from './mount-lifecycle.svelte';

type TooltipManager = NonNullable<ChartContext['tooltipManager']>;
/** What a mark registers with the chart's tooltip manager. */
export type TooltipRegistration = Parameters<TooltipManager['registerMark']>[1];

/** A GPU driver as the host holds it: made by the mark, destroyed by the host. */
export interface MarkDriver {
	destroy(): void;
}

/** What a driver is made with: the chart, its canvas and the GPU coordinator. */
export interface DriverEnv {
	chartContext: ChartContext;
	webGPUContext: WebGPUCanvasContext;
	gpuCoordinator: GPUCoordinator | null;
}

/** A driver slot: the driver alive now, or null. Reactive. */
export interface DriverSlot<D extends MarkDriver> {
	readonly current: D | null;
}

export interface MarkHostOptions<E extends MarkEntry | null = MarkEntry> {
	markId: string;
	/** The mark's type on ChartConfig ('bary', 'dots', …): spec export reads it. */
	markType: string;
	/**
	 * The mark's props as getters, registered on ChartConfig (`entry`). Null for
	 * a mark that registers nothing (a rule drawn from constants): its entry is
	 * then null, and `hidden` says whether it is hidden.
	 */
	props: E extends MarkEntry ? PropGetters : PropGetters | null;
	/** Whether a mark with no entry is hidden (an entry's own `hidden` otherwise). */
	hidden?: () => boolean;
	/** The filter group a mark with no entry is in (an entry's own `selection` otherwise). */
	selection?: () => unknown;
	/**
	 * A derived layer (a smoothing overlay): no presence registration, no
	 * entrance fade. A function is asked once, with the chart (a line asks
	 * ChartConfig whether its id is a derived layer's).
	 */
	isDerived?: boolean | ((chartContext: ChartContext) => boolean);
	/** Whether the mark is still reading what it asked for (MarkPresenceOptions.reading). */
	reading?: () => boolean;
}

/**
 * What every mark component does around its own channels, written once: the
 * contexts it reads, its ChartConfig entry, its presence, its lifecycle mount,
 * its tooltip registration, its drivers, and its teardown, in that order.
 *
 * Built in the mark's script, like LifecycleMount: the effects it makes belong
 * to the component. The mark keeps what is its own: channels, scale
 * requirements, data resolution, its drivers' inputs, label hosts, and the
 * snippets it renders.
 *
 * Teardown does not depend on the order Svelte runs a component's effect
 * cleanups and onDestroy callbacks in: the host holds every driver it made
 * and destroys them first (a driver retains its renderer by mark id), then the
 * lifecycle, then takes the mark off the chart and releases what is retained.
 */
export class MarkHost<E extends MarkEntry | null = MarkEntry> {
	readonly markId: string;
	readonly chartContext: ChartContext;
	readonly queryEngine: QueryEngine;
	readonly scaleRegistry: ScaleRegistry;
	readonly filterGroups: FilterGroupRegistry;
	readonly gpuCoordinator: GPUCoordinator | null;
	readonly webGPUContext: WebGPUCanvasContext;
	/** The mark's ChartConfig entry; null only for a host made with `props: null`. */
	readonly entry: E;
	readonly presence: MarkPresence;
	/** Whether the mark is a derived layer (MarkHostOptions.isDerived). */
	readonly isDerived: boolean;

	#mount: LifecycleMount | null = null;
	/** The selection of a mark with no entry (MarkHostOptions.selection). */
	readonly #selection: (() => unknown) | undefined;
	/** What the mark tears down itself (onTeardown), after its drivers. */
	#teardowns: (() => void)[] = [];
	/** The drivers alive now, in the order they were made: plain, read only at teardown. */
	#drivers = new Set<MarkDriver>();
	/** What every driver is made with (mountDriver's `make`). */
	readonly #env: DriverEnv;

	constructor(opts: MarkHostOptions<E>) {
		const { markId, markType, props, isDerived, reading, hidden, selection } = opts;
		this.#selection = selection;
		this.markId = markId;
		this.chartContext = getContext<ChartContext>('chart');
		this.queryEngine = getContext<QueryEngine>('query-engine');
		this.scaleRegistry = getContext<ScaleRegistry>('scale-registry');
		this.filterGroups = getContext<FilterGroupRegistry>('filter-groups');
		this.gpuCoordinator = getGPUContext();
		this.webGPUContext = getContext<WebGPUCanvasContext>('webgpu-canvas');
		this.#env = {
			chartContext: this.chartContext,
			webGPUContext: this.webGPUContext,
			gpuCoordinator: this.gpuCoordinator
		};
		this.isDerived =
			typeof isDerived === 'function' ? isDerived(this.chartContext) : (isDerived ?? false);
		this.entry = (
			props ? this.chartContext.config.registerMark(markId, markType, props) : null
		) as E;
		this.presence = createMarkPresence({
			markId,
			chartContext: this.chartContext,
			intent: () => !(this.entry ? this.entry.hidden : hidden?.()),
			isDerived: this.isDerived,
			reading
		});
		onDestroy(() => this.#teardown());
	}

	/** The mark's lifecycle, once built (null while waiting, hidden or rebuilding). */
	get lifecycle(): MarkLifecycleV2 | null {
		return this.#mount?.current ?? null;
	}

	/** The mark's `selection`: its entry's, or a mark with no entry's own. */
	get selection(): unknown {
		return this.entry ? this.entry.selection : this.#selection?.();
	}

	/** The filter group the mark's `selection` names. */
	get filterGroup(): FilterGroup {
		return this.filterGroups.get(this.selection as string | undefined);
	}

	/**
	 * Build the lifecycle, and rebuild it when what `track` reads changes. Call
	 * it once what `create` reads is declared. The mark's selection is tracked
	 * here, for every mark: its filter group is read when the lifecycle is built.
	 */
	mountLifecycle(opts: {
		track: () => void;
		create: () => MarkLifecycleV2 | null;
		retain?: boolean;
	}): void {
		this.#mount = new LifecycleMount({
			markId: this.markId,
			chartContext: this.chartContext,
			gpuCoordinator: this.gpuCoordinator,
			track: () => {
				void this.selection;
				opts.track();
			},
			hidden: () => !this.presence.mounted,
			create: opts.create,
			retain: opts.retain
		});
	}

	/**
	 * A lifecycle for this mark, from its config: what `create` returns once the
	 * mark has what it needs. The query engine, chart, id and filter group are
	 * the host's; `options` are the lifecycle's own (a mark's onMarkLOD).
	 */
	createLifecycle(
		config: ConstructorParameters<typeof MarkLifecycleV2>[0],
		reactiveConfig: ConstructorParameters<typeof MarkLifecycleV2>[1],
		options?: ConstructorParameters<typeof MarkLifecycleV2>[6]
	): MarkLifecycleV2 {
		return new MarkLifecycleV2(
			config,
			reactiveConfig,
			this.queryEngine,
			this.chartContext,
			this.markId,
			this.filterGroup,
			options
		);
	}

	/**
	 * Register the mark's tooltip while it can answer one: the chart has a
	 * tooltip manager, the mark wants tooltips (`enabled`, its `tooltip` prop
	 * by default), its lifecycle has a tooltip table, and it is interactive.
	 * `build` runs untracked: what it reads (scale types, the colour scale)
	 * must not unregister and register the mark again. A `bin()` channel's step
	 * is asked of the lifecycle when a value is written, not here: it changes
	 * with the view and Shift+scroll.
	 */
	mountTooltip(
		build: () => TooltipRegistration,
		enabled: () => unknown = () => this.entry?.tooltip
	): void {
		$effect(() => {
			const tm = this.chartContext.tooltipManager;
			if (!tm || !enabled() || !this.lifecycle?.tooltipEnabled || !this.presence.interactive)
				return;
			untrack(() => {
				const config = build();
				const fields = this.lifecycle?.tooltipFields;
				tm.registerMark(this.markId, {
					...config,
					...(fields && {
						channelFields: { ...config.channelFields, ...fields },
						complete: (row) => this.lifecycle?.completeTooltipRow(row) ?? row
					}),
					binStep: (channel) => this.lifecycle?.binStepOf(channel) ?? null
				});
			});
			return () => tm.unregisterMark(this.markId);
		});
	}

	/**
	 * Make a driver while `canDraw` holds, and again when `key` changes (a
	 * curve compiled into the shader). Only those two are read here: the
	 * driver is made untracked, and its own effects (children of this one)
	 * track what they read. A mark with several drivers calls this for each,
	 * in the order they mount; the slot returned is the driver alive now, for
	 * a driver that reads another's buffers (an area's outlines, its fill's).
	 */
	mountDriver<D extends MarkDriver>(opts: {
		canDraw: () => boolean;
		make: (env: DriverEnv) => D;
		key?: () => unknown;
		/**
		 * Keep the driver from when it can first draw until the mark is unmounted
		 * or hidden, not only while `canDraw` holds: a column switch replaces the
		 * lifecycle, and for a few frames its inputs are missing; the driver sees
		 * both sides of it and keeps drawing what it last committed (Dots, Text).
		 */
		keep?: boolean;
	}): DriverSlot<D> {
		let current = $state.raw<D | null>(null);
		// A boolean of its own: a driver made sets `current`, which leaves a kept
		// driver wanted, so the effect below does not run again for it.
		const wanted = $derived(
			opts.keep ? this.presence.mounted && (current !== null || opts.canDraw()) : opts.canDraw()
		);
		$effect(() => {
			if (!wanted) return;
			opts.key?.();
			const driver = untrack(() => opts.make(this.#env));
			this.#drivers.add(driver);
			current = driver;
			return () => {
				if (current === driver) current = null;
				if (this.#drivers.delete(driver)) driver.destroy();
			};
		});
		return {
			get current() {
				return current;
			}
		};
	}

	/**
	 * What a driver calls when what it drew is at rest (its `onRest` input),
	 * or null when the chart has no rest listener for the mark: the mark is at
	 * rest once its result is current, the rows its query's as it is now (a
	 * result of the query before, still in flight when a param changed, comes
	 * to rest too and is not what is waited for). Read by the driver's own
	 * effects; the report itself is untracked, because the store can say a
	 * commit's rest from inside the driver's effect, which must not then
	 * follow the mark's query.
	 */
	get onRest(): (() => void) | null {
		return this.chartContext.config.hasRestListener(this.markId) ? this.#reportRest : null;
	}

	#reportRest = (): void => {
		untrack(() => {
			if (this.lifecycle?.resultIsCurrent) this.chartContext.config.notifyRest(this.markId);
		});
	};

	/**
	 * Say the mark is at rest when its result is empty: an empty result leaves
	 * `canDraw` false, so no driver commits and none reports rest, and a
	 * handoff waiting on the mark (a crossfade, a switch) must not stall. Once
	 * the result is current, for a chart that listens.
	 */
	reportRestWhenEmpty(count: () => number): void {
		$effect(() => {
			const setup = this.lifecycle;
			if (
				!this.presence.mounted ||
				!setup ||
				setup.dataVersion <= 0 ||
				count() !== 0 ||
				!this.chartContext.config.hasRestListener(this.markId)
			) {
				return;
			}
			untrack(() => {
				if (setup.resultIsCurrent) this.chartContext.config.notifyRest(this.markId);
			});
		});
	}

	/**
	 * Something the mark tears down itself (a rung, a decimator): after its
	 * drivers, before its lifecycle.
	 */
	onTeardown(fn: () => void): void {
		this.#teardowns.push(fn);
	}

	#teardown(): void {
		// Last made first: a driver may read an earlier one's buffers (an area's
		// outlines read its fill's).
		for (const driver of [...this.#drivers].reverse()) driver.destroy();
		this.#drivers.clear();
		for (const fn of this.#teardowns) fn();
		this.#mount?.destroy();
		// The chart takes back what the mark contributed (extents, requirements).
		this.chartContext.unregisterMark(this.markId);
		this.gpuCoordinator?.releaseRetained(this.markId);
	}
}
