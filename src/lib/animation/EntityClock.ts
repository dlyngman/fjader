import { TransitionClock, type ClockLoop } from './TransitionClock';

/**
 * One clock for the marks of a chart drawn one an entity of the same table
 * version and `by`: dots and their labels travel on one `t` and land in one
 * frame. Their morphs adopt it, as a bar's adopts its band scale's clock
 * (MorphedChannels: a mark with nothing new folds to where it is and does not
 * move). Structurally a `ClockHost`.
 *
 * Per table version and `by`, not per `by`: slot i of one table is not slot
 * i of another. Per chart: another chart starts its transitions when its own
 * marks change.
 */
export class EntityClock {
	readonly clock: TransitionClock;
	/** Starts that restarted it (not those joined): read by a test page. */
	starts = 0;
	/** The last landings on it: the mark's morph, and when (performance.now()), in the frame's encode. */
	readonly landings: { mark: string; at: number }[] = [];

	constructor(loop: ClockLoop | null, charts: () => string[]) {
		this.clock = new TransitionClock({ loop, charts });
	}

	/** A mark's travel on it landed: for a page that checks the marks land in one frame. */
	landed(mark: string): void {
		this.landings.push({ mark, at: performance.now() });
		if (this.landings.length > 64) this.landings.shift();
	}

	/**
	 * Start again, unless it was restarted and has not stepped since: a mark
	 * releasing after the same gathering frame as another joins its start
	 * (`t` is still 0), and a change on a later frame restarts it.
	 */
	startTransition(): void {
		if (this.clock.running && this.clock.awaitsStep) return;
		this.starts++;
		this.clock.restart();
	}
}

/** What entities are of, as a key: a table, its version, and `by` (RowsKey). */
export function entityClockKey(key: {
	readonly table: string;
	readonly tableVersion: number;
	readonly order: string;
}): string {
	return `${key.table}\x1f${key.tableVersion}\x1f${key.order}`;
}

/** An entity clock as a mark holds it: let go of with `release`, once. */
export interface EntityClockLease {
	readonly clock: EntityClock;
	release(): void;
}

/** Every entity clock held now, for a test page that reads what they did. */
export const liveEntityClocks = new Set<EntityClock>();

/**
 * A chart's entity clocks, by what their entities are (a `RowsKey` as a
 * string): one for every mark that holds the key, stopped when the last lets
 * go.
 */
export class EntityClocks {
	#held = new Map<string, { clock: EntityClock; holders: number }>();

	hold(key: string, loop: ClockLoop | null, charts: () => string[]): EntityClockLease {
		let entry = this.#held.get(key);
		if (!entry) {
			entry = { clock: new EntityClock(loop, charts), holders: 0 };
			this.#held.set(key, entry);
			liveEntityClocks.add(entry.clock);
		}
		entry.holders++;
		const held = entry;
		let released = false;
		return {
			clock: held.clock,
			release: () => {
				if (released) return;
				released = true;
				if (--held.holders > 0) return;
				held.clock.clock.stop();
				liveEntityClocks.delete(held.clock);
				if (this.#held.get(key) === held) this.#held.delete(key);
			}
		};
	}

	/** How many keys are held: for tests. */
	get size(): number {
		return this.#held.size;
	}
}
