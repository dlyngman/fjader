// =============================================================================
// SmoothRung — analytical smoothing controller backed by MarkHandoff
//
// User-activated (analytical). Shift+scroll adjusts window size.
// Creates a RollingAvgNode that the derived smoothing layer receives as its y
// channel. Field references are tracked so channel reassignments rebuild the
// node cleanly, while window/mode changes keep the same node instance and
// re-query in place.
//
// ON AND OFF ARE A WINDOW OF 0. Delegates its `off | entering | on | leaving`
// phase machine to `MarkHandoff` (`enter-at-identity` mode): mounted at window
// 0 on the base line, moved to the requested window once it has drawn, and
// collapsed back to 0 before unmounting when turned off.
// =============================================================================

import { isNode, type ExprNode } from '@uwdata/mosaic-sql';
import { untrack } from 'svelte';
import { channelExprKind } from '$lib/sql/expression-utils';
import { RollingAvgNode, type RollingAvgField, type RollingAvgInner } from '$lib/sql/rolling-avg';
import type { SmoothMode } from '$lib/sql/rolling-avg';
import { MarkHandoff, type HandoffPhase } from './MarkHandoff.svelte';

export interface FieldGetters {
	y: () => unknown;
	x: () => unknown;
	/**
	 * Optional explicit path-ordering channel (e.g. connected scatterplot `order="year"`).
	 * Currently unreachable from `LineMark` because `lodSmoothEnabled` disables
	 * smoothing when `order` is set (1D y-only smoothing distorts non-monotonic
	 * `x` loops and `PathTransitionShader` assumes monotonic `dim`). Kept and
	 * unit-tested deliberately for when 2D `(x, y)` smoothing and non-monotonic
	 * path transitions land.
	 */
	order?: () => unknown | null;
	partition: () => unknown | null;
	/**
	 * The channel that carries the partition (the line's series channel:
	 * `stroke`, or `by`), for a series that is an expression. Without it such a
	 * series is not partitioned by.
	 */
	partitionChannel?: () => string | null;
}

/** The channel that carries what the window orders by when no `order` channel is set. */
const ORDER_CHANNEL = 'x';
/** Alias used by LineMark when an explicit `order` channel is present. */
const EXPLICIT_ORDER_CHANNEL = '__order';

export class SmoothRung {
	destroyed: boolean = false;

	// --- Dependencies ---
	#getWindow: () => number;
	#getMode: () => SmoothMode;
	#fields: FieldGetters;
	#setParam: (key: string, value: number | string) => void;
	#scrollAccum: number = 0;
	#handoff: MarkHandoff<number>;
	#nodeKey: { inner: unknown; orderBy: unknown; partitionBy: unknown } | null = null;

	// --- Reactive ---
	node: RollingAvgNode | null = $state(null);
	/** Smoothing is asked for: a window above 0. */
	active = $derived.by(() => this.#getWindow() > 0);

	/** Current handoff phase (`off | entering | on | leaving`). */
	get phase(): HandoffPhase {
		return this.#handoff.phase;
	}

	/**
	 * The window the derived layer is drawn at: the one asked for while `on`, 0
	 * while entering or leaving. What its RollingAvgNode reads.
	 */
	get shown(): number {
		return this.#handoff.shown;
	}

	/** Whether the derived smoothing layer is mounted: on, or on its way in or out. */
	get mounted(): boolean {
		return this.#handoff.mounted;
	}

	/**
	 * Whether the base line steps back behind the smoothing layer: true while
	 * `on` or `leaving`, false while `off` or `entering`.
	 */
	get dimsLine(): boolean {
		return this.#handoff.dimsBase;
	}

	/** Current bound in window space (0 = min/off, 100 = max). */
	bound(): 'min' | 'max' | null {
		const w = this.#getWindow();
		if (w <= 0) return 'min';
		if (w >= 100) return 'max';
		return null;
	}

	constructor(
		getWindow: () => number,
		getMode: () => SmoothMode,
		fields: FieldGetters,
		setParam: (key: string, value: number | string) => void
	) {
		this.#getWindow = getWindow;
		this.#getMode = getMode;
		this.#fields = fields;
		this.#setParam = setParam;
		this.#handoff = new MarkHandoff<number>({
			kind: 'enter-at-identity',
			wanted: () => this.#getWindow() > 0,
			target: () => this.#getWindow(),
			identity: 0,
			autoSync: false,
			unmount: () => {
				this.node = null;
				this.#nodeKey = null;
			}
		});

		// Track window and base-mark field getters so both window changes and
		// palette channel reassignments stay in sync.
		$effect(() => {
			void this.#getWindow();
			void this.#fields.y?.();
			void this.#fields.x?.();
			void this.#fields.order?.();
			void this.#fields.partition?.();
			void this.#fields.partitionChannel?.();
			untrack(() => this.sync());
		});
	}

	/**
	 * Bring the handoff phase and RollingAvgNode in sync with the current window
	 * and base mark fields. Public so tests can drive it directly.
	 */
	sync(): void {
		if (this.destroyed) return;
		this.#handoff.sync();
		this.#keepNode();
	}

	/**
	 * Called when the derived smoothing layer's current commit is at rest.
	 * Ends an `entering` or `leaving` wait.
	 */
	overlayAtRest(): void {
		if (this.destroyed) return;
		this.#handoff.onRest();
	}

	/**
	 * Keep one RollingAvgNode instance while mounted and the base fields are
	 * unchanged (so window/mode scrubs re-query without rebuilding the lifecycle);
	 * rebuild the node when `y`, `x`, or `partition` changes (e.g. palette edits).
	 */
	#keepNode(): void {
		if (!this.#handoff.mounted) {
			this.node = null;
			this.#nodeKey = null;
			return;
		}
		const inner = fieldOf(this.#fields.y()) as RollingAvgInner;
		// Order by the explicit `order` channel when provided (unreachable from
		// LineMark while `lodSmoothEnabled` gates out `order != null`; kept and
		// unit-tested for future 2D smoothing / non-monotonic path transitions).
		const explicitOrder = this.#fields.order?.();
		const orderBy =
			explicitOrder != null
				? (windowField(explicitOrder, EXPLICIT_ORDER_CHANNEL) ?? EXPLICIT_ORDER_CHANNEL)
				: (windowField(this.#fields.x(), ORDER_CHANNEL) ?? ORDER_CHANNEL);
		const partition = this.#fields.partition();
		const partitionBy =
			partition == null ? null : windowField(partition, this.#fields.partitionChannel?.() ?? null);

		if (
			this.node &&
			this.#nodeKey &&
			this.#nodeKey.inner === inner &&
			this.#nodeKey.orderBy === orderBy &&
			this.#nodeKey.partitionBy === partitionBy
		) {
			return;
		}

		this.#nodeKey = { inner, orderBy, partitionBy };
		this.node = new RollingAvgNode(
			inner,
			orderBy,
			partitionBy,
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
		this.#handoff.destroy();
		this.node = null;
		this.#nodeKey = null;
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
