import { describe, expect, it } from 'vitest';
import { awaitsMask, drawsColumns, registrationFor, type DrawnSourceState } from './drawn-source';

/** An eligible mark at rest on its columns: nothing filters it. */
const AT_REST: DrawnSourceState = {
	eligible: true,
	landed: true,
	hasHandle: false,
	hasResult: false,
	shownOnce: true,
	ownFilter: false,
	filtered: false,
	masked: false,
	maskReady: false,
	maskDrawn: false
};
const state = (over: Partial<DrawnSourceState>): DrawnSourceState => ({ ...AT_REST, ...over });

const KEYS = Object.keys(AT_REST) as (keyof DrawnSourceState)[];

/** Every state the lifecycle can be in: the facts that follow from one another hold. */
function* reachable(): Generator<DrawnSourceState> {
	for (let bits = 0; bits < 1 << KEYS.length; bits++) {
		const s = {} as DrawnSourceState;
		KEYS.forEach((key, i) => (s[key] = (bits & (1 << i)) !== 0));
		if (s.hasResult && !s.hasHandle) continue;
		if (s.landed && !s.eligible) continue;
		if (s.masked && !(s.eligible && (s.ownFilter || s.filtered))) continue;
		if (s.maskReady && !s.maskDrawn) continue;
		yield s;
	}
}

describe('registrationFor', () => {
	it('is a result for a mark that is not eligible, whatever else', () => {
		expect(registrationFor(state({ eligible: false, landed: false }))).toBe('result');
	});

	it('is resident at rest, and at load once the columns land', () => {
		expect(registrationFor(AT_REST)).toBe('resident');
		expect(registrationFor(state({ shownOnce: false }))).toBe('resident');
		expect(registrationFor(state({ shownOnce: false, landed: false }))).toBe('keep');
	});

	it('is a result when a clause filters it and no mask can be read', () => {
		expect(registrationFor(state({ filtered: true }))).toBe('result');
		expect(registrationFor(state({ ownFilter: true }))).toBe('result');
	});

	it('stays on its columns under a mask, already drawn, while the bits are computed', () => {
		expect(registrationFor(state({ filtered: true, masked: true }))).toBe('resident');
	});

	it('keeps a result until the mask that replaces it is ready', () => {
		const held = { filtered: true, masked: true, hasHandle: true, hasResult: true };
		// The parked mask's bits are drawn; the new shape's are not there yet.
		expect(registrationFor(state({ ...held, maskDrawn: true }))).toBe('keep');
		expect(registrationFor(state({ ...held, maskDrawn: true, maskReady: true }))).toBe('resident');
	});

	it('keeps a result while the columns land after the last clause clears', () => {
		expect(registrationFor(state({ hasHandle: true, hasResult: true, landed: false }))).toBe(
			'keep'
		);
		expect(registrationFor(state({ hasHandle: true, hasResult: true }))).toBe('resident');
	});

	it('does not first show a mark without its mask', () => {
		const mounted = { filtered: true, masked: true, shownOnce: false };
		expect(registrationFor(state(mounted))).toBe('keep');
		expect(registrationFor(state({ ...mounted, maskDrawn: true, maskReady: true }))).toBe(
			'resident'
		);
	});

	it('never shows a mark with a filter of its own without its mask', () => {
		const own = { ownFilter: true, masked: true };
		expect(registrationFor(state(own))).toBe('keep');
		expect(registrationFor(state({ ...own, maskDrawn: true, maskReady: true }))).toBe('resident');
	});
});

describe('drawsColumns', () => {
	it('draws them at rest and not before they land', () => {
		expect(drawsColumns(AT_REST)).toBe(true);
		expect(drawsColumns(state({ landed: false }))).toBe(false);
		expect(drawsColumns(state({ eligible: false, landed: false }))).toBe(false);
	});

	it('draws them from a clause starting to filter until the first result arrives', () => {
		expect(drawsColumns(state({ filtered: true, hasHandle: true }))).toBe(true);
		expect(drawsColumns(state({ filtered: true, hasHandle: true, hasResult: true }))).toBe(false);
	});

	it('waits for the result of a mark registered from the start', () => {
		expect(drawsColumns(state({ filtered: true, hasHandle: true, shownOnce: false }))).toBe(false);
	});

	it('leaves rows already drawn as they were while a new mask is computed', () => {
		expect(drawsColumns(state({ filtered: true, masked: true }))).toBe(true);
	});

	it('draws no row of a mark with its own filter without a mask, readable or not', () => {
		expect(drawsColumns(state({ ownFilter: true, masked: true }))).toBe(false);
		expect(drawsColumns(state({ ownFilter: true }))).toBe(false);
		expect(drawsColumns(state({ ownFilter: true, masked: true, maskDrawn: true }))).toBe(true);
	});
});

describe('the two questions, over every reachable state', () => {
	it('a mark told to let its result go has columns to draw', () => {
		for (const s of reachable()) {
			if (registrationFor(s) !== 'resident') continue;
			// As the lifecycle leaves it: no registration, and shown.
			const after = { ...s, hasHandle: false, hasResult: false, shownOnce: true };
			expect(drawsColumns(after), JSON.stringify(s)).toBe(true);
			expect(registrationFor(after), JSON.stringify(s)).toBe('resident');
		}
	});

	it('columns are drawn only landed, with no result held, and never for want of a mask', () => {
		for (const s of reachable()) {
			if (!drawsColumns(s)) continue;
			expect(s.eligible && s.landed && !s.hasResult, JSON.stringify(s)).toBe(true);
			expect(awaitsMask(s), JSON.stringify(s)).toBe(false);
		}
	});

	it('a registration kept draws what it drew: nothing is let go or asked for', () => {
		for (const s of reachable()) {
			if (registrationFor(s) !== 'keep') continue;
			expect(s.eligible, JSON.stringify(s)).toBe(true);
		}
	});
});
