import { untrack } from 'svelte';
import type { GPUCoordinator } from '$lib/gpu/GPUCoordinator.svelte';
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
 * - On show (`hidden()` false after hide): calls `chartContext.resumeMark(markId)`
 *   before constructing the replacement `MarkLifecycleV2`.
 */
export class LifecycleMount {
	current = $state.raw<MarkLifecycleV2 | null>(null);
	#suspended = false;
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
			return;
		}
		if (this.#suspended) {
			chartContext.resumeMark?.(markId);
			this.#suspended = false;
		}
		if (this.current && retain) {
			gpuCoordinator?.markForRetain(markId);
		}
		this.current?.destroy();
		this.current = null;
		this.current = create();
	}

	destroy(): void {
		this.current?.destroy();
		this.current = null;
	}
}
