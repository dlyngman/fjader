import type { ScaleRegistry } from './ScaleRegistry.svelte';

type AxisScale = Parameters<ScaleRegistry['deregisterChart']>[0];

/**
 * The axis scales a faceted chart's cells hold. Each cell counts as a user
 * of the chart's x and y scales (the registry keeps a scale while anyone
 * uses it), so each must also let go: of its old scale when the axis is
 * re-keyed (a pin, a new column, a group), and of both when the cell is gone
 * or the chart unmounts. Otherwise the old scale stays alive and findable
 * for the life of the page.
 */
export class FacetCellScales {
	#held = new Map<string, { x: AxisScale; y: AxisScale }>();
	#registry: ScaleRegistry;

	constructor(registry: ScaleRegistry) {
		this.#registry = registry;
	}

	/** Hold `acquire`'s scales for each of `cellIds`; release what changed or left. */
	register(cellIds: readonly string[], acquire: (axis: 'x' | 'y', cellId: string) => AxisScale) {
		const current = new Set(cellIds);
		for (const [cellId, held] of this.#held) {
			if (current.has(cellId)) continue;
			this.#releaseCell(cellId, held);
		}
		for (const cellId of cellIds) {
			const x = acquire('x', cellId);
			const y = acquire('y', cellId);
			const held = this.#held.get(cellId);
			// Only a scale neither axis still holds: with x and y on one scale, a
			// re-keyed x must not release the scale y keeps.
			if (held && held.x !== x && held.x !== y) this.#registry.deregisterChart(held.x, cellId);
			if (held && held.y !== y && held.y !== x && held.y !== held.x)
				this.#registry.deregisterChart(held.y, cellId);
			this.#held.set(cellId, { x, y });
		}
	}

	/** Every cell lets go (the chart unmounts). */
	release(): void {
		for (const [cellId, held] of this.#held) this.#releaseCell(cellId, held);
	}

	#releaseCell(cellId: string, held: { x: AxisScale; y: AxisScale }): void {
		this.#registry.deregisterChart(held.x, cellId);
		this.#registry.deregisterChart(held.y, cellId);
		this.#held.delete(cellId);
	}
}
