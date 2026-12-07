import { untrack } from 'svelte';

/**
 * Lifecycle phase of a handoff between an outgoing/base layer and an incoming/derived layer:
 * - `off`: incoming layer is not mounted.
 * - `entering`: incoming layer is mounted at its identity state, waiting to draw and rest.
 * - `on`: incoming layer is active at its target state.
 * - `leaving`: returning to identity before unmounting on rest.
 */
export type HandoffPhase = 'off' | 'entering' | 'on' | 'leaving';

export interface EnterAtIdentityOptions<TValue> {
	readonly kind: 'enter-at-identity';
	/** Whether the derived layer is currently requested (e.g. `() => window > 0`). */
	readonly wanted: () => boolean;
	/** Target parameter value while active (e.g. `() => window`). */
	readonly target: () => TValue;
	/** Value where the derived layer coincides with the base layer (e.g. `0`). */
	readonly identity: TValue;
	/** Called when transitioning into a mounted phase (`off → entering` or initial `on`). */
	readonly mount?: () => void;
	/** Called when transitioning back to `off` (`leaving → off`, `entering → off`, or `destroy`). */
	readonly unmount?: () => void;
	/**
	 * When true (default), installs an `$effect` tracking `wanted()` and `target()`
	 * to call `sync()`. Set false when a host class drives `sync()` from its own effect.
	 */
	readonly autoSync?: boolean;
}

/**
 * Reusable handoff phase machine (`off | entering | on | leaving`).
 *
 * In `enter-at-identity` mode (e.g. line smoothing), a derived layer mounts at
 * its identity value (lying directly on the base mark), waits for `onRest()`
 * before moving to the requested target value, and collapses back to identity
 * before unmounting on `onRest()` when turned off.
 *
 * The base layer stays at full strength during `entering` (so it does not flash
 * dim before the derived layer has drawn) and stays stepped back during `leaving`
 * (so it does not snap bright while the derived layer is still collapsing).
 */
export class MarkHandoff<TValue = number> {
	destroyed = false;
	phase: HandoffPhase = $state('off');
	shown: TValue;

	#opts: EnterAtIdentityOptions<TValue>;
	#synced = false;

	/** Whether the incoming/derived layer should currently be mounted. */
	get mounted(): boolean {
		return this.phase !== 'off';
	}

	/** Whether the base/outgoing layer should step back behind the derived layer. */
	get dimsBase(): boolean {
		return this.phase === 'on' || this.phase === 'leaving';
	}

	constructor(opts: EnterAtIdentityOptions<TValue>) {
		this.#opts = opts;
		this.shown = $state(opts.identity);

		if (opts.autoSync !== false) {
			$effect(() => {
				void opts.wanted();
				void opts.target();
				untrack(() => this.sync());
			});
		}
	}

	/**
	 * Reconcile `phase` and `shown` with the current `wanted()` and `target()`.
	 * Public so host classes and unit tests can drive it directly.
	 */
	sync(): void {
		if (this.destroyed) return;
		const { wanted, target, identity, mount, unmount } = this.#opts;
		const isWanted = wanted();
		const first = !this.#synced;
		this.#synced = true;

		if (first) {
			// Active from mount: enter with the chart directly at target rather than
			// bouncing through identity.
			if (isWanted) {
				this.phase = 'on';
				this.shown = target();
				mount?.();
			} else {
				this.phase = 'off';
				this.shown = identity;
			}
			return;
		}

		if (isWanted) {
			if (this.phase === 'off') {
				this.phase = 'entering';
				this.shown = identity;
				mount?.();
			} else if (this.phase !== 'entering') {
				// Already `on`, or `leaving` and asked back before collapsing: move to target.
				this.phase = 'on';
				this.shown = target();
			}
		} else if (this.phase === 'on' || this.phase === 'leaving') {
			// Move to identity; `onRest()` unmounts once settled there.
			this.phase = 'leaving';
			this.shown = identity;
		} else if (this.phase === 'entering') {
			// Asked off before first draw landed: nothing to collapse.
			this.phase = 'off';
			this.shown = identity;
			unmount?.();
		} else {
			this.phase = 'off';
			this.shown = identity;
		}
	}

	/**
	 * Called when the derived layer reports its current commit (`resultIsCurrent`)
	 * is at rest. Advances `entering → on` or `leaving → off`.
	 */
	onRest(): void {
		if (this.destroyed) return;
		if (this.phase === 'entering') {
			this.phase = 'on';
			this.shown = this.#opts.target();
		} else if (this.phase === 'leaving') {
			this.phase = 'off';
			this.#opts.unmount?.();
		}
	}

	destroy(): void {
		if (this.destroyed) return;
		const wasMounted = this.phase !== 'off';
		this.destroyed = true;
		this.phase = 'off';
		this.shown = this.#opts.identity;
		if (wasMounted) {
			this.#opts.unmount?.();
		}
	}
}
