import { describe, it, expect } from 'vitest';
import { CrossfilterSelection } from '$lib/query-engine/CrossfilterSelection.svelte';
import {
	activityReads,
	connectedActivityWGSL,
	groupActivityWGSL,
	spreadActivityWGSL,
	markActivityWGSL,
	readsFor,
	ruleHasExtent,
	readsForResponse,
	groupIndexForResponse,
	dimsBySelection,
	NO_GROUP,
	rendererForMark
} from './activity-reads';

const ARGS = { color: 'cm, ci, cv', x: 'x', y: 'y', group: 'g' };

describe('activity reads', () => {
	it('reads colour and both band axes for dots, rects and text', () => {
		for (const r of ['dots', 'rects', 'text'] as const) {
			// Text is not grouped: the others read the field their bands are split by.
			const group = r !== 'text';
			expect(activityReads(r)).toEqual({ color: true, x: true, y: true, series: false, group });
		}
	});

	it('reads colour and series for lines and areas, colour only for parallel coordinates', () => {
		for (const r of ['lines', 'areas'] as const) {
			expect(activityReads(r)).toEqual({
				color: true,
				x: false,
				y: false,
				series: true,
				group: false
			});
		}
		expect(activityReads('parallel')).toEqual({
			color: true,
			x: false,
			y: false,
			series: false,
			group: false
		});
	});

	it('reads a rule’s cross axis only when the rule has an extent', () => {
		const rule = (x: boolean, y: boolean) => ({
			color: true,
			x,
			y,
			series: false,
			group: true
		});
		expect(activityReads('rulex')).toEqual(rule(true, false));
		expect(activityReads('rulex', true)).toEqual(rule(true, true));
		expect(activityReads('ruley')).toEqual(rule(false, true));
		expect(activityReads('ruley', true)).toEqual(rule(true, true));
	});

	it('maps every mark type to the renderer that draws it', () => {
		expect(
			[
				'dot',
				'bary',
				'barx',
				'rect',
				'rectx',
				'recty',
				'rulex',
				'ruley',
				'line',
				'areax',
				'areay',
				'parallel',
				'text'
			].map(rendererForMark)
		).toEqual([
			'dots',
			'rects',
			'rects',
			'rects',
			'rects',
			'rects',
			'rulex',
			'ruley',
			'lines',
			'areas',
			'areas',
			'parallel',
			'text'
		]);
		expect(rendererForMark('unknown')).toBeNull();
	});

	it('passes 1.0 for every activity the renderer does not read', () => {
		expect(markActivityWGSL(activityReads('rulex'), ARGS)).toBe(
			'markActivity(markColorActivity(cm, ci, cv, g), bandActivityX(x, g), 1.0)'
		);
		expect(markActivityWGSL(activityReads('ruley'), ARGS)).toBe(
			'markActivity(markColorActivity(cm, ci, cv, g), 1.0, bandActivityY(y, g))'
		);
		expect(markActivityWGSL(activityReads('dots'), ARGS)).toBe(
			'markActivity(markColorActivity(cm, ci, cv, g), bandActivityX(x, g), bandActivityY(y, g))'
		);
	});

	it('a tick reads as a rule with an extent, its band', () => {
		expect(rendererForMark('ticky')).toBe('ruley');
		expect(rendererForMark('tickx')).toBe('rulex');
	});

	it('counts a constant rule end as an extent, as the renderer does', () => {
		// y1={0}, or the y shorthand's 0: a constant, absent from the select.
		expect(ruleHasExtent(0, 'value')).toBe(true);
		expect(ruleHasExtent(undefined, 'value')).toBe(false);
		const keys = { color: null, x: 'cat', y: 'region' };
		expect(readsFor(activityReads('rulex', ruleHasExtent(0, 'value')), keys)).toEqual([
			'cat',
			'region'
		]);
		expect(readsFor(activityReads('rulex', false), keys)).toEqual(['cat']);
	});

	it('reads only fields with an identity key, sorted and once each', () => {
		expect(readsFor(activityReads('dots'), { color: 'b', x: 'a', y: 'b' })).toEqual(['a', 'b']);
		// A scale without identity has no activity block: a selection on it filters.
		expect(readsFor(activityReads('dots'), { color: null, x: null, y: null })).toEqual([]);
		expect(readsFor(activityReads('lines'), { color: 'c', x: 'a', y: 'b' })).toEqual(['c']);
	});

	it('reads a line’s or area’s own by, once when it is also the colour field', () => {
		const keys = { color: 'industry', x: null, y: null, series: 'region' };
		expect(readsFor(activityReads('lines'), keys)).toEqual(['industry', 'region']);
		expect(readsFor(activityReads('areas'), keys)).toEqual(['industry', 'region']);
		expect(readsFor(activityReads('lines'), { ...keys, series: 'industry' })).toEqual(['industry']);
		// Only connected renderers read a series: a dot handed one ignores it.
		expect(readsFor(activityReads('dots'), keys)).toEqual(['industry']);
		expect(readsFor(activityReads('parallel'), keys)).toEqual(['industry']);
	});

	it('builds a connected renderer’s activity: colour, and the least active with series', () => {
		const args = { color: 'cm, ci, cv', group: 'g' };
		expect(connectedActivityWGSL(activityReads('parallel'), args)).toBe(
			'markColorActivity(cm, ci, cv, g)'
		);
		expect(connectedActivityWGSL(activityReads('lines'), { ...args, series: 'sm, si, sv' })).toBe(
			'min(markColorActivity(cm, ci, cv, g), markColorActivity(sm, si, sv, g))'
		);
	});

	it('refuses a renderer that reads a band axis, or a series without its arguments', () => {
		const args = { color: 'cm, ci, cv', group: 'g' };
		expect(() => connectedActivityWGSL(activityReads('dots'), args)).toThrow();
		expect(() => connectedActivityWGSL(activityReads('lines'), args)).toThrow();
	});

	it("'filter' reads nothing and has no group; 'auto' keeps both", () => {
		expect(readsForResponse('filter', ['carrier'])).toEqual([]);
		expect(readsForResponse('auto', ['carrier'])).toEqual(['carrier']);
		expect(readsForResponse(undefined, ['carrier'])).toEqual(['carrier']);
		expect(groupIndexForResponse('filter', 2)).toBe(NO_GROUP);
		expect(groupIndexForResponse(undefined, 2)).toBe(2);
	});

	it("'ignore' never dims: no reads and no group, like 'filter'", () => {
		expect(dimsBySelection(undefined)).toBe(true);
		expect(dimsBySelection('auto')).toBe(true);
		expect(dimsBySelection('filter')).toBe(false);
		expect(dimsBySelection('ignore')).toBe(false);
		expect(readsForResponse('ignore', ['carrier'])).toEqual([]);
		expect(groupIndexForResponse('ignore', 2)).toBe(NO_GROUP);
	});

	it('identityActivity returns fully active for NO_GROUP before reading anything', async () => {
		const { readFileSync } = await import('node:fs');
		const { fileURLToPath } = await import('node:url');
		const wgsl = readFileSync(
			fileURLToPath(new URL('../../gpu/ScaleTemplateSystem.ts', import.meta.url)),
			'utf8'
		);
		const body = /fn identityActivity\([^)]*\)[^{]*\{([\s\S]*?)\n {4}\}/.exec(wgsl)?.[1] ?? '';
		const check = body.indexOf('if (group == ${NO_GROUP}u)');
		const firstRead = body.indexOf('identitySlots[');
		expect(check).toBeGreaterThanOrEqual(0);
		expect(check).toBeLessThan(firstRead);
	});
});

describe('an Other row reads no activity on its own field', () => {
	it('drops the band terms, and colour when colour is the band field', async () => {
		const { otherRowActivityWGSL, activityReads } = await import('./activity-reads');
		const wgsl = otherRowActivityWGSL(activityReads('rects'), {
			color: 'c',
			group: 'g',
			skipColor: 'flag'
		});
		expect(wgsl).not.toMatch(/bandActivity/);
		expect(wgsl).toBe('markActivity(select(markColorActivity(c, g), 1.0, flag), 1.0, 1.0)');
	});

	it('Rects draws an Other row in two parts, mixed in the fragment after an unconditional fwidth', async () => {
		const { readFileSync } = await import('node:fs');
		const { fileURLToPath } = await import('node:url');
		const source = readFileSync(
			fileURLToPath(new URL('./RectsDriver.svelte.ts', import.meta.url)),
			'utf8'
		);
		// The appearance kernel computes both parts into the record.
		expect(source).toContain('var<storage, read> splitValues');
		// Below the split: as any bar. Above it: the other fields' activity and
		// the field's free slot, so it fades in when the selection is cleared.
		expect(source).toContain('let a = alpha * selectionDim(activity)');
		expect(source).toContain(
			'rest = alpha * selectionDim(min(groupActivity, min(otherActivity, free)))'
		);
		expect(source).toContain('records[i].alphaRest = rest');
		expect(source).toContain('bandFreeActivityX(markConstants.groupIndex)');
		const fragment = source.slice(source.indexOf('fn fragmentMain'));
		expect(fragment.indexOf('fwidth(input.along)')).toBeGreaterThan(-1);
		expect(fragment.indexOf('fwidth(input.along)')).toBeLessThan(fragment.indexOf('if ('));
		expect(fragment).toContain('mix(input.alphaRest, input.alpha, below)');
	});
});

describe('a path spread across bands (a violin)', () => {
	const keys = { color: 'sex', x: 'species', y: null, series: 'island' };

	it('dims by its band too, as the boxes and dots over it', () => {
		for (const renderer of ['areas', 'lines'] as const) {
			expect(readsFor(activityReads(renderer, false, 'x'), keys)).toEqual([
				'island',
				'sex',
				'species'
			]);
			// And by its group, on a field of its own.
			const grouped = { ...keys, series: null, group: 'year' };
			expect(readsFor(activityReads(renderer, false, 'x'), grouped)).toContain('year');
			// Any other area or line spans its categories.
			expect(readsFor(activityReads(renderer), keys)).toEqual(['island', 'sex']);
		}
	});

	it('reads the band and the series out of the row’s lane', () => {
		const args = {
			color: 'cm, ci, cv',
			seriesScale: 'sm, si',
			lane: 'v',
			group: 'g',
			split: 'p',
			groupScale: 'gs'
		};
		expect(spreadActivityWGSL(activityReads('areas', false, 'x'), 'x', args)).toBe(
			'min(min(markColorActivity(cm, ci, cv, g), markColorActivity(sm, si, laneSeries(v), g)), ' +
				'min(bandActivityX(laneBand(v), g), markColorActivity(select(0u, 1u, p), gs, laneGroup(v), g)))'
		);
		expect(() => spreadActivityWGSL(activityReads('areas'), 'x', args)).toThrow();
	});
});

describe('a mark grouped by a field it is not coloured by', () => {
	const SPLITS = ['dots', 'rects', 'rulex', 'ruley'] as const;
	/** Black dots or medians, x="species" group="sex". */
	const black = { color: null, x: 'species', y: null, group: 'sex' };
	/** Whether a legend click on `key` filters a mark with these reads. */
	const filtered = (reads: readonly string[], key: string) => {
		const selection = new CrossfilterSelection();
		selection.addRegistration('legend', { chart: null, discrete: true });
		selection.update('legend', {
			predicate: `${key} IN ('a')`,
			value: ['a'],
			categorical: { key, values: new Set(['a']) }
		});
		return selection.predicate({ reads, chart: {} }).length > 0;
	};

	it.each(SPLITS)('%s: a click on the group’s field dims it, as the boxes under it', (renderer) => {
		const reads = readsFor(activityReads(renderer, true), black);
		expect(reads).toEqual(['sex', 'species']);
		expect(filtered(reads, 'sex')).toBe(false);
		// Another field still filters it.
		expect(filtered(reads, 'island')).toBe(true);
	});

	it('reads both its colour and its group, and one field once', () => {
		const reads = activityReads('rects');
		expect(readsFor(reads, { ...black, color: 'island' })).toEqual(['island', 'sex', 'species']);
		expect(readsFor(reads, { ...black, color: 'sex' })).toEqual(['sex', 'species']);
		// Not grouped: a selection on sex filters it, as before.
		expect(filtered(readsFor(reads, { ...black, group: null }), 'sex')).toBe(true);
	});

	it('only a renderer that splits bands reads a group', () => {
		for (const renderer of ['text', 'lines', 'areas', 'parallel'] as const) {
			expect(readsFor(activityReads(renderer), { ...black, x: null })).toEqual([]);
			expect(() =>
				groupActivityWGSL(activityReads(renderer), {
					split: 's',
					scaleIndex: 'i',
					id: 'v',
					group: 'g'
				})
			).toThrow();
		}
	});
});
