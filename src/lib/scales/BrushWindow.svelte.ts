import type { LinearScaleState } from './LinearScaleState.svelte';
import { TimeScaleState } from './TimeScaleState.svelte';

/** Counts moves of every window, so the last one moved is known. */
let moves = 0;

/**
 * The range a brush is over, held by the brush: what the charts following it
 * (`useXSelection`) take as their domain, and move by a pan or zoom of theirs.
 * Not the scale's: several brushes can be on one, each with its own.
 *
 * Kept as it was written, offsets on the writer's scale, with the origin they
 * count from on a time axis. Read for a scale, it is that scale's offsets, so
 * an origin that moves on either side leaves the window on its dates.
 */
export class BrushWindow {
	#min = 0;
	#max = 0;
	/** The writer's t0; null on an axis that is not time, undefined while it had none. */
	#origin: Date | null | undefined = null;
	#version = $state(0);
	#drawn = $state(false);
	#source: 'brush' | 'external' | null = null;
	#moved = $state(0);
	#out = new Float64Array(2);

	/** Whether there is a range: a brush is drawn. Reactive. */
	get drawn(): boolean {
		return this.#drawn;
	}

	/** When it last moved, as a place in the order of every window's moves; 0 for never. Reactive. */
	get moved(): number {
		return this.#moved;
	}

	/** Who moved it last: its own brush, or a chart following it. Read with `rangeOn`. */
	get source(): 'brush' | 'external' | null {
		return this.#source;
	}

	/**
	 * The range in offsets on `scale`, or null: no brush is drawn, or a time
	 * axis on either side has no origin yet, when an offset names no instant.
	 * Reactive to the range and to the scale's origin. Reused: read it, don't
	 * hold it.
	 */
	rangeOn(scale: LinearScaleState): Float64Array | null {
		void this.#version;
		if (!this.#drawn) return null;
		const shift = this.#shiftTo(scale);
		if (shift === null) return null;
		this.#out[0] = this.#min + shift;
		this.#out[1] = this.#max + shift;
		return this.#out;
	}

	/** Set the range, in offsets on `scale`. */
	set(scale: LinearScaleState, min: number, max: number, source: 'brush' | 'external'): void {
		const origin = scale instanceof TimeScaleState ? (scale.t0 ?? undefined) : null;
		if (
			this.#drawn &&
			this.#min === min &&
			this.#max === max &&
			this.#source === source &&
			this.#origin?.getTime() === origin?.getTime()
		) {
			return;
		}
		this.#min = min;
		this.#max = max;
		this.#origin = origin;
		this.#source = source;
		this.#drawn = true;
		// Once a drag, not a step of it: followers choose by it (last moved).
		if (this.#moved !== moves || moves === 0) this.#moved = ++moves;
		this.#version++;
	}

	clear(): void {
		if (!this.#drawn) return;
		this.#drawn = false;
		this.#source = null;
		this.#version++;
	}

	#shiftTo(scale: LinearScaleState): number | null {
		if (this.#origin === undefined) return null;
		// Offsets are values off a time axis.
		if (this.#origin === null || !(scale instanceof TimeScaleState)) return 0;
		return scale.t0 ? scale.dateToOffset(this.#origin) : null;
	}
}

/**
 * The window a following chart takes, of several: the last one moved of those
 * drawn, so the brush the user just moved, and when that is cleared the one
 * still on screen. With none drawn, the last one moved, else the first: where
 * a pan of the following chart draws one.
 */
export function followed<T extends { readonly window: BrushWindow }>(
	targets: readonly T[]
): T | null {
	let best: T | null = null;
	for (const target of targets) {
		if (!best) best = target;
		else {
			const [a, b] = [target.window, best.window];
			if (a.drawn !== b.drawn ? a.drawn : a.moved > b.moved) best = target;
		}
	}
	return best;
}
