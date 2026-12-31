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

/** What it takes of a continuous scale to say where a value is on screen, and what is at a place. */
interface Projection {
	scaleDataToScreen(value: number, size: number, isYAxis?: boolean): number;
	invertScreenToData(at: number, size: number, isYAxis?: boolean): number;
}

/** As far, in px, as a value may be from the pointer and still be what is under it. */
const UNDER_POINTER = 0.5;

/**
 * The value under a pointer that has not moved, `at` px along an axis `size` px
 * long, where the view moved and `value` is no longer it; else null. A zoom
 * around the pointer keeps its value, to rounding, and gives none: not a new
 * number on every frame of it.
 */
export function valueUnderPointer(
	scale: Projection,
	value: number,
	at: number,
	size: number,
	isYAxis: boolean
): number | null {
	if (!(size > 0)) return null;
	if (Math.abs(scale.scaleDataToScreen(value, size, isYAxis) - at) <= UNDER_POINTER) return null;
	const now = scale.invertScreenToData(at, size, isYAxis);
	return Number.isFinite(now) ? now : null;
}
