/**
 * A time expression as the exact value the GPU holds it in (gpu/time-derive):
 * the instant's microseconds since the epoch, an i64, as SQL.
 *
 * As the database has it: `epoch_us` of the expression, with no arithmetic
 * (a split into whole seconds and a fraction here cost a 64-bit division a
 * row: three times the row query). Not through a cast to TIMESTAMP, which
 * shifts a TIMESTAMPTZ by the session's time zone; not from an origin, so a
 * result does not go stale when a scale's origin moves.
 *
 * A NULL is the least i64 (TIME_NULL_MICROS): the column itself is never
 * NULL, as a resident column must not be.
 */

/** `expr` (a TIMESTAMP, TIMESTAMPTZ or DATE expression, as SQL) as microseconds since the epoch: a BIGINT, never NULL. */
export function timeMicrosSql(expr: string): string {
	// The least BIGINT, written so that no literal past the type's range is parsed.
	return `COALESCE(epoch_us(${expr}), -9223372036854775807 - 1)`;
}

/**
 * The result column a channel's exact value is selected as: beside the
 * channel's own column (its f32 offset), under a name no channel has.
 */
export function timeMicrosAlias(channel: string): string {
	return `__fj_us_${channel}`;
}
