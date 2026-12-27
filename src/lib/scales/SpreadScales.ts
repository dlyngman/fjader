import type { GPUCoordinator } from '$lib/gpu/GPUCoordinator.svelte';
import type { ScaleRegistry } from './ScaleRegistry.svelte';
import { SpreadScaleState } from './SpreadScaleState.svelte';

/** How long after its last result a violin's width settles: as a fit's axis does (FitDomain). */
export const SPREAD_SETTLE_MS = 300;

/**
 * How a mark's widest value is taken:
 * - `settle`: held as it is while results keep coming, and reached once they rest.
 * - `once`: there at once (a chart back in view, whose rows land at once).
 * - `unit`: the values count something else from this result on (a rebin's
 *   counts), and the width tweens with them.
 */
export type SpreadReport = 'settle' | 'once' | 'unit';

/** A mark's hold on a width scale, until `leave`. */
export interface SpreadHold {
	readonly scale: SpreadScaleState;
	/** The size slot its shaders read. */
	readonly slot: number;
	/** The mark's widest value of its latest result. */
	report(widest: number, how: SpreadReport): void;
	leave(): void;
}

interface Held {
	scale: SpreadScaleState;
	slot: number;
	/** Each mark's widest value now, by mark: 0 for one with nothing in it; null before its first. */
	widest: Map<string, number | null>;
	settle: ReturnType<typeof setTimeout> | null;
}

/**
 * The width scales of a chart's violins, curves and bars alike.
 *
 * Marks that name one `key` are measured on ONE scale: a density over bars of the
 * same density, drawn as wide where they say the same. It fits the widest value
 * of them all, so none reaches out of its band, and settles after the last
 * result of any. A key names what a width means (band axis, unit, and the part
 * of the band it is drawn over). A mark with none has a scale to itself.
 *
 * A chart's own (ChartScales), like its axes' instances: made when the first
 * mark joins, its size slot given back when the last one leaves.
 */
export class SpreadScales {
	#registry: Pick<ScaleRegistry, 'hasSizeSlot' | 'allocateSizeSlot' | 'releaseSizeSlot'>;
	#gpu: GPUCoordinator | null;
	#chartIds: () => string[];
	#held = new Map<string, Held>();
	/** Reused: asked for on every frame a scale moves. */
	#charts: string[] = [];

	constructor(options: {
		registry: Pick<ScaleRegistry, 'hasSizeSlot' | 'allocateSizeSlot' | 'releaseSizeSlot'>;
		gpu: GPUCoordinator | null;
		/** The chart's cells, or itself. */
		chartIds: () => string[];
	}) {
		this.#registry = options.registry;
		this.#gpu = options.gpu;
		this.#chartIds = options.chartIds;
	}

	/**
	 * `markId` is measured on the scale of `key`, or on its own (null). Null where
	 * that takes a size slot and the page has none left.
	 */
	join(markId: string, key: string | null): SpreadHold | null {
		const name = key === null ? `mark:${markId}` : `shared:${key}`;
		if (!this.#held.has(name) && !this.#registry.hasSizeSlot) return null;
		const held = this.#held.get(name) ?? this.#make(name);
		held.widest.set(markId, null);
		return {
			scale: held.scale,
			slot: held.slot,
			report: (widest, how) => this.#report(held, markId, widest, how),
			leave: () => this.#leave(name, held, markId)
		};
	}

	#make(name: string): Held {
		const slot = this.#registry.allocateSizeSlot();
		const scale = new SpreadScaleState({
			gpu: this.#gpu,
			slot,
			charts: () => {
				this.#charts.length = 0;
				this.#charts.push(...this.#chartIds());
				return this.#charts;
			}
		});
		const held: Held = { scale, slot, widest: new Map(), settle: null };
		this.#held.set(name, held);
		return held;
	}

	#report(held: Held, markId: string, widest: number, how: SpreadReport): void {
		if (!held.widest.has(markId)) return;
		// One more mark in view: made room for now, not after a rest nothing waits for.
		const joins = held.widest.get(markId) === null;
		// 0 for a result with nothing in it: the others are then fitted without it. Of
		// marks all empty, the width stays as it was (SpreadScaleState.show).
		held.widest.set(markId, widest);
		if (!held.scale.known || how === 'once') this.#show(held, 'once');
		else if (how === 'unit') this.#show(held, 'unit');
		else if (joins) this.#show(held, 'eased');
		else {
			this.#cancel(held);
			held.settle = setTimeout(() => this.#show(held, 'eased'), SPREAD_SETTLE_MS);
		}
	}

	#show(held: Held, how: 'eased' | 'once' | 'unit'): void {
		this.#cancel(held);
		let widest = 0;
		for (const w of held.widest.values()) if (w !== null && w > widest) widest = w;
		held.scale.show(widest, how);
		// At once, it writes its slot with no frame of its own.
		if (how !== 'eased') for (const id of this.#chartIds()) this.#gpu?.invalidateChart(id);
	}

	#leave(name: string, held: Held, markId: string): void {
		if (!held.widest.delete(markId)) return;
		if (held.widest.size > 0) {
			// The rest are fitted to themselves again.
			this.#show(held, 'eased');
			return;
		}
		this.#drop(name, held);
	}

	#drop(name: string, held: Held): void {
		this.#cancel(held);
		held.scale.destroy();
		this.#registry.releaseSizeSlot(held.slot);
		this.#held.delete(name);
	}

	#cancel(held: Held): void {
		if (held.settle !== null) clearTimeout(held.settle);
		held.settle = null;
	}

	/** The chart goes: its scales with it, whatever marks have not left yet. */
	destroy(): void {
		for (const [name, held] of [...this.#held]) {
			held.widest.clear();
			this.#drop(name, held);
		}
	}
}
