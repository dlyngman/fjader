/**
 * A time expression as the two integers the GPU holds it in (gpu/time-derive):
 * whole seconds and nanoseconds from a scale's origin, as SQL.
 *
 * In integers throughout, from the timestamp's microseconds: `epoch()` is a
 * DOUBLE of seconds, a quarter of a microsecond coarse at today's dates. The
 * floor to whole seconds divides non-negative numbers only, so it does not
 * rest on how `//` or `%` round a negative (which engines and versions have
 * differed on): an instant before the origin has seconds below zero and
 * nanoseconds from 0 up, as one after it has.
 *
 * A NULL is seconds 0 and nanoseconds -1 (TIME_NULL_NS): the columns
 * themselves are never NULL, as a resident column must not be.
 */

/** The SQL of a time value's two words. Both INTEGER, neither ever NULL. */
export interface TimeWordsSql {
	seconds: string;
	nanos: string;
}

/**
 * `expr` (a TIMESTAMP or DATE expression, as SQL) as whole seconds and
 * nanoseconds from `originSeconds` (epoch seconds, a whole number: a time
 * scale's `originSeconds`).
 */
export function timeWordsSql(expr: string, originSeconds: number): TimeWordsSql {
	if (!Number.isInteger(originSeconds)) {
		throw new Error(`fjader: a time origin is whole seconds, not ${originSeconds}`);
	}
	// Microseconds from the origin, a BIGINT.
	const us = `(epoch_us(CAST((${expr}) AS TIMESTAMP)) - CAST(${originSeconds} AS BIGINT) * 1000000)`;
	// Its floor to whole seconds: `//` on what is not negative, either way.
	const whole = `(CASE WHEN ${us} >= 0 THEN ${us} // 1000000 ELSE -((999999 - ${us}) // 1000000) END)`;
	return {
		seconds: `COALESCE(CAST(${whole} AS INTEGER), 0)`,
		nanos: `COALESCE(CAST((${us} - ${whole} * 1000000) * 1000 AS INTEGER), -1)`
	};
}

/**
 * The result columns a channel's two words are selected as: beside the
 * channel's own column (its f32 offset), under names no channel has.
 */
export function timeWordAliases(channel: string): TimeWordsSql {
	return { seconds: `__fj_s_${channel}`, nanos: `__fj_n_${channel}` };
}

/** The two words of an instant given in microseconds from the origin: `timeWordsSql`'s arithmetic, for tests and checks. */
export function timeWordsOf(microsFromOrigin: bigint): { seconds: number; nanos: number } {
	const million = 1_000_000n;
	const whole =
		microsFromOrigin >= 0n
			? microsFromOrigin / million
			: -((999_999n - microsFromOrigin) / million);
	return {
		seconds: Number(whole),
		nanos: Number((microsFromOrigin - whole * million) * 1000n)
	};
}
