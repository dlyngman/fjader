import { untrack } from 'svelte';

/**
 * Creates a reactive channel that derives from a prop getter but can be
 * overridden via assignment. When the prop changes, the override is cleared
 * and the derived value re-evaluates.
 *
 * This is the building block for ChartConfig entries — each entry property
 * is an overridable channel backed by a writable $derived.
 */

/** A value set over a prop, with what the prop was at the time. Immutable. */
export interface Override<T = unknown> {
	readonly value: T;
	readonly base: T;
}

export interface Overridable<T> {
	current: T;
	/** What is set over the prop now, to `restore` later; undefined while the channel follows it. */
	readonly override: Override<T> | undefined;
	/** The value `restore(override)` would give. */
	valueOf(override: Override<T> | undefined): T;
	/**
	 * Go back to `override` (undefined: to the prop). One set over a prop that
	 * has changed since is not put back: the channel follows the prop.
	 */
	restore(override: Override<T> | undefined): void;
	reset(): void;
}

export function createOverridable<T>(getProp: () => T): Overridable<T> {
	const prop: T = $derived(getProp());
	let value: T = $derived(prop);
	// Derived from the prop too, not a flag beside the value: a new prop clears
	// both. Nothing but undo and preview reads it, so no reader of the value
	// runs for it.
	let over: Override<T> | undefined = $derived.by(() => {
		void prop;
		return undefined;
	});

	const applies = (o: Override<T> | undefined): o is Override<T> =>
		o !== undefined && Object.is(o.base, prop);

	function write(override: Override<T> | undefined, base: T): void {
		value = override ? override.value : base;
		over = override;
	}

	// Writes read the prop untracked: an effect that sets a channel does not
	// follow the prop under it.
	return {
		get current(): T {
			return value;
		},
		set current(v: T) {
			const base = untrack(() => prop);
			write(Object.is(v, base) ? undefined : { value: v, base }, base);
		},
		get override() {
			return over;
		},
		valueOf(override) {
			return applies(override) ? override.value : prop;
		},
		restore(override) {
			untrack(() => write(applies(override) ? override : undefined, prop));
		},
		reset() {
			write(
				undefined,
				untrack(() => prop)
			);
		}
	};
}
