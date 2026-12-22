import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fitLabels, groupToName, type BandGroup } from './group-row';

const group = (key: string | null, over: Partial<BandGroup> = {}): BandGroup => ({
	axis: 'x',
	key,
	drawn: true,
	scale: null,
	...over
});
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

	it('leaves out marks that are not drawn', () => {
		const c = chart([group('sex'), group('island', { drawn: false })]);
		expect(groupToName(c, 'x', undefined)?.key).toBe('sex');
		expect(warn).not.toHaveBeenCalled();
	});
});

describe('the labels of the inner row', () => {
	/** 6 px a character; a label has its step less 4 px. */
	const fit = (labels: string[], step: number) => fitLabels(labels, step, (t) => t.length * 6);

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
