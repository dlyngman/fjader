/**
 * The extent of a continuous axis, from what the marks registered on it.
 *
 * The continuous counterpart of `DomainResolver`: one question, answered from
 * the sources, with no springs, d3 scales, GPU state or Svelte in it. A scale
 * asks it for the extent and decides what to do with the answer (limits, a
 * reset of the view, a tween).
 *
 * ```
 * data (per source) ─┐
 * fit  (per source) ─┴─> union ─> nice (no fit in it) ─> pins
 * ```
 *
 * Each source (a mark, by its id) has two layers: its DATA extent (field
 * stats, its query's result) and its FIT (`fitDomain`: the extent of what it
 * draws within the driving axis's window). A source's fit shadows its data
 * until the fit is cleared, so neither overwrites the other: a data write under
 * a fit waits behind it, and clearing the fit returns the axis to the data.
 *
 * The union is in source units (data values; epoch ms on a time axis);
 * `nice` rounds it and maps it into the scale's units. A union with a fit in
 * it is not rounded (`round` false): a fit follows the view continuously, and
 * rounding would move it in jumps of a tick; the fit brings its own room
 * (withHeadroom in fit-domain.ts). The pins
 * (`xDomain`/`yDomain`) are applied on read, after nice, so a pinned end is
 * exact and is never rounded.
 */

export interface ContinuousDomainHooks {
	/**
	 * A value as the axis can hold it (a log axis clamps to its positive
	 * floor). Applied to both layers on the way in.
	 */
	sanitize?(value: number): number;
	/**
	 * Round [lo, hi] (source units, lo <= hi) when `round`, and write it in
	 * scale units into `out`. A scale may round all the same (a time or log
	 * axis, whose fits are not given room).
	 */
	nice(lo: number, hi: number, out: Float64Array, round: boolean): void;
}

export class ContinuousDomain {
	#data = new Map<string, [number, number]>();
	#fit = new Map<string, [number, number]>();
	#hooks: ContinuousDomainHooks;

	constructor(hooks: ContinuousDomainHooks) {
		this.#hooks = hooks;
	}

	/** How many sources contribute (data, fit or both). */
	get size(): number {
		let n = this.#data.size;
		for (const id of this.#fit.keys()) if (!this.#data.has(id)) n++;
		return n;
	}

	/** Whether `source` has a fit in place. */
	hasFit(source: string): boolean {
		return this.#fit.has(source);
	}

	/** A source's data extent. Order of the ends does not matter. */
	setData(source: string, a: number, b: number): void {
		this.#data.set(source, this.#entry(a, b));
	}

	/** A source's fit: shadows its data until `clearFit`. */
	setFit(source: string, a: number, b: number): void {
		this.#fit.set(source, this.#entry(a, b));
	}

	/** Drop a source's fit. Returns whether it had one. */
	clearFit(source: string): boolean {
		return this.#fit.delete(source);
	}

	/** Drop a source: both layers. Returns whether it had either. */
	remove(source: string): boolean {
		const data = this.#data.delete(source);
		const fit = this.#fit.delete(source);
		return data || fit;
	}

	/**
	 * The union of every source's extent (its fit, else its data), in source
	 * units, into `out`. False when there is no source.
	 */
	union(out: Float64Array): boolean {
		let lo = Infinity;
		let hi = -Infinity;
		let any = false;
		for (const [id, [a, b]] of this.#data) {
			if (this.#fit.has(id)) continue;
			if (a < lo) lo = a;
			if (b > hi) hi = b;
			any = true;
		}
		for (const [a, b] of this.#fit.values()) {
			if (a < lo) lo = a;
			if (b > hi) hi = b;
			any = true;
		}
		if (!any) return false;
		out[0] = lo;
		out[1] = hi;
		return true;
	}

	#union = new Float64Array(2);

	/**
	 * The niced union in scale units, into `out`: not rounded while a fit is
	 * in it. False when there is no source; `out` is then untouched (the axis
	 * keeps its domain).
	 */
	resolve(out: Float64Array): boolean {
		if (!this.union(this.#union)) return false;
		this.#hooks.nice(this.#union[0], this.#union[1], out, this.#fit.size === 0);
		return true;
	}

	#entry(a: number, b: number): [number, number] {
		const sanitize = this.#hooks.sanitize;
		if (sanitize) {
			a = sanitize(a);
			b = sanitize(b);
		}
		return a <= b ? [a, b] : [b, a];
	}
}

/**
 * The least share of the extent a new one inside it may fill and still leave
 * the axis where it is (fitHolds).
 */
export const FIT_HOLD = 0.85;

/**
 * Whether a new extent leaves the axis at `current`: inside it, and filling at
 * least FIT_HOLD of it. A fitted axis follows the view continuously and is not
 * rounded, so without this every correction after a rebin (a moved window's
 * result, the driving axis settling) nudged it by a few per cent, each its own
 * spring and tick crossfade. Data that outgrows the axis, or shrinks well
 * inside it (a rebin's change of unit), still moves it. Asked of the union of
 * every mark's fit (LinearScaleState.setFit), so each mark's fit is stored
 * whether or not the axis moves.
 */
export function fitHolds(next: ArrayLike<number>, current: ArrayLike<number>): boolean {
	const span = current[1] - current[0];
	if (!(span > 0)) return false;
	return next[0] >= current[0] && next[1] <= current[1] && (next[1] - next[0]) / span >= FIT_HOLD;
}

/**
 * Pinned ends in place of an extent's: `lo`/`hi` null where the data decides.
 * Null when the pins cross the data's other end (no range to draw); the
 * caller then keeps the data's extent.
 */
export function applyPins(
	extent: ArrayLike<number>,
	lo: number | null,
	hi: number | null,
	out: Float64Array
): boolean {
	const min = lo ?? extent[0];
	const max = hi ?? extent[1];
	if (!(min < max)) return false;
	out[0] = min;
	out[1] = max;
	return true;
}
