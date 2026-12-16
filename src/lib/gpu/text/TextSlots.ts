/**
 * A text layer's atlas slots, switched to new strings only once those are
 * painted.
 *
 * A new string's atlas entry is empty until the canvas's next paint uploads
 * it, a frame or two later. A layer that pointed its rows at the new slots at
 * once showed nothing in between: on a filter every count changes, so every
 * label blinked out and back, on every update of a brush. So new slots are
 * STAGED: acquired, but not handed out until every one is rasterized; the
 * rows keep the old strings until then, and the old ones are released only
 * when the new ones take over.
 *
 * Rows are matched by KEY (a bar's category id), not only by index: a row
 * whose key changed (a topN membership change, a reorder of rows) would show
 * another bar's string meanwhile, so `stage` returns interim slots with such
 * rows hidden, to write at once; only rows that are the same bar keep their
 * old string until the new one is painted.
 *
 * Labels one an entity (`by`, a string a row of each result) need the
 * strings a commit replaces for longer: an entity that leaves keeps its last
 * slot while it fades (EntityColumns), and a slot given back is the first the
 * atlas hands to a new string. So `commit(true)` RETIRES them, and they go
 * back once a set gathered from that commit's slots (or a later one's) has
 * `landed`: the entities that left are gone from it then.
 *
 * Plain class: its owner's effects decide when to call it (on new strings,
 * and on the atlas's `paintVersion`).
 */

import type { TextAtlas, TextStyle } from './TextAtlas.svelte';
import { ATLAS_MAX_ENTRIES } from './atlas-bindings';

/**
 * At most this many retired strings are held: past it the oldest go back
 * first, they belong to the entities that left longest ago, faded the most.
 * A quick hand through periods lands nowhere, and each period's strings
 * would otherwise fill the atlas.
 */
const RETIRED_MAX = ATLAS_MAX_ENTRIES / 4;

export class TextSlots {
	readonly #atlas: TextAtlas;
	#held: number[] = [];
	#pending: { slots: Float32Array; acquired: number[]; keys: ArrayLike<number> | null } | null =
		null;
	/** The slots last committed: what the rows draw. */
	current: Float32Array | null = null;
	#currentKeys: ArrayLike<number> | null = null;
	/** Strings a commit replaced, oldest first, each batch with the slots that commit made current. */
	#retired: { by: Float32Array; slots: number[] }[] = [];
	#retiredCount = 0;

	constructor(atlas: TextAtlas) {
		this.#atlas = atlas;
	}

	/**
	 * New strings, one per row (null: no label), with each row's key (or null:
	 * rows matched by index). Acquires them; a stage not yet committed is
	 * dropped in favour of this one. Returns the slots to draw until the
	 * commit: the current ones, with every row whose key changed hidden (−1).
	 * Null when nothing is committed yet, or no row changed.
	 */
	stage(
		labels: readonly (string | null)[] | null,
		style: TextStyle,
		keys: ArrayLike<number> | null = null
	): Float32Array | null {
		this.#dropPending();
		const n = labels?.length ?? 0;
		const slots = new Float32Array(Math.max(1, n)).fill(-1);
		const acquired: number[] = [];
		for (let i = 0; i < n; i++) {
			const label = labels![i];
			if (label == null) continue;
			const slot = this.#atlas.acquire(label, style);
			slots[i] = slot;
			if (slot >= 0) acquired.push(slot);
		}
		this.#pending = { slots, acquired, keys };
		return this.#interim(n, keys);
	}

	/**
	 * The current slots for `n` rows, each row by its key: the string its key
	 * had, wherever that row was (rows enter, leave and move between results:
	 * a label one an entity, a bar reordered); a key new to the rows hidden.
	 * Without keys, by index. null if no row changed.
	 */
	#interim(n: number, keys: ArrayLike<number> | null): Float32Array | null {
		const current = this.current;
		const before = this.#currentKeys;
		if (!current) return null;
		let changed = n !== current.length;
		const out = new Float32Array(Math.max(1, n)).fill(-1);
		if (!keys || !before) {
			for (let i = 0; i < n; i++) {
				if (i < current.length) out[i] = current[i];
				else changed = true;
			}
			return changed ? out : null;
		}
		// Once a result (at most as many rows as labels): where each key was.
		const at = new Map<number, number>();
		for (let j = 0; j < before.length && j < current.length; j++) at.set(before[j], j);
		for (let i = 0; i < n; i++) {
			const j = at.get(keys[i]);
			if (j !== undefined) out[i] = current[j];
			if (j !== i) changed = true;
		}
		return changed ? out : null;
	}

	/**
	 * The staged slots once every new string is painted: commits them,
	 * releases the strings they replace (or retires them, `retire`: until
	 * `landed`) and returns them, to be written. Null while nothing is staged
	 * or a string is still unpainted.
	 */
	commit(retire = false): Float32Array | null {
		const pending = this.#pending;
		if (!pending) return null;
		for (const slot of pending.acquired) if (!this.#atlas.isRasterized(slot)) return null;
		if (retire) {
			this.#retired.push({ by: pending.slots, slots: this.#held });
			this.#retiredCount += this.#held.length;
			while (this.#retiredCount > RETIRED_MAX) this.#releaseRetired(1);
		} else {
			for (const slot of this.#held) this.#atlas.release(slot);
			this.#releaseRetired(this.#retired.length);
		}
		this.#held = pending.acquired;
		this.current = pending.slots;
		this.#currentKeys = pending.keys;
		this.#pending = null;
		return this.current;
	}

	/**
	 * A set gathered from `drawn` (slots `commit` returned) is drawn and
	 * still: the strings retired by that commit and every one before go back.
	 * Other slots (an interim's) release nothing. A batch is kept even when it
	 * retired nothing (after a result with no rows): a landing on that commit
	 * still releases the batches before it.
	 */
	landed(drawn: Float32Array): void {
		// A result with no rows: every entity left, and has faded. Its label
		// column is not the slots a commit made (resultColumns gives them none).
		if (drawn.length === 0) return this.#releaseRetired(this.#retired.length);
		const at = this.#retired.findIndex((batch) => batch.by === drawn);
		if (at >= 0) this.#releaseRetired(at + 1);
	}

	/** Strings held for entities that may still show them: for tests. */
	get retired(): number {
		return this.#retiredCount;
	}

	#releaseRetired(batches: number): void {
		for (const { slots } of this.#retired.splice(0, batches)) {
			for (const slot of slots) this.#atlas.release(slot);
			this.#retiredCount -= slots.length;
		}
	}

	#dropPending(): void {
		if (!this.#pending) return;
		for (const slot of this.#pending.acquired) this.#atlas.release(slot);
		this.#pending = null;
	}

	destroy(): void {
		this.#dropPending();
		for (const slot of this.#held) this.#atlas.release(slot);
		this.#releaseRetired(this.#retired.length);
		this.#held = [];
		this.current = null;
		this.#currentKeys = null;
	}
}

/**
 * Row keys for a facet grid: a row's category id is the same in every cell, so
 * a key that is only the category would match a row that moved to another
 * cell, and show that cell the old cell's string until the new one is
 * painted. Facet and category together, as one exact number (facet × 2³² +
 * category: facet and category ids are integers well inside 2²¹ and 2³²).
 * The keys as they are outside a facet grid; null (rows matched by index)
 * if keys and facets ever differ in length, which a row past the shorter one
 * would otherwise compare as undefined === undefined, unchanged.
 */
export function withFacetKeys(
	keys: ArrayLike<number> | null,
	facets: ArrayLike<number> | null | undefined
): ArrayLike<number> | null {
	if (!keys || !facets) return keys;
	if (keys.length !== facets.length) return null;
	const n = keys.length;
	const out = new Float64Array(n);
	for (let i = 0; i < n; i++) out[i] = facets[i] * 4294967296 + keys[i];
	return out;
}
