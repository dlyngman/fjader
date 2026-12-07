// =============================================================================
// MarkPresence — Intent vs Presence controller for a single mark
//
// Separates undoable INTENT (`!entry.hidden`, dynamic layer membership) from
// live PRESENCE (whether the mark's lifecycle, GPU ScaleHolds, and renderers
// are mounted, and what `layerAlpha` they are fading toward).
//
// - Hiding flips intent to `false`: `targetAlpha` becomes `0` immediately
//   (`interactive` drops to `false`, releasing legend `useAsColor`, tooltips,
//   and Shift+scroll/param routing at once), while `mounted` stays `true` until
//   ALL attached GPU renderers finish fading to 0. Only then does `mounted`
//   become `false`, triggering `LifecycleMount` to destroy `MarkLifecycleV2`,
//   suspend extents/scales, and release GPU `ScaleHold`s.
// - Reversing mid-fade (show or `⌘Z`) simply flips intent back to `true`:
//   each renderer's `fadeLayerTo(1)` restarts from its current alpha with zero
//   lifecycle teardown or DuckDB re-query, and `interactive` returns at once.
// - Showing after full hide — or adding a dynamic layer via `addMark` after
//   the chart's entrance gate has opened — starts at `layerAlpha = 0` and fades
//   `0 → 1` once renderers attach, avoiding pop-in. Initial page-load marks
//   before entrance open start at `layerAlpha = 1` (chart `entranceAlpha`
//   handles initial entrance).
// - When a mark has no live renderers on hide (still loading or empty), it
//   settles straight to `mounted = false` without waiting on a fade.
//
// Crossfade contract (exercised by distinct-mark handoffs):
// - An empty result (`count === 0`) still reports commit rest so an incoming
//   mark never stalls a handoff indefinitely.
// - A fatal problem on an incoming mark cancels the handoff and reverts intent
//   so intent and screen state do not diverge.
// =============================================================================

import { untrack } from 'svelte';

/** Minimal renderer surface driven by `MarkPresence` (`BaseGPURenderer`). */
export interface FadeableRenderer {
	/** Immediately set `layerAlpha` without starting a clock (e.g. seed `0` before first draw). */
	setLayerAlpha(value: number): void;
	/** Animate `layerAlpha` from its current value to `target`, invoking `onRest` when settled. */
	fadeLayerTo(target: number, onRest?: () => void): void;
}

export interface MarkPresenceOptions {
	/** Undoable visibility intent (`() => !entry.hidden`). */
	readonly intent: () => boolean;
	/**
	 * Whether an initially visible mount should fade in from `layerAlpha = 0`
	 * (e.g. a layer added via `addMark` after the chart's entrance gate opened).
	 * False on initial page load and for `enter-at-identity` derived layers.
	 */
	readonly shouldStartAtZero?: () => boolean;
	/**
	 * When true (default), installs an `$effect` tracking `intent()` to call
	 * `sync()`. Set false in unit tests that drive `sync()` directly.
	 */
	readonly autoSync?: boolean;
	/** Optional callback invoked whenever a fade-out finishes (`mounted: true → false`). */
	readonly onSettledHidden?: () => void;
}

export class MarkPresence {
	destroyed = false;
	/** Whether lifecycle, GPU ScaleHolds, and renderers should stay mounted. */
	mounted: boolean = $state(false);
	/** Current presence fade target (`1` = visible / fading in, `0` = hidden / fading out). */
	targetAlpha: 0 | 1 = $state(0);

	/**
	 * Whether the mark participates in user interaction and legend inference
	 * (`useAsColor`, tooltips, Shift+scroll / param routing): true only while
	 * mounted and targeting full visibility (`targetAlpha === 1`).
	 *
	 * Plain getter over `$state` fields (not `$derived`) so it stays reactive in
	 * Svelte 5 client code and still updates across state transitions in Vitest's
	 * server-compiled unit tests.
	 */
	get interactive(): boolean {
		return this.mounted && this.targetAlpha === 1;
	}

	#opts: MarkPresenceOptions;
	#synced = false;
	#startAtZero = false;
	#fadeGen = 0;
	#renderers = new Set<FadeableRenderer>();
	#fadingOut = new Set<FadeableRenderer>();
	#fadingIn = new Set<FadeableRenderer>();

	/**
	 * Whether a newly attaching renderer should be seeded to `layerAlpha = 0`
	 * before its first commit (preventing a 1-frame flash at alpha 1).
	 */
	get shouldStartAtZero(): boolean {
		return this.#startAtZero;
	}

	/** Number of currently attached renderers (for diagnostics/tests). */
	get rendererCount(): number {
		return this.#renderers.size;
	}

	constructor(opts: MarkPresenceOptions) {
		this.#opts = opts;
		if (opts.autoSync !== false) {
			// Initialize mounted/targetAlpha synchronously so deriveds and effects
			// constructed after this see the true initial presence on first read.
			untrack(() => this.sync());
			$effect(() => {
				void opts.intent();
				untrack(() => this.sync());
			});
		}
	}

	/**
	 * Reconcile presence state and renderer fades with the current `intent()`.
	 * Public so unit tests can drive it directly.
	 */
	sync(): void {
		if (this.destroyed) return;
		const wanted = this.#opts.intent();
		const first = !this.#synced;
		this.#synced = true;

		if (first) {
			if (wanted) {
				this.#startAtZero = this.#opts.shouldStartAtZero?.() ?? false;
				this.mounted = true;
				this.targetAlpha = 1;
			} else {
				this.#startAtZero = true;
				this.mounted = false;
				this.targetAlpha = 0;
			}
			return;
		}

		if (wanted) {
			if (this.targetAlpha === 1 && this.mounted) return;
			const gen = ++this.#fadeGen;
			this.#fadingOut.clear();
			this.#fadingIn.clear();
			if (this.mounted) {
				// Reversed mid-fade-out: keep lifecycle & renderers alive and fade back to 1
				// from each renderer's current alpha.
				this.targetAlpha = 1;
				for (const renderer of this.#renderers) {
					this.#fadingIn.add(renderer);
				}
				for (const renderer of [...this.#renderers]) {
					renderer.fadeLayerTo(1, () => this.#onRendererFadedIn(renderer, gen));
				}
			} else {
				// Showing after full hide: remount and fade in from 0 once renderers attach.
				this.#startAtZero = true;
				this.mounted = true;
				this.targetAlpha = 1;
			}
			return;
		}

		// Intent is hidden (`wanted === false`).
		if (!this.mounted) {
			this.targetAlpha = 0;
			return;
		}
		if (this.targetAlpha === 0) return;

		this.targetAlpha = 0;
		this.#startAtZero = true;
		const gen = ++this.#fadeGen;
		this.#fadingOut.clear();
		this.#fadingIn.clear();

		// No live renderer to fade (still loading, empty, or error): settle at once.
		if (this.#renderers.size === 0) {
			this.#finishHide();
			return;
		}

		for (const renderer of this.#renderers) {
			this.#fadingOut.add(renderer);
		}
		for (const renderer of [...this.#renderers]) {
			renderer.fadeLayerTo(0, () => this.#onRendererFadedOut(renderer, gen));
		}
	}

	/**
	 * Register a live GPU renderer for this mark (e.g. fill + outline on an
	 * area mark, or a derived smoothing overlay on its parent line). Returns a
	 * detach callback to invoke when the renderer is destroyed.
	 */
	attachRenderer(renderer: FadeableRenderer): () => void {
		if (this.destroyed) return () => {};
		this.#renderers.add(renderer);
		const gen = this.#fadeGen;

		if (this.targetAlpha === 0) {
			// Attached while already fading out (e.g. sibling renderer finished init late).
			this.#fadingOut.add(renderer);
			renderer.fadeLayerTo(0, () => this.#onRendererFadedOut(renderer, gen));
		} else if (this.#startAtZero) {
			this.#fadingIn.add(renderer);
			renderer.setLayerAlpha(0);
			renderer.fadeLayerTo(1, () => this.#onRendererFadedIn(renderer, gen));
		} else {
			renderer.setLayerAlpha(1);
		}

		let detached = false;
		return () => {
			if (detached) return;
			detached = true;
			this.#renderers.delete(renderer);
			if (this.#fadingIn.delete(renderer) && this.targetAlpha === 1 && this.mounted) {
				if (this.#fadingIn.size === 0 && this.#renderers.size > 0) {
					this.#startAtZero = false;
				}
			}
			if (this.#fadingOut.delete(renderer) && this.targetAlpha === 0 && this.mounted) {
				if (this.#fadingOut.size === 0) {
					this.#finishHide();
				}
			}
		};
	}

	#onRendererFadedIn(renderer: FadeableRenderer, gen: number): void {
		if (this.destroyed || gen !== this.#fadeGen) return;
		this.#fadingIn.delete(renderer);
		if (this.#fadingIn.size === 0 && this.targetAlpha === 1 && this.mounted) {
			this.#startAtZero = false;
		}
	}

	#onRendererFadedOut(renderer: FadeableRenderer, gen: number): void {
		if (this.destroyed || gen !== this.#fadeGen) return;
		this.#fadingOut.delete(renderer);
		if (this.#fadingOut.size === 0 && this.targetAlpha === 0 && this.mounted) {
			this.#finishHide();
		}
	}

	#finishHide(): void {
		this.mounted = false;
		this.#opts.onSettledHidden?.();
	}

	destroy(): void {
		if (this.destroyed) return;
		this.destroyed = true;
		this.#fadeGen++;
		this.#renderers.clear();
		this.#fadingOut.clear();
		this.#fadingIn.clear();
		this.mounted = false;
		this.targetAlpha = 0;
	}
}
