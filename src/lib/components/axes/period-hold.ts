/**
 * Where a time axis's period labels (its second row) stand while the axis moves.
 *
 * At rest a period is said under the first tick in it. While the axis moves
 * that tick changes, and a label under it would jump from one to the next. So
 * it stays with the tick it was under: it rides with it, stops at the plot's
 * left edge when the tick goes past it, and stops where it is when a tick
 * before its own comes in. Once the axis rests it glides under the first tick.
 *
 * Places are fractions of the plot, 0 its left edge. This says what is held;
 * the shader places it (axis-shader.ts), so a pan writes nothing between ticks.
 */

/** A period as the ticks have it. */
export interface PeriodLabel {
	readonly text: string;
	/** The first tick in it, of those in view. */
	readonly first: number;
	/** Whether the period begins there: no tick of it is before, in view or not. */
	readonly begins: boolean;
}

/** What a held label stands by. */
export interface HeldLabel {
	/** The value it rides with. */
	anchor: number;
	/** The furthest right it goes, once a tick before its own has come in. */
	cap: number;
	/** The first tick when last seen. */
	first: number;
	begins: boolean;
}

/** Far enough right to hold nothing. */
const NO_CAP = 2;

/** The least a label has to be from its tick for a glide, as a fraction of the plot. */
const NEAR = 1e-3;

/** Where a held label stands while the axis moves. The shader's twin of it is SECOND_ROW. */
export function heldAt(held: HeldLabel, place: (value: number) => number): number {
	const at = Math.min(Math.max(place(held.anchor), 0), held.cap);
	return held.begins ? Math.max(at, place(held.first)) : at;
}

export class PeriodHold {
	#held = new Map<string, HeldLabel>();

	/** Whether labels are held: from when the axis starts to move until they have glided back. */
	get active(): boolean {
		return this.#held.size > 0;
	}

	get(text: string): HeldLabel | undefined {
		return this.#held.get(text);
	}

	/** The ticks as they are now, the axis moving (or its labels gliding): `place` puts a value on the plot. */
	update(labels: readonly PeriodLabel[], place: (value: number) => number): void {
		const next = new Map<string, HeldLabel>();
		for (const { text, first, begins } of labels) {
			const held = this.#held.get(text);
			const anchor = held?.anchor ?? first;
			let cap = held?.cap ?? NO_CAP;
			// A tick before the one it rides with, or was past: it stops here.
			if (held && first < held.first && first !== anchor && cap === NO_CAP) {
				cap = Math.max(0, place(anchor));
			}
			next.set(text, { anchor, cap, first, begins });
		}
		this.#held = next;
	}

	/**
	 * The axis moves again with the labels `glided` of the way (0 to 1) to their
	 * ticks: each goes on from where it is. `valueAt` is the inverse of `place`.
	 */
	interrupt(
		glided: number,
		place: (value: number) => number,
		valueAt: (place: number) => number
	): void {
		for (const held of this.#held.values()) {
			const from = heldAt(held, place);
			held.anchor = valueAt(from + (place(held.first) - from) * glided);
			held.cap = NO_CAP;
		}
	}

	/** Whether any label stands away from its tick: there is something to glide. */
	away(place: (value: number) => number): boolean {
		for (const held of this.#held.values()) {
			if (Math.abs(heldAt(held, place) - place(held.first)) > NEAR) return true;
		}
		return false;
	}

	/** Every label is under its first tick again. */
	clear(): void {
		this.#held.clear();
	}
}
