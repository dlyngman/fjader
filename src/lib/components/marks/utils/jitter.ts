/** The part of its band `jitter` spreads a dot over when no part is given. */
const DEFAULT_JITTER = 0.6;

/** A `jitter` prop as the part of its band a dot is spread over: 0 for none, 1 at the most. */
export function jitterPart(jitter: boolean | number | null | undefined): number {
	if (jitter === true) return DEFAULT_JITTER;
	if (typeof jitter !== 'number' || !(jitter > 0)) return 0;
	return Math.min(1, jitter);
}
