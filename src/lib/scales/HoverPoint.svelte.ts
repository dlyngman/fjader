/**
 * Where the pointer is on an axis, in data values: what the hovered chart's
 * crosshair, margin label and tooltip go by, and the crosshairs of the charts
 * that share the scale.
 *
 * Whichever chart the pointer is over writes it. It goes when that chart says
 * the pointer has left, or is taken down under it, when no such event comes;
 * another chart leaving takes nothing away.
 */
export class HoverPoint {
	#value = $state<number | null>(null);
	#owner: string | null = null;

	get value(): number | null {
		return this.#value;
	}

	set(chartId: string, value: number | null): void {
		this.#owner = chartId;
		this.#value = value;
	}

	clear(chartId: string): void {
		if (this.#owner !== chartId) return;
		this.#owner = null;
		this.#value = null;
	}
}
