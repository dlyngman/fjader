/**
 * What each chart wants of a scale several of them share, kept by who wants
 * it: written as one value, the last chart to write would decide for all, and
 * go on deciding once it is gone. The scale works out one value from the
 * claims, and does again when one is changed or withdrawn.
 */
export class Claims<T> {
	#by = new Map<string, T>();

	/** `owner`'s claim, or none any more (null or undefined). */
	set(owner: string, value: T | null | undefined): void {
		if (value == null) this.#by.delete(owner);
		else this.#by.set(owner, value);
	}

	get any(): boolean {
		return this.#by.size > 0;
	}

	/** The claims in one, or null when there are none. */
	combine(pick: (a: T, b: T) => T): T | null {
		let result: T | null = null;
		for (const value of this.#by.values()) result = result === null ? value : pick(result, value);
		return result;
	}
}

/** The tighter of two limits: a chart that sets one is not taken past it by another. */
export const tighter = (a: number, b: number): number => Math.min(a, b);

/** A pinned range, each end as given (AxisDomain) or null where the chart leaves it to the data. */
export type PinnedRange = readonly [unknown, unknown];

/**
 * The range that shows both, end by end. An end only one of them pins is that
 * one's: the other leaves it open, to the data, and not to be kept narrower.
 */
export function wider(a: PinnedRange, b: PinnedRange): PinnedRange {
	return [outer(a[0], b[0], -1), outer(a[1], b[1], 1)];
}

function outer(a: unknown, b: unknown, side: -1 | 1): unknown {
	if (a == null || b == null) return a ?? b ?? null;
	const [x, y] = [order(a), order(b)];
	// No place on an axis (NaN, an infinity): the other one, or for the scale to refuse.
	if (!Number.isFinite(x)) return b;
	if (!Number.isFinite(y)) return a;
	return (y - x) * side > 0 ? b : a;
}

/** Where a pinned end stands among others: a number, or a date (a string is one on a time axis). */
function order(end: unknown): number {
	if (typeof end === 'number') return end;
	return end instanceof Date || typeof end === 'string' ? new Date(end).getTime() : NaN;
}
