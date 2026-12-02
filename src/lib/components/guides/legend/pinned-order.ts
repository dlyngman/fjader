/**
 * A colour domain in the order its pinned values give (`fill={{ field,
 * domain }}`): the pinned values the domain holds first, in pinned order, then
 * the rest in the domain's own (sorted) order. The order a stack takes its
 * series in (MarkConfig.seriesOrder), so a legend lists its levels as the bands
 * stack. A pinned value matches a domain value exactly or by its string form,
 * as the dim lookup matches it (`0` against `0n`, `'1'` against `1`).
 */
export function inPinnedOrder<T>(domain: readonly T[], pinned: readonly unknown[] | null): T[] {
	if (!pinned || pinned.length === 0) return [...domain];
	const first: T[] = [];
	const taken = new Set<number>();
	for (const p of pinned) {
		let at = domain.findIndex((v) => v === p);
		if (at < 0 && p !== null) at = domain.findIndex((v) => v !== null && String(v) === String(p));
		if (at >= 0 && !taken.has(at)) {
			taken.add(at);
			first.push(domain[at]);
		}
	}
	return [...first, ...domain.filter((_, i) => !taken.has(i))];
}
