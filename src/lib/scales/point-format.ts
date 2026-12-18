import { format } from 'd3-format';

/**
 * A d3 number specifier compiled once and kept: a tooltip or a margin label
 * formats a value on every hover, and parsing the specifier each time would
 * make a closure a move. Few specifiers exist on a page.
 */
const compiled = new Map<string, (value: number) => string>();

export function pointFormat(specifier: string): (value: number) => string {
	let fn = compiled.get(specifier);
	if (!fn) compiled.set(specifier, (fn = format(specifier)));
	return fn;
}
