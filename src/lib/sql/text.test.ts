import { describe, it, expect } from 'vitest';
import { dimMatch, ident, str } from './text';

describe('SQL text', () => {
	it('quotes an identifier, doubling a double quote and keeping a dotted name one name', () => {
		expect(ident('fare')).toBe('"fare"');
		expect(ident('a"b')).toBe('"a""b"');
		expect(ident('flights.fare')).toBe('"flights.fare"');
	});

	it('quotes a string literal, doubling a single quote', () => {
		expect(str('JFK')).toBe("'JFK'");
		expect(str("O'Hare")).toBe("'O''Hare'");
	});

	it("joins a key to a dim's value, NULL included, and none of its synthetic rows", () => {
		expect(dimMatch('t."carrier"', 'd')).toBe(
			't."carrier" IS NOT DISTINCT FROM d.value AND d.label IS NULL'
		);
	});
});
