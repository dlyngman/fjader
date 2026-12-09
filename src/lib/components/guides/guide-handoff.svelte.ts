/**
 * The layers of one guide (an axis, a grid's lines on one axis) through a
 * handoff: the live layer, drawn from the chart's scale, and any outgoing
 * layers fading out, each frozen at what it drew.
 *
 * A guide's scale is replaced on a column switch (scale identity is table and
 * column): the axis drawn for one column gives way to the axis for another,
 * as a mark gives way to another on replaceMark. Both fade on the layer fade
 * (BaseGPURenderer.fadeLayerTo): the outgoing to 0, then gone; the incoming
 * from 0 to 1 once it can draw.
 *
 * The component renders `{#each handoff.layers as layer (layer.id)}`. On a
 * hand-off the live layer's id moves to the frozen entry, so its component,
 * and its renderer, stay and draw the frozen data while they fade; the
 * incoming layer is a new id, a new component. A layer's data while frozen
 * is the guide's (`F`): what it needs to draw without its scale, and what it
 * holds (atlas slots), given back by `release` once it has faded.
 */
export interface GuideLayer<F> {
	readonly id: number;
	/** Null for the live layer; the frozen data of an outgoing one. */
	readonly frozen: F | null;
	/** The live layer came in by a hand-off: it starts at alpha 0 and fades in once it can draw. */
	readonly incoming: boolean;
}

export class GuideHandoff<F> {
	/** The layers in draw order, the live one last. A new array on every change ({#each}). */
	layers = $state.raw<readonly GuideLayer<F>[]>([{ id: 0, frozen: null, incoming: false }]);
	#next = 1;
	#release: (frozen: F) => void;

	constructor(release: (frozen: F) => void) {
		this.#release = release;
	}

	/** The live layer. */
	get live(): GuideLayer<F> {
		return this.layers[this.layers.length - 1];
	}

	/**
	 * Hand off: the live layer is frozen with `frozen` (its component stays,
	 * under the same id) and fades out; a new live layer comes in at alpha 0.
	 */
	handOff(frozen: F): void {
		const live = this.live;
		const outgoing: GuideLayer<F> = { id: live.id, frozen, incoming: false };
		const incoming: GuideLayer<F> = { id: this.#next++, frozen: null, incoming: true };
		this.layers = [...this.layers.slice(0, -1), outgoing, incoming];
	}

	/** An outgoing layer has faded out: it goes, and what it held is given back. */
	faded(id: number): void {
		const layer = this.layers.find((l) => l.id === id);
		if (!layer || !layer.frozen) return;
		this.layers = this.layers.filter((l) => l !== layer);
		this.#release(layer.frozen);
	}

	/** The guide goes: what every outgoing layer held is given back. */
	destroy(): void {
		for (const layer of this.layers) if (layer.frozen) this.#release(layer.frozen);
		this.layers = [this.live];
	}
}
