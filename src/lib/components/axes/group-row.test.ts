import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	fitLabels,
	groupToName as named,
	nameRoom,
	titleWithGroup,
	type BandGroup
} from './group-row';

const group = (key: string | null, over: Partial<BandGroup> = {}): BandGroup => ({
	axis: 'x',
	key,
	field: key,
	drawn: true,
	scale: null,
	ids: null,
	...over
});
const groupToName = (
	c: Parameters<typeof named>[0],
	axis: 'x' | 'y',
	rows: 1 | 2 | undefined,
	faceted = false
) => named(c, axis, rows, faceted);
type Entry = { hidden?: boolean; fill?: unknown; stroke?: unknown };
const chart = (groups: BandGroup[], entries: Entry[] = []) => ({
	groups,
	entries: new Map(entries.map((e, i) => [String(i), e]))
});

describe('the group an axis names', () => {
	let warn: ReturnType<typeof vi.spyOn>;
	beforeEach(() => {
		warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
	});
	afterEach(() => warn.mockRestore());

	it('is the marks’ field, where they are coloured by another', () => {
		const c = chart([group('sex'), group('sex')], [{ fill: 'species' }]);
		expect(groupToName(c, 'x', undefined)?.key).toBe('sex');
		expect(groupToName(c, 'y', undefined)).toBeNull();
	});

	it('is none where any visible mark is coloured by it, not only the grouped one', () => {
		const median = { stroke: '#111' };
		expect(
			groupToName(chart([group('sex')], [median, { fill: 'sex' }]), 'x', undefined)
		).toBeNull();
		expect(
			groupToName(chart([group('sex')], [{ stroke: { field: 'sex' } }]), 'x', undefined)
		).toBeNull();
		expect(
			groupToName(chart([group('sex')], [median, { fill: 'sex', hidden: true }]), 'x', undefined)
				?.key
		).toBe('sex');
	});

	it('is as `rows` says: 1 never, 2 whatever the colours', () => {
		const c = chart([group('sex')], [{ fill: 'sex' }]);
		expect(groupToName(c, 'x', 2)?.key).toBe('sex');
		expect(groupToName(chart([group('sex')]), 'x', 1)).toBeNull();
		expect(groupToName(chart([group(null)]), 'x', 2)).toBeNull();
	});

	it('is none, and said once, where marks group by different fields', () => {
		const c = chart([group('sex'), group('island')]);
		expect(groupToName(c, 'x', undefined)).toBeNull();
		expect(groupToName(c, 'x', undefined)).toBeNull();
		expect(warn).toHaveBeenCalledTimes(1);
	});

	it('is none, and said once, where marks stand its groups in different places', () => {
		// Boxes that keep a place for NULL, and a split violin that leaves it out.
		const boxes = group('sex', { ids: [0, 1, 2] });
		const split = group('sex', { ids: [0, 1] });
		const c = chart([boxes, split]);
		expect(groupToName(c, 'x', undefined)).toBeNull();
		expect(groupToName(c, 'x', undefined)).toBeNull();
		expect(warn).toHaveBeenCalledTimes(1);
		const alike = chart([group('sex'), split, group('sex', { ids: [0, 1] })]);
		// The one whose places are known already.
		expect(groupToName(alike, 'x', undefined)).toBe(split);
	});

	it('is asked for on the left of a facet grid, and not under it', () => {
		const left = chart([group('sex', { axis: 'y' })]);
		expect(groupToName(left, 'y', undefined, true)).toBeNull();
		expect(groupToName(left, 'y', 2, true)?.key).toBe('sex');
		expect(groupToName(left, 'y', undefined, false)?.key).toBe('sex');
		expect(groupToName(chart([group('sex')]), 'x', undefined, true)?.key).toBe('sex');
	});

	it('leaves out marks that are not drawn', () => {
		const c = chart([group('sex'), group('island', { drawn: false })]);
		expect(groupToName(c, 'x', undefined)?.key).toBe('sex');
		expect(warn).not.toHaveBeenCalled();
	});
});

describe('the group names under a bottom axis', () => {
	/** 6 px a character; a label has its step less 4 px. */
	const fit = (labels: string[], step: number) =>
		fitLabels(labels, nameRoom('x', step), (t) => t.length * 6);

	it('are whole where they fit', () => {
		expect(fit(['Female', 'Male'], 40)).toEqual(['Female', 'Male']);
	});

	it('are shortened where they are too long, each on its own', () => {
		expect(fit(['Female', 'Male'], 34)).toEqual(['Fema…', 'Male']);
	});

	it('are none, not some, where one would keep too little', () => {
		expect(fit(['Female', 'Male'], 24)).toBeNull();
	});

	it('are none where two would read alike', () => {
		expect(fit(['Group A', 'Group B'], 40)).toBeNull();
	});
});

describe('the group names beside a left axis', () => {
	/** 6 px a character, in a column of 40 px. */
	const fit = (labels: string[], step: number) =>
		fitLabels(labels, nameRoom('y', step), (t) => t.length * 6);

	it('have the whole column each, however far apart they are', () => {
		expect(fit(['Female'], 12)).toEqual(['Female']);
		expect(fit(['Chinstrap', 'Gentoo'], 90)).toEqual(['Chins…', 'Gentoo']);
	});

	it('have the same room at every height that holds a line', () => {
		expect(nameRoom('y', 12)).toBe(nameRoom('y', 90));
	});

	it('are none where they would overlap, or read alike', () => {
		expect(fit(['Female', 'Male'], 11)).toBeNull();
		expect(fit(['Group A', 'Group B'], 90)).toBeNull();
	});
});

describe('the title of an axis that names groups', () => {
	it('names both, unless its author wrote one', () => {
		expect(titleWithGroup('island', false, 'sex')).toBe('island, sex');
		expect(titleWithGroup('Island', true, 'sex')).toBe('Island');
		expect(titleWithGroup('', true, 'sex')).toBe('');
	});

	it('is as it was with no group, a group with no name, or no title', () => {
		expect(titleWithGroup('island', false, undefined)).toBe('island');
		expect(titleWithGroup('island', false, null)).toBe('island');
		expect(titleWithGroup(null, false, 'sex')).toBeNull();
	});
});
