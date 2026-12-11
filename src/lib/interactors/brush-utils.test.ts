import { describe, it, expect, vi } from 'vitest';
import { column } from '@uwdata/mosaic-sql';
import {
	brushHandleAt,
	buildColumnRef,
	createPanModeHandlers,
	intervalPredicate
} from './brush-utils';

const key = (code: string) => ({ code }) as KeyboardEvent;

describe('createPanModeHandlers', () => {
	function setup() {
		const state = { active: false };
		const reroutePress = vi.fn();
		const handlers = createPanModeHandlers((active) => {
			state.active = active;
		}, reroutePress);
		return { state, reroutePress, ...handlers };
	}

	it('is active while Space is held', () => {
		const { state, handleKeyDown, handleKeyUp } = setup();
		handleKeyDown(key('Space'));
		expect(state.active).toBe(true);
		handleKeyUp(key('Space'));
		expect(state.active).toBe(false);
	});

	it('ignores other keys', () => {
		const { state, reroutePress, handleKeyDown, handleKeyUp } = setup();
		handleKeyDown(key('KeyA'));
		handleKeyUp(key('KeyA'));
		expect(state.active).toBe(false);
		expect(reroutePress).not.toHaveBeenCalled();
	});

	it('re-routes the press when Space goes down and when it comes up', () => {
		const { reroutePress, handleKeyDown, handleKeyUp } = setup();
		handleKeyDown(key('Space'));
		expect(reroutePress).toHaveBeenCalledTimes(1);
		handleKeyUp(key('Space'));
		expect(reroutePress).toHaveBeenCalledTimes(2);
	});

	it('does not re-route on key repeats while Space is held', () => {
		const { reroutePress, handleKeyDown } = setup();
		handleKeyDown(key('Space'));
		handleKeyDown(key('Space'));
		handleKeyDown(key('Space'));
		expect(reroutePress).toHaveBeenCalledTimes(1);
	});

	it('ends pan mode and re-routes when the window loses focus with Space down', () => {
		const { state, reroutePress, handleKeyDown, handleBlur } = setup();
		handleKeyDown(key('Space'));
		handleBlur();
		expect(state.active).toBe(false);
		expect(reroutePress).toHaveBeenCalledTimes(2);
	});

	it('does nothing on blur when Space is up', () => {
		const { reroutePress, handleBlur } = setup();
		handleBlur();
		expect(reroutePress).not.toHaveBeenCalled();
	});
});

/** A minimal element: attributes, and a parent for closest('[attr]'). */
interface FakeElement {
	getAttribute(name: string): string | null;
	closest(selector: string): FakeElement | null;
	parent: FakeElement | null;
}

function fake(attrs: Record<string, string>, parent: FakeElement | null = null): FakeElement {
	const self: FakeElement = {
		getAttribute: (name) => attrs[name] ?? null,
		closest(selector) {
			const name = selector.slice(1, -1);
			for (let e: FakeElement | null = self; e; e = e.parent) {
				if (e.getAttribute(name) != null) return e;
			}
			return null;
		},
		parent
	};
	return self;
}

const el = (attrs: Record<string, string>, parent: FakeElement | null = null) =>
	fake(attrs, parent) as unknown as Element;

describe('brushHandleAt', () => {
	it('reads the handle a press is on', () => {
		const overlay = fake({});
		expect(brushHandleAt(el({ 'data-brush-handle': 'move' }, overlay))).toEqual({
			handle: 'move',
			owner: null
		});
		expect(brushHandleAt(el({ 'data-brush-handle': 'ne' }, overlay))?.handle).toBe('ne');
	});

	it("reads the overlay's owner, for charts with several brushes", () => {
		const overlay = fake({ 'data-brush-owner': 'bill_length' });
		expect(brushHandleAt(el({ 'data-brush-handle': 'top' }, overlay))).toEqual({
			handle: 'top',
			owner: 'bill_length'
		});
	});

	it('is null off the brush', () => {
		expect(brushHandleAt(el({}))).toBeNull();
		expect(brushHandleAt(null)).toBeNull();
	});
});

describe('intervalPredicate', () => {
	const sql = (min: number, max: number) => String(intervalPredicate(column('v'), min, max));
	const REAL = (lo: string, hi: string) =>
		`WHEN typeof("v") = 'FLOAT' THEN "v" BETWEEN CAST('${lo}' AS REAL) AND CAST('${hi}' AS REAL)`;
	const SIGNED = `'TINYINT', 'SMALLINT', 'INTEGER', 'BIGINT', 'HUGEINT'`;
	const UNSIGNED = `'UTINYINT', 'USMALLINT', 'UINTEGER', 'UBIGINT', 'UHUGEINT'`;

	it('lets the database choose by the column: bounds at its type, rounded inwards', () => {
		// 12.37 and 40.9 are not f32 values: the f32 at least 12.37 is above it,
		// the one at most 40.9 below. The integers inside are 13 to 40.
		expect(sql(12.37, 40.9)).toBe(
			`CASE ${REAL('12.370000839233398', '40.89999771118164')} ` +
				`WHEN typeof("v") IN (${SIGNED}, ${UNSIGNED}) THEN "v" BETWEEN 13 AND 40 ` +
				`ELSE ("v" BETWEEN 12.37 AND 40.9) END`
		);
		expect(12.370000839233398).toBeGreaterThan(12.37);
		expect(40.89999771118164).toBeLessThan(40.9);
	});

	it('keeps a bound that is already an f32 or an integer', () => {
		expect(sql(100, 200.25)).toContain(`BETWEEN CAST('100' AS REAL) AND CAST('200.25' AS REAL)`);
		expect(sql(100, 200.25)).toContain(`THEN "v" BETWEEN 100 AND 200 ELSE`);
	});

	it('gives an unsigned column a lower bound of 0, where a signed one goes below', () => {
		// A negative literal makes DuckDB widen an unsigned column per row, and a
		// UHUGEINT past 2^63 fails to convert.
		expect(sql(-5.5, 40.9)).toBe(
			`CASE ${REAL('-5.5', '40.89999771118164')} ` +
				`WHEN typeof("v") IN (${SIGNED}) THEN "v" BETWEEN -5 AND 40 ` +
				`WHEN typeof("v") IN (${UNSIGNED}) THEN "v" BETWEEN 0 AND 40 ` +
				`ELSE ("v" BETWEEN -5.5 AND 40.9) END`
		);
		// Wholly below zero: no unsigned value at all.
		expect(sql(-9.5, -2.5)).toContain(`IN (${UNSIGNED}) THEN "v" BETWEEN 1 AND 0 ELSE`);
		expect(sql(-9.5, -2.5)).toContain(`IN (${SIGNED}) THEN "v" BETWEEN -9 AND -3 WHEN`);
	});

	it('rounds a bound just below zero to 0, not to "-0"', () => {
		expect(sql(-0.5, 3.2)).toContain(`IN (${SIGNED}, ${UNSIGNED}) THEN "v" BETWEEN 0 AND 3 ELSE`);
	});

	it('holds no integer when none lies between the bounds', () => {
		expect(sql(0.2, 0.8)).toContain(`THEN "v" BETWEEN 1 AND 0 ELSE`);
	});

	it('writes an interval with no integer the same below zero: never a negative literal for an unsigned column', () => {
		// ceil(-0.5) is -0, which is not below zero; floor(-0.2) is -1.
		const text = sql(-0.5, -0.2);
		expect(text).toContain(`IN (${SIGNED}, ${UNSIGNED}) THEN "v" BETWEEN 1 AND 0 ELSE`);
		expect(text).not.toMatch(/THEN "v" BETWEEN -?\d+ AND -\d/);
	});

	it('leaves integers to the plain comparison past 1e21, where a number prints with an exponent', () => {
		const text = sql(-1e30, 2.5e22);
		expect(text).not.toContain('TINYINT');
		expect(text).toMatch(
			/^CASE WHEN typeof\("v"\) = 'FLOAT' THEN .* ELSE \("v" BETWEEN -1e\+?30 AND 2\.5e\+?22\) END$/
		);
		// Just under it, an integer literal with every digit.
		expect(sql(0, 1e20)).toContain('BETWEEN 0 AND 100000000000000000000 ELSE');
	});

	it('asks a time axis’s range of the column itself, in whole microseconds rounded inwards', () => {
		const offsets = buildColumnRef('ts', { originSeconds: 1000 })!;
		// What a preagg table's brush dimension bins: the offset, exactly.
		expect(String(offsets)).toBe(`CAST(epoch_us("ts") - 1000000000 AS DOUBLE) / 1000000`);
		expect(String(intervalPredicate(offsets, 0.1, 0.7))).toBe(
			`CASE WHEN typeof("ts") = 'TIMESTAMP WITH TIME ZONE' THEN epoch_us("ts") BETWEEN 1000100000 AND 1000700000 ELSE "ts" BETWEEN make_timestamp(1000100000) AND make_timestamp(1000700000) END`
		);
		// Inwards: a bound between two microseconds takes the one inside.
		expect(String(intervalPredicate(offsets, 0.1000004, 0.6999996))).toContain(
			'make_timestamp(1000100001) AND make_timestamp(1000699999)'
		);
		// A bound that IS a microsecond keeps its row, whatever the product rounds to.
		expect(String(intervalPredicate(offsets, 12.37, 12.38))).toContain(
			'make_timestamp(1012370000) AND make_timestamp(1012380000)'
		);
	});

	it('asks a range centuries from the origin too, past what a double holds to the microsecond', () => {
		// Past 2^53 µs (about 285 years) a double holds no odd integer: stepping
		// to the microsecond inside never ended. Data from 1700 brushed in 2020.
		const offsets = buildColumnRef('ts', { originSeconds: 0 })!;
		const year = 365 * 86400;
		const far = String(intervalPredicate(offsets, 320 * year + 0.25, 320 * year + 3600.75));
		expect(far).toContain(
			`make_timestamp(${Math.ceil((320 * year + 0.25) * 1e6)}) AND make_timestamp(${Math.floor((320 * year + 3600.75) * 1e6)})`
		);
		// Either side of the limit, and on it.
		const limit = Number.MAX_SAFE_INTEGER / 1e6;
		for (const s of [limit - 1, limit - 1e-6, limit, limit + 1e-6, limit + 1]) {
			expect(String(intervalPredicate(offsets, s, s + 10))).toContain('make_timestamp(');
		}
		// Below the limit the steps still run: a bound a double holds there
		// exactly is its own microsecond.
		expect(String(intervalPredicate(offsets, 280 * year + 0.5, 280 * year + 1.5))).toContain(
			`make_timestamp(${280 * year * 1e6 + 500000}) AND make_timestamp(${280 * year * 1e6 + 1500000})`
		);
	});

	it('is the plain comparison for a bound that is not a number', () => {
		expect(sql(-Infinity, 1)).not.toContain('CASE');
	});
});
