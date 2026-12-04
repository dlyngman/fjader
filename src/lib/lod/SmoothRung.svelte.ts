// =============================================================================
// SmoothRung — analytical overlay rung for rolling average smoothing
//
// User-activated (analytical). Shift+scroll adjusts window size.
// Creates a RollingAvgNode that the overlay mark receives as a channel value.
// Field references are getters so the node picks up channel reassignments, and
// so are the window size and mode, so adjusting them re-queries the mark.
// =============================================================================

import { isNode, isAggregateExpression, type AggregateNode } from '@uwdata/mosaic-sql';
import { RollingAvgNode, type RollingAvgInner } from '$lib/sql/rolling-avg';
import type { SmoothMode } from '$lib/sql/rolling-avg';
import type { LODRung } from './rung-types';

export interface FieldGetters {
	y: () => unknown;
	x: () => unknown;
	partition: () => unknown | null;
}

export class SmoothRung implements LODRung {
	readonly name = 'smooth';
	readonly kind = 'analytical' as const;
	destroyed: boolean = false;

	// --- Dependencies ---
	#getWindow: () => number;
	#getMode: () => SmoothMode;
	#fields: FieldGetters;
	#setParam: (key: string, value: number | string) => void;
	#scrollAccum: number = 0;

	// --- Reactive ---
	node: RollingAvgNode | null = $state(null);
	active = $derived.by(() => this.#getWindow() > 0);

	get props(): Record<string, unknown> {
		return { window: this.#getWindow(), mode: this.#getMode() };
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

		// Create node once when overlay activates, reuse across changes.
		// Fields are read via getters so channel reassignment is picked up.
		$effect(() => {
			if (!this.active) {
				this.node = null;
				return;
			}
			if (!this.node) {
				const seriesField = this.#fields.partition();
				// y may be a raw column name or an aggregate expression
				// (e.g. avg('response_time')). Pass aggregates through as-is;
				// stringify everything else to a column name.
				const yField = this.#fields.y();
				const inner: RollingAvgInner =
					isNode(yField) && isAggregateExpression(yField)
						? (yField as AggregateNode)
						: String(yField);
				this.node = new RollingAvgNode(
					inner,
					String(this.#fields.x()),
					seriesField ? String(seriesField) : null,
					// Getters, not values: the mark reads them when it builds its
					// query, so a scroll re-queries rather than rebuilding anything.
					this.#getWindow,
					this.#getMode
				);
			}
		});
	}

	// =========================================================================
	// Shift+scroll — adjust window size
	// =========================================================================

	/** The smoothing window, in points, for the readout. */
	readout(): string {
		const window = this.#getWindow();
		return window > 0 ? `smooth ${window}` : 'smooth off';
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
