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

	it('lets the database choose by the column: inward f32 bounds for a REAL, the plain comparison otherwise', () => {
		// 0.1 is not an f32: the one at least 0.1 is above it, the one at most 0.7 below.
		expect(sql(0.1, 0.7)).toBe(
			`CASE WHEN typeof("v") = 'FLOAT' ` +
				`THEN "v" BETWEEN CAST('0.10000000149011612' AS REAL) AND CAST('0.699999988079071' AS REAL) ` +
				`ELSE ("v" BETWEEN 0.1 AND 0.7) END`
		);
		expect(0.10000000149011612).toBeGreaterThan(0.1);
		expect(0.699999988079071).toBeLessThan(0.7);
	});

	it('keeps a bound that is already an f32, as an exact constant', () => {
		expect(sql(100, 0.25)).toContain(`BETWEEN CAST('100' AS REAL) AND CAST('0.25' AS REAL)`);
	});

	it("rounds a time axis's bounds inwards with no CASE: its offsets are REAL by construction", () => {
		const offsets = buildColumnRef('ts', { originSeconds: 1000 })!;
		expect(String(intervalPredicate(offsets, 0.1, 0.7))).toBe(
			`CAST((epoch("ts") - 1000) AS REAL) BETWEEN CAST('0.10000000149011612' AS REAL) AND CAST('0.699999988079071' AS REAL)`
		);
	});

	it('is the plain comparison for a bound that is not a number', () => {
		expect(sql(-Infinity, 1)).not.toContain('CASE');
	});
});
