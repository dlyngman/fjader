import { onDestroy, untrack } from 'svelte';
import type { GPUCoordinator } from '$lib/gpu/GPUCoordinator.svelte';
import { MarkPresence } from '$lib/lod/MarkPresence.svelte';
import type { ChartContext } from '$lib/types';
import type { MarkLifecycleV2 } from './MarkLifecycleV2.svelte';

export interface LifecycleMountOptions {
	markId: string;
	chartContext: ChartContext;
	gpuCoordinator: GPUCoordinator | null | undefined;
	/** Reactive dependencies whose change rebuilds the lifecycle (tracked inside the $effect). */
	track: () => void;
	/** Whether this mark is currently hidden (`() => Boolean(entry.hidden)`). */
	hidden: () => boolean;
	/**
	 * Build a new MarkLifecycleV2 when ready, or return null while waiting on
	 * scale types, table, or prop errors. Runs inside untrack().
	 */
	create: () => MarkLifecycleV2 | null;
	/** Retain the previous GPU renderer across non-hide rebuilds (default true). */
	retain?: boolean;
}

/**
 * Shared lifecycle mount / rebuild / hide-suspend / show-resume coordinator
 * used by all mark components.
 *
 * - On hide (`hidden()` true): releases any retained GPU renderer (never calls
 *   `markForRetain` since no successor will arrive), destroys `MarkLifecycleV2`,
 *   and calls `chartContext.suspendMark(markId)` to release extents, scale-type
 *   requirements, parallel columns, and entrance hold while keeping the
 *   `ChartConfig` entry alive.
 * - On initial visible mount or show after hide: calls `chartContext.resumeMark(markId)`
 *   before constructing `MarkLifecycleV2` so both unhidden marks and dynamic
 *   layers remounted under a previously departed stable ID can place extents.
 * - On visible rebuild whose `create()` returns `null`: releases the retain so
 *   no renderer is left stranded without a successor.
 */
export class LifecycleMount {
	current = $state.raw<MarkLifecycleV2 | null>(null);
	#suspended = false;
	#needsResume = true;
	#opts: LifecycleMountOptions;

	constructor(opts: LifecycleMountOptions) {
		this.#opts = opts;
		$effect(() => {
			const isHidden = opts.hidden();
			if (!isHidden) opts.track();
			untrack(() => this.sync(isHidden));
		});
	}

	/** Apply current hidden/visible state (public so unit tests can drive it directly). */
	sync(isHidden: boolean = this.#opts.hidden()): void {
		const { markId, chartContext, gpuCoordinator, create, retain = true } = this.#opts;
		if (isHidden) {
			gpuCoordinator?.releaseRetained(markId);
			this.current?.destroy();
			this.current = null;
			if (!this.#suspended) {
				chartContext.suspendMark?.(markId);
				this.#suspended = true;
			}
			this.#needsResume = true;
			return;
		}
		if (this.#needsResume) {
			chartContext.resumeMark?.(markId);
			this.#suspended = false;
			this.#needsResume = false;
		}
		// A lifecycle built in place of another, the mark still mounted and shown:
		// told so, since what the chart shows then is its predecessor's (its view).
		const replaces = this.current !== null;
		if (this.current && retain) {
			gpuCoordinator?.markForRetain(markId);
		}
		this.current?.destroy();
		this.current = null;
		this.current = create();
		if (replaces) this.current?.replacesPredecessor();
		if (!this.current) {
			gpuCoordinator?.releaseRetained(markId);
		}
	}

	destroy(): void {
		this.current?.destroy();
		this.current = null;
	}
}

/**
 * Create and register a mark's `MarkPresence` controller on `ChartConfig`
 * (and unregister/destroy it on component unmount).
 *
 * Late marks mounted after the chart's entrance gate has opened (e.g. via
 * `ChartConfig.addMark`) fade in from `layerAlpha = 0` instead of popping;
 * initial page-load marks and `enter-at-identity` derived layers start at `1`.
 */
export function createMarkPresence(opts: {
	markId: string;
	chartContext: ChartContext;
	intent: () => boolean;
	isDerived?: boolean;
	/** Whether the mark is still reading what it asked for (`MarkPresenceOptions.reading`). */
	reading?: () => boolean;
}): MarkPresence {
	const { markId, chartContext, intent, isDerived = false, reading } = opts;
	const presence = new MarkPresence({
		intent: () => intent() && !chartContext.config?.isDynamicLayerExiting?.(markId),
		shouldStartAtZero: () => !isDerived && Boolean(chartContext.config?.entrance?.opened),
		holdAtZero: () => !isDerived && Boolean(chartContext.config?.isCrossfadeIncoming?.(markId)),
		onSettledHidden: () => chartContext.config?.onPresenceSettledHidden?.(markId),
		reading
	});
	if (!isDerived) {
		chartContext.config?.registerPresence?.(markId, presence);
	}
	onDestroy(() => {
		if (!isDerived) {
			chartContext.config?.unregisterPresence?.(markId, presence);
		}
		presence.destroy();
	});
	return presence;
}
