// =============================================================================
// SmoothRung — analytical overlay rung for rolling average smoothing
//
// User-activated (analytical). Shift+scroll adjusts window size.
// Creates a RollingAvgNode that the overlay mark receives as a channel value.
// Field references are getters so the node picks up channel reassignments, and
// so are the window size and mode, so adjusting them re-queries the mark.
//
// ON AND OFF ARE A WINDOW OF 0. A rolling average over no neighbours is the
// value itself, so an overlay at window 0 lies on its line. Switched on, the
// overlay is mounted there first and moves to the window asked for once it
// has drawn; switched off, it moves to 0 and is taken down when it has
// arrived. The line's own transition carries it both ways, so 3 → 2 → 1 → off
// reads as one motion: the smoothed line grows out of, and collapses onto,
// the line it smooths.
// =============================================================================

import { isNode, type ExprNode } from '@uwdata/mosaic-sql';
import { untrack } from 'svelte';
import { channelExprKind } from '$lib/sql/expression-utils';
import { RollingAvgNode, type RollingAvgField, type RollingAvgInner } from '$lib/sql/rolling-avg';
import type { SmoothMode } from '$lib/sql/rolling-avg';
import type { LODRung } from './rung-types';

export interface FieldGetters {
	y: () => unknown;
	x: () => unknown;
	partition: () => unknown | null;
	/**
	 * The channel that carries the partition (the line's series channel:
	 * `stroke`, or `z`), for a series that is an expression. Without it such a
	 * series is not partitioned by.
	 */
	partitionChannel?: () => string | null;
}

/** The channel that carries what the window orders by: the line's x. */
const ORDER_CHANNEL = 'x';

/**
 * Where the overlay is between off and on:
 * - `off`: not mounted.
 * - `entering`: mounted at window 0, waiting to have drawn there.
 * - `on`: at the window asked for.
 * - `leaving`: asked off; moving to window 0, waiting to have arrived.
 */
type Phase = 'off' | 'entering' | 'on' | 'leaving';

export class SmoothRung implements LODRung {
	readonly name = 'smooth';
	readonly kind = 'analytical' as const;
	destroyed: boolean = false;

	// --- Dependencies ---
	#getWindow: () => number;
	#getMode: () => SmoothMode;
	#fields: FieldGetters;
	#setParam: (key: string, value: number | string) => void;
	#morphs: () => boolean;
	#scrollAccum: number = 0;
	/** Whether `sync` has run: its first run is the mark's own state, no switch. */
	#synced = false;

	// --- Reactive ---
	node: RollingAvgNode | null = $state(null);
	/** Smoothing is asked for: a window above 0. */
	active = $derived.by(() => this.#getWindow() > 0);
	#phase: Phase = $state('off');
	/**
	 * The window the overlay is drawn at: the one asked for while `on`, 0 while
	 * it enters or leaves. What its node reads.
	 */
	shown: number = $state(0);
	/** Whether the overlay is mounted: on, or on its way in or out. */
	get mounted(): boolean {
		return this.#phase !== 'off';
	}
	/**
	 * Whether the line under the overlay steps back for it: while the overlay
	 * is away from the line or on its way back to it. Not by the window asked
	 * for, at either end:
	 *
	 * - Switched on, the line keeps its strength until the overlay has drawn
	 *   on top of it. Dimmed at once, it would go faint while the overlay's
	 *   first rows are still being read, then jump as the overlay arrives.
	 * - Switched off, the line stays back until the overlay has come to rest
	 *   on it and is taken down. Brought back at once, it appears at full
	 *   strength where the overlay is heading, and reads as the overlay
	 *   snapping there while it also travels: two lines. Brought back as the
	 *   overlay goes, the overlay covers the change.
	 */
	get dimsLine(): boolean {
		return this.#phase === 'on' || this.#phase === 'leaving';
	}

	get props(): Record<string, unknown> {
		return { window: this.#getWindow(), mode: this.#getMode() };
	}

	/**
	 * `morphs`: whether the overlay is one that reports when it is at rest
	 * (`overlayAtRest`), the built-in one. A caller's own overlay (LineMark's
	 * `rung_smooth`) cannot, and with it the overlay is mounted while asked
	 * for and gone at once, as it always was: waiting for a report that never
	 * comes would leave it mounted for good.
	 */
	constructor(
		getWindow: () => number,
		getMode: () => SmoothMode,
		fields: FieldGetters,
		setParam: (key: string, value: number | string) => void,
		morphs: () => boolean = () => true
	) {
		this.#getWindow = getWindow;
		this.#getMode = getMode;
		this.#fields = fields;
		this.#setParam = setParam;
		this.#morphs = morphs;

		// The window is a prop of the mark as much as a gesture's: followed.
		$effect(() => {
			void this.#getWindow();
			void this.#morphs();
			untrack(() => this.sync());
		});
	}

	/**
	 * Bring the overlay's phase to the window asked for now. Run whenever that
	 * window changes; a function of its own so it can be driven without a
	 * component.
	 */
	sync(): void {
		const asked = this.#getWindow();
		const first = !this.#synced;
		this.#synced = true;
		if (!this.#morphs() || first) {
			// A caller's own overlay; or a mark that is smoothed from the start,
			// whose overlay comes up with its chart, not out of its line.
			this.#phase = asked > 0 ? 'on' : 'off';
			this.shown = asked;
		} else if (asked > 0) {
			if (this.#phase === 'off') {
				// On: at window 0 first, on the line. `overlayAtRest` moves it on.
				this.#phase = 'entering';
				this.shown = 0;
			} else if (this.#phase !== 'entering') {
				// At a window already, or leaving and asked back: to the window.
				this.#phase = 'on';
				this.shown = asked;
			}
		} else if (this.#phase === 'on' || this.#phase === 'leaving') {
			// Off: to window 0, where `overlayAtRest` takes it down.
			this.#phase = 'leaving';
			this.shown = 0;
		} else {
			// Off already, or asked off before it had drawn: nothing to collapse.
			this.#phase = 'off';
			this.shown = 0;
		}
		this.#keepNode();
	}

	/**
	 * The overlay's rows are at rest, and they are the rows of the window it
	 * shows now (LineMark tells, from its line's store and its query). Ends a
	 * wait: an entering overlay has drawn on its line and moves to the window
	 * asked for; a leaving one has arrived there and is taken down.
	 */
	overlayAtRest(): void {
		if (this.#phase === 'entering') {
			this.#phase = 'on';
			this.shown = this.#getWindow();
		} else if (this.#phase === 'leaving') {
			this.#phase = 'off';
			this.#keepNode();
		}
	}

	/** One node while the overlay is mounted, made when it mounts: none when it is not. */
	#keepNode(): void {
		if (this.#phase === 'off') {
			this.node = null;
			return;
		}
		if (this.node) return;
		// y, as the line has it: a column by its name, an expression by its
		// NODE. An expression's text handed on as a string is taken for a column
		// of that name, and the query fails (a line with gaps, whose y is a
		// CASE, could not be smoothed). An aggregate (avg('response_time'))
		// passes as it is: the window then smooths the groups' values.
		const inner = fieldOf(this.#fields.y()) as RollingAvgInner;
		// What the window orders and partitions by is read where the window
		// runs: over the mark's rows grouped by its channels, whose only columns
		// ARE the channels. A column a channel carries is found there by its
		// own name; anything else (an expression, a bin) is not a column of
		// anything, and is named by the channel that carries it.
		const partition = this.#fields.partition();
		this.node = new RollingAvgNode(
			inner,
			windowField(this.#fields.x(), ORDER_CHANNEL) ?? ORDER_CHANNEL,
			partition == null ? null : windowField(partition, this.#fields.partitionChannel?.() ?? null),
			// Getters, not values: the mark reads them when it builds its
			// query, so a scroll re-queries rather than rebuilding anything.
			// The window SHOWN: 0 on the way in and out.
			() => this.shown,
			this.#getMode
		);
	}

	// =========================================================================
	// Shift+scroll — adjust window size
	// =========================================================================

	/**
	 * The smoothing window, in points, and which points it takes: around each
	 * one (centered), before it (trailing) or after it (leading). The mode is
	 * a setting of the mark (`lod.smooth.mode`, the palette's "mode"), not of
	 * this gesture; said here because the same window reads differently in each.
	 */
	readout(): string {
		const window = this.#getWindow();
		return window > 0 ? `smooth ${window}, ${this.#getMode()}` : 'smooth off';
	}

	adjustResolution(wheel: number): boolean {
		this.#scrollAccum += wheel;
		const threshold = 60; // px of scroll per window step
		if (Math.abs(this.#scrollAccum) < threshold) return false;
		const steps = Math.trunc(this.#scrollAccum / threshold);
		this.#scrollAccum -= steps * threshold;
		const current = this.#getWindow();
		const next = Math.max(0, Math.min(100, current + steps));
		if (next === current) return false;
		this.#setParam('window', next);
		return true;
	}

	// =========================================================================
	// Lifecycle
	// =========================================================================

	destroy(): void {
		this.destroyed = true;
	}
}

/** A channel's field for a window: a node as it is, anything else by its name; null for none. */
function fieldOf(value: unknown): RollingAvgField | null {
	if (value == null) return null;
	return isNode(value) ? (value as ExprNode) : String(value);
}

/**
 * What a window orders or partitions by, for a channel's value: the value
 * itself when it is a plain column (by its name, or as its reference), the
 * `channel` that carries it otherwise. Null for a value that is no column and
 * has no channel to be named by.
 */
function windowField(value: unknown, channel: string | null): RollingAvgField | null {
	if (value == null) return null;
	if (channelExprKind(value) === 'column') return fieldOf(value);
	return channel;
}
