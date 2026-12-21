import {
	format,
	formatSpecifier,
	precisionFixed,
	precisionPrefix,
	precisionRound
} from 'd3-format';

/**
 * A d3 number specifier compiled once and kept: a tooltip or a margin label
 * formats a value on every hover, and parsing the specifier each time would
 * make a closure a move. Few specifiers exist on a page.
 */
const compiled = new Map<string, (value: number) => string>();

/** What a specifier with a fixed number of decimals says of them, and its formatters by decimals. */
interface FixedFormat {
	/** The decimals its author asked for; null: the axis's ticks decide. */
	precision: number | null;
	/** How many fewer decimals than the value it writes: a `%` moves the point two places. */
	shift: number;
	byDecimals: ((value: number) => string)[];
}

/** By specifier; null for one whose decimals are not fixed (`s`, `e`, `g`, …). */
const fixedFormats = new Map<string, FixedFormat | null>();

function fixedFormat(specifier: string): FixedFormat | null {
	let fixed = fixedFormats.get(specifier);
	if (fixed === undefined) {
		const spec = formatSpecifier(specifier);
		const { type } = spec;
		fixed =
			type === 'f' || type === '%' || type === 'd'
				? {
						precision: type === 'd' ? 0 : (spec.precision ?? null),
						shift: type === '%' ? 2 : 0,
						byDecimals: []
					}
				: null;
		fixedFormats.set(specifier, fixed);
	}
	return fixed;
}

/**
 * The formatter of a fixed-type specifier (`f`, `%`, `d`) for a value known to
 * about `resolution`: at least the decimals that takes, the rest of the
 * specifier kept. `$,.0f` writes 3.5 as `$3.5` at 0.5 and as `$3.50` at 0.01.
 * Never fewer decimals than the specifier asks for or than ticks `tickStep`
 * apart take, as the axis writes them (tickSpecifier). Null for another type, or without a resolution.
 * Compiled once per specifier and number of decimals: a hover makes no formatter.
 */
export function finerFormat(
	specifier: string,
	resolution: number = 0,
	tickStep: number = 0
): ((value: number) => string) | null {
	if (!(resolution > 0) || !Number.isFinite(resolution)) return null;
	const fixed = fixedFormat(specifier);
	if (!fixed) return null;
	const { shift } = fixed;
	const ticks = tickStep > 0 ? precisionFixed(tickStep) - shift : 0;
	const own = Math.max(fixed.precision ?? 0, ticks);
	const decimals = Math.min(20, Math.max(0, own, precisionFixed(resolution) - shift));
	let fn = fixed.byDecimals[decimals];
	if (!fn) {
		const spec = formatSpecifier(specifier);
		// A `d` rounds to a whole number whatever its precision.
		if (spec.type === 'd' && decimals > 0) spec.type = 'f';
		spec.precision = decimals;
		fixed.byDecimals[decimals] = fn = format(spec);
	}
	return fn;
}

/** The formatter of a d3 specifier, finer where a `resolution` takes it (finerFormat). */
export function pointFormat(specifier: string, resolution?: number): (value: number) => string {
	const finer = finerFormat(specifier, resolution);
	if (finer) return finer;
	let fn = compiled.get(specifier);
	if (!fn) compiled.set(specifier, (fn = format(specifier)));
	return fn;
}

/**
 * The resolution that writes a step exactly, for `pointFormat`: 0.1 for 2.5,
 * 0.01 for 1.25 and for 0.25, 1 for 10. A step's size alone says too little:
 * 2.5 is over 1 and still has a decimal. A rounding off is read as the step
 * meant (1.1999999999999997 as 1.2), and a step with no short form (a range
 * cut in 30) to three digits.
 */
export function stepResolution(step: number): number {
	const size = Math.abs(step);
	if (!(size > 0) || !Number.isFinite(size)) return 0;
	const exact = decimalsAt(size, 6);
	// Significant digits: the decimals, and those before the point.
	const digits = exact + Math.floor(Math.log10(size)) + 1;
	const decimals = exact > 0 && digits > 4 ? decimalsAt(size, 3) : exact;
	return Number(`1e-${decimals}`);
}

/** How many decimals `value` has, rounded to `digits` significant ones. */
function decimalsAt(value: number, digits: number): number {
	const [mantissa, exponent] = Number(value.toPrecision(digits)).toExponential().split('e');
	const fraction = mantissa.length > 1 ? mantissa.length - 2 : 0;
	return Math.max(0, fraction - Number(exponent));
}

/**
 * The width of a bin from its edges, without the edges' rounding: they reach
 * the client as 32-bit floats, so a bin of 0.1 near 1000 is 0.0999756 wide.
 * The shortest number within that rounding.
 */
export function binWidth(low: number, high: number): number {
	const width = Math.abs(high - low);
	const rounding = Math.max(Math.abs(low), Math.abs(high)) * 2 ** -23;
	for (let digits = 1; digits <= 6; digits++) {
		const short = Number(width.toPrecision(digits));
		if (Math.abs(short - width) <= rounding) return short;
	}
	return width;
}

/**
 * The resolution `value` itself takes, no finer than `resolution` (a power of
 * ten): 1 for an edge at 3 beside one at 3.5, which is written `3`, not `3.0`.
 */
export function ownResolution(value: number, resolution: number): number {
	let own = resolution;
	while (own > 0 && own < 1) {
		const coarser = Number((own * 10).toPrecision(1));
		if (Math.abs(value - Math.round(value / coarser) * coarser) >= resolution / 2) break;
		own = coarser;
	}
	return own;
}

/**
 * The resolution of one value placed by bins of `step`, its bin's edge or its
 * centre: half the step's, as a centre is half a step on (3.25 of a bin of
 * 0.5, 3.5 of one of 1), and no finer than the value takes.
 */
export function binValueResolution(value: number, step: number): number {
	return ownResolution(value, stepResolution(step / 2));
}

/**
 * An axis's specifier for ticks `step` apart, the largest `max` in size: with
 * more precision than its author gave where the ticks take it, so that zoomed
 * in no two read alike (`$,.0f` at 3, 3.5 and 4). The author's precision is
 * the least it has; d3 picks one only where the specifier leaves it open.
 */
export function tickSpecifier(specifier: string, step: number, max: number): string {
	if (!(step > 0) || !Number.isFinite(step)) return specifier;
	const spec = formatSpecifier(specifier);
	const own = spec.type === 'd' ? 0 : spec.precision;
	if (own == null) return specifier;
	const takes = precisionFor(spec.type, step, max);
	if (takes <= own) return specifier;
	// A `d` rounds to a whole number whatever its precision.
	if (spec.type === 'd') spec.type = 'f';
	spec.precision = takes;
	return spec.toString();
}

/** The precision d3 gives a specifier of `type` for ticks `step` apart (d3-scale's tickFormat). */
function precisionFor(type: string, step: number, max: number): number {
	switch (type) {
		case 'f':
		case 'd':
			return precisionFixed(step);
		case '%':
			return precisionFixed(step) - 2;
		case 's':
			return precisionPrefix(step, max);
		case 'e':
			return precisionRound(step, max) - 1;
		case '':
		case 'g':
		case 'p':
		case 'r':
			return precisionRound(step, max);
		default:
			return 0;
	}
}

/**
 * tickSpecifier for ticks of no one step (a log axis's): the least precision
 * at which no two of `ticks` read alike, and none but 0 reads as 0. Trimmed
 * where it is more than the author's, as d3 trims a log axis's: `$0.5` beside
 * `$100`, not `$100.0`.
 */
export function distinctSpecifier(specifier: string, ticks: readonly number[]): string {
	const spec = formatSpecifier(specifier);
	const own = spec.type === 'd' ? 0 : spec.precision;
	if (own == null) return specifier;
	const values = [...new Set([0, ...ticks])];
	const distinct = (candidate: string) =>
		new Set(values.map(pointFormat(candidate))).size === values.length;
	if (distinct(specifier)) return specifier;
	// A `d` rounds to a whole number whatever its precision.
	if (spec.type === 'd') spec.type = 'f';
	spec.trim = true;
	for (let precision = own + 1; precision <= MOST_PRECISION; precision++) {
		spec.precision = precision;
		const candidate = spec.toString();
		if (distinct(candidate)) return candidate;
	}
	// No precision tells them apart (a type that has none): the author's own.
	return specifier;
}
const MOST_PRECISION = 12;

/**
 * What a scale works out of a specifier for the ticks of its view (a log
 * axis's distinctSpecifier), kept by specifier and worked out again only when
 * the view or the tick count changes: a hover asks for it on every move.
 */
export class PerView<T> {
	#work: (specifier: string, min: number, max: number, count: number) => T;
	#kept = new Map<string, { min: number; max: number; count: number; result: T }>();

	constructor(work: (specifier: string, min: number, max: number, count: number) => T) {
		this.#work = work;
	}

	/**
	 * Without a `count`, for the one last asked for: a value under the pointer
	 * is written as the axis writes its ticks, however many it has. `initial`
	 * before any axis asked.
	 */
	of(specifier: string, min: number, max: number, count: number | null, initial = 5): T {
		const kept = this.#kept.get(specifier);
		const n = count ?? kept?.count ?? initial;
		if (kept && kept.min === min && kept.max === max && kept.count === n) return kept.result;
		const result = this.#work(specifier, min, max, n);
		if (kept) {
			kept.min = min;
			kept.max = max;
			kept.count = n;
			kept.result = result;
		} else this.#kept.set(specifier, { min, max, count: n, result });
		return result;
	}

	/** The same view shows other ticks: a time axis's origin moved. The counts stay. */
	invalidate(): void {
		for (const kept of this.#kept.values()) kept.min = NaN;
	}
}
