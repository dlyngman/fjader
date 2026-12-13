/**
 * A mark's time channels as columns derived on the GPU (gpu/TimeColumns):
 * for each result that carries a channel's exact values, a source of them
 * and the column derived from it for the channel's scale, held until the
 * next result or the mark's end.
 *
 * Knows channels by name only. Takes getters, so what it reads is tracked by
 * whoever reads it.
 *
 * It also tells each time scale whether what this mark draws follows the
 * scale's GPU origin (TimeScaleState.setDerived), which is what lets that
 * origin move: every time channel on the axis from a derived column, or a
 * time bin's edge uploaded less the origin from its exact value. A mark that asks for exact values says so as it mounts, while
 * it has nothing to draw (claimDerived), so a chart mounting on a shared axis
 * does not put the others' origin back; it says no the moment a result
 * arrives without them (a query that came to aggregate), before that
 * result is drawn.
 */

import { untrack } from 'svelte';
import type { Table } from '@uwdata/flechette';
import { ArrowDataAccessor, type TimeMicrosBatches } from '$lib/data/DataAccessor';
import type { DerivedTimeColumn, TimeColumns, TimeSource } from '$lib/gpu/TimeColumns.svelte';
import { TimeScaleState } from '$lib/scales/TimeScaleState.svelte';

export interface TimeChannelsHost {
	readonly markId: string;
	/** Whether the mark draws its time channels from derived columns now: it asks, and a time axis's view has gone deep. */
	readonly wanted: () => boolean;
	/** The mark's result. */
	readonly table: () => Table | null;
	/** The channels whose exact values the mark's query selects; null before it has a query. */
	readonly channels: () => Iterable<string> | null;
	/**
	 * Every time channel of the mark's query (QueryParts.timeChannels); null
	 * before it has one. An axis is derived when each of its is.
	 */
	readonly timeChannels: () => readonly string[] | null;
	/**
	 * The time-BINNED channels the mark uploads from their exact edges less
	 * the GPU origin (MarkLifecycleV2.edgeData), when its result carries
	 * them; null when the mark does not (it does not ask, or a JS transform
	 * remakes its rows).
	 */
	readonly edged: () => readonly string[] | null;
	/**
	 * Whether the mark bins an axis and uploads the bins' edges from their
	 * exact values, as the mark was written: answered before it has a query,
	 * so it can be said as the mark mounts.
	 */
	readonly binsAxis: (axis: 'x' | 'y') => boolean;
	/**
	 * Whether the mark counts an axis's time channels from an origin of its
	 * own (QueryParts.timeOrigins), as the mark was written: known before it
	 * has a query. Such a mark is drawn through params counted from its own
	 * origin, whatever the scale's GPU origin is: it never holds that back.
	 */
	readonly countsOwn: (axis: 'x' | 'y') => boolean;
	/** Whether the result held counted the axis's time channels from the mark's own origin. */
	readonly countedOwn: (axis: 'x' | 'y') => boolean;
	/** An axis's scale, whatever its kind. */
	readonly scaleOf: (axis: 'x' | 'y') => unknown;
	/** The store's owner, or none: without one nothing is derived. */
	readonly gpu: () => { readonly timeColumns: TimeColumns } | null | undefined;
}

interface Held {
	readonly table: Table;
	readonly columns: Readonly<Record<string, DerivedTimeColumn>>;
}

const axisOf = (channel: string): 'x' | 'y' => (channel[0] === 'y' ? 'y' : 'x');
const AXES = ['x', 'y'] as const;

/** What `tellScale` needs of a time scale (TimeScaleState's guard). */
export interface OriginGuard {
	setDerived(markId: string, axis: 'x' | 'y', derived: boolean): void;
	claimDerived(markId: string, axis: 'x' | 'y'): void;
}

/**
 * Tell an axis's time scale whether what the mark draws follows its GPU
 * origin: the one rule, apart from the effect that applies it.
 *
 * - With a result: yes when EVERY time channel on the axis follows (a derived
 *   column, or a time bin's edge uploaded less the origin from its exact
 *   value in this result) and there is at least one; else no, said before
 *   that result is drawn.
 * - With none yet (the mark is mounting and draws nothing): a CLAIM, when it
 *   will follow: its row columns are wanted and the scale has gone deep, or
 *   it bins the axis and uploads the bins' exact edges. A claim does not
 *   move a mark that already has an extent on the scale (it may be drawing
 *   offsets), and lets one that has none mount on a stepped scale without
 *   putting the origin back. Else no.
 */
export function tellScale(
	scale: OriginGuard,
	markId: string,
	axis: 'x' | 'y',
	facts: {
		hasResult: boolean;
		/** Every time channel of the mark's query; null before it has one. */
		timeChannels: readonly string[] | null;
		follows: (channel: string) => boolean;
		willDerive: boolean;
		binsAxis: boolean;
	}
): void {
	if (facts.hasResult) {
		const on = (facts.timeChannels ?? []).filter((channel) => axisOf(channel) === axis);
		scale.setDerived(markId, axis, on.length > 0 && on.every(facts.follows));
	} else if (facts.willDerive || facts.binsAxis) scale.claimDerived(markId, axis);
	else scale.setDerived(markId, axis, false);
}

export class TimeChannels {
	#host: TimeChannelsHost;
	#held = $state.raw<Held | null>(null);

	constructor(host: TimeChannelsHost) {
		this.#host = host;
	}

	/**
	 * What the mark draws `channel` from:
	 * - a derived column: bind it, in place of the channel's array;
	 * - 'pending': one is on its way for the result that just arrived (or
	 *   there is no result yet): draw what was drawn, not the array;
	 * - null: the channel's array, as ever.
	 */
	column(channel: string): DerivedTimeColumn | 'pending' | null {
		if (!this.#host.wanted()) return null;
		const table = this.#host.table();
		if (!table) return 'pending';
		const held = this.#held;
		if (held?.table !== table) return 'pending';
		return held.columns[channel] ?? null;
	}

	/**
	 * The column held for the last result `channel` was derived for, even
	 * while a newer result's are on their way ('pending'): what the mark
	 * still draws then, derived again in place whenever the origin moves.
	 */
	lastColumn(channel: string): DerivedTimeColumn | null {
		return this.#held?.columns[channel] ?? null;
	}

	/** Create the effect that holds the columns. Called once, by the owner. */
	effects(): void {
		$effect(() => {
			const wanted = this.#host.wanted();
			const table = this.#host.table();
			const channels = this.#host.channels();
			const timeChannels = this.#host.timeChannels();
			const edged = this.#host.edged();
			const scales = { x: this.#host.scaleOf('x'), y: this.#host.scaleOf('y') };
			return untrack(() => {
				const store = this.#host.gpu()?.timeColumns;
				const markId = this.#host.markId;
				const sources: TimeSource[] = [];
				const derived: DerivedTimeColumn[] = [];
				const columns: Record<string, DerivedTimeColumn> = {};
				// An axis is derived when every one of its channels is; with
				// no result yet, when the mark will ask for them.
				const ok = { x: wanted, y: wanted };
				if (wanted && table && store && channels) {
					// Each channel's exact values first: a result with the exact
					// values of only some of an axis's channels derives none of that
					// axis's (its origin could not move), and holds nothing for them.
					const accessor = new ArrowDataAccessor(table);
					const found: [string, TimeScaleState, TimeMicrosBatches][] = [];
					// More rows than the device can derive in one binding and one
					// dispatch: the channels stay arrays, and the scale's origin at 0.
					const fits = table.numRows <= store.maxRows;
					for (const channel of channels) {
						const axis = axisOf(channel);
						const scale = scales[axis];
						const values =
							fits && scale instanceof TimeScaleState ? accessor.timeMicros(channel) : null;
						if (!values || !(scale instanceof TimeScaleState)) ok[axis] = false;
						else found.push([channel, scale, values]);
					}
					for (const [channel, scale, values] of found) {
						if (!ok[axisOf(channel)]) continue;
						const source = store.source(values);
						sources.push(source);
						const column = store.derived(source, scale);
						derived.push(column);
						columns[channel] = column;
					}
				}
				// What follows the GPU origin: a channel drawn from a derived
				// column, or a time bin's edge uploaded less the origin from
				// its exact value in this result.
				const edges = table && edged?.length ? new ArrowDataAccessor(table) : null;
				const follows = (channel: string): boolean =>
					channel in columns ||
					(!!edged?.includes(channel) && !!edges?.binEdges(channel)) ||
					(!!table && this.#host.countedOwn(axisOf(channel)));
				// Before the columns are seen: a scale is told no before the
				// mark draws an array, and yes with nothing else drawn.
				for (const axis of AXES) {
					const scale = scales[axis];
					if (!(scale instanceof TimeScaleState)) continue;
					tellScale(scale, markId, axis, {
						hasResult: !!table,
						timeChannels,
						follows,
						willDerive: wanted && scale.exactWanted,
						binsAxis: this.#host.binsAxis(axis) || this.#host.countsOwn(axis)
					});
				}
				// A time axis the mark bins follows the origin through its edges,
				// with no derived column: its scale is stepped all the same (with
				// nothing else on it, a histogram's would never move).
				const followed: TimeScaleState[] = [];
				if (store) {
					for (const axis of AXES) {
						const scale = scales[axis];
						const steps = this.#host.binsAxis(axis) || this.#host.countsOwn(axis);
						if (scale instanceof TimeScaleState && steps) {
							store.followScale(scale);
							followed.push(scale);
						}
					}
				}
				this.#held = table ? { table, columns } : null;
				return () => {
					for (const column of derived) store!.release(column);
					for (const source of sources) store!.releaseSource(source);
					for (const scale of followed) store!.unfollowScale(scale);
				};
			});
		});
	}
}
