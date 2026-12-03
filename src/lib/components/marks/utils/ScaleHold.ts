import type { ScaleRegistry, AnyScaleState } from '$lib/scales/ScaleRegistry.svelte';

/**
 * A mark channel's hold on the scale it draws through (ScaleRegistry.retain):
 * one at a time, the new taken before the old is released, so a re-run on the
 * same scale never lets it go, and a switch to another field frees the old
 * scale (and its GPU slots) once no other mark holds it.
 */
export class ScaleHold {
	#registry: ScaleRegistry;
	#release: (() => void) | null = null;

	constructor(registry: ScaleRegistry) {
		this.#registry = registry;
	}

	/** Hold `scale` for `chartId`, then let go of the previous hold. */
	hold(scale: AnyScaleState, chartId: string): void {
		const release = this.#registry.retain(scale, chartId);
		this.#release?.();
		this.#release = release;
	}

	/** Let go (the channel shows no field any more, or the mark is destroyed). */
	release(): void {
		this.#release?.();
		this.#release = null;
	}
}
