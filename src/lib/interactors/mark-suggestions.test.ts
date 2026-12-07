import { describe, it, expect } from 'vitest';
import {
	boundSuggestion,
	formatRows,
	markSuggestions,
	type SuggestionContext
} from './mark-suggestions';
import type { MarkSpec } from '$lib/spec/types';

const HEATMAP: MarkSpec = {
	mark: 'rect',
	table: 'points',
	x: { bin: 'x', steps: 28 },
	y: { bin: 'y' },
	fill: { aggregate: 'count' },
	scheme: 'blues',
	selection: 'brush',
	selectionResponse: 'filter',
	tooltip: true
};

const SCATTER: MarkSpec = { mark: 'dot', table: 'points', x: 'x', y: 'y', tooltip: true };

const FITS = { binnedFillInView: 5_000, tableRows: 50_000, maxResidentRows: 33_554_432 };

function ctx(over: Partial<SuggestionContext>): SuggestionContext {
	return {
		spec: HEATMAP,
		facts: FITS,
		scaleTypes: { x: 'linear', y: 'linear' },
		replacedMarkType: null,
		...over
	};
}

describe('boundSuggestion', () => {
	it('offers a heatmap past its finest bins as the scatter of its rows, carrying data, selection and tooltip', () => {
		const s = boundSuggestion(ctx({}), 'bin.multiplier', 'max');
		expect(s?.label).toBe('Switch to dots · 5k rows');
		expect(s?.hint).toBe('dots, 5k rows');
		expect(s?.action).toEqual({
			kind: 'replace',
			spec: {
				mark: 'dot',
				table: 'points',
				x: 'x',
				y: 'y',
				r: 2,
				opacity: 0.2,
				selection: 'brush',
				selectionResponse: 'filter',
				tooltip: true
			}
		});
	});

	it('reads a count fill as a component exports it, count(), as well as a spec writes it', () => {
		const component: MarkSpec = { ...HEATMAP, fill: 'count()' };
		expect(boundSuggestion(ctx({ spec: component }), 'bin.multiplier', 'max')?.hint).toBe(
			'dots, 5k rows'
		);
	});

	it('offers nothing at the coarsest bound, or for another param', () => {
		expect(boundSuggestion(ctx({}), 'bin.multiplier', 'min')).toBeNull();
		expect(boundSuggestion(ctx({}), 'topN.n', 'max')).toBeNull();
		expect(boundSuggestion(ctx({}), 'bin.multiplier', null)).toBeNull();
	});

	it('offers dots however many rows are in view, saying how many', () => {
		const at = (binnedFillInView: number) =>
			boundSuggestion(ctx({ facts: { ...FITS, binnedFillInView } }), 'bin.multiplier', 'max')?.hint;
		expect(at(850)).toBe('dots, 850 rows');
		expect(at(48_200)).toBe('dots, 48k rows');
		expect(at(1_234_567)).toBe('dots, 1.2M rows');
	});

	it('offers no dots for a table the device cannot hold as resident columns', () => {
		const facts = { ...FITS, tableRows: 40_000_000, maxResidentRows: 33_554_432 };
		expect(boundSuggestion(ctx({ facts }), 'bin.multiplier', 'max')).toBeNull();
	});

	it('colours the dots of an aggregate of a field by that field, saying the table rows', () => {
		const avg: MarkSpec = { ...HEATMAP, fill: 'avg(v)' };
		const s = boundSuggestion(ctx({ spec: avg }), 'bin.multiplier', 'max');
		expect(s?.hint).toBe('dots, 50k rows in all');
		expect(s?.action.kind === 'replace' && s.action.spec).toMatchObject({
			mark: 'dot',
			fill: 'v',
			scheme: 'blues'
		});
	});

	it('reads the field of an aggregate as written, a hyphenated name too', () => {
		const avg: MarkSpec = { ...HEATMAP, fill: 'avg(dep-delay)' };
		const s = boundSuggestion(ctx({ spec: avg }), 'bin.multiplier', 'max');
		expect(s?.action.kind === 'replace' && s.action.spec).toMatchObject({ fill: 'dep-delay' });
	});

	it('offers no dots for rects binned on one axis, or with a fill that is no aggregate', () => {
		const oneAxis: MarkSpec = { ...HEATMAP, y: 'y' };
		const column: MarkSpec = { ...HEATMAP, fill: 'density' };
		expect(boundSuggestion(ctx({ spec: oneAxis }), 'bin.multiplier', 'max')).toBeNull();
		expect(boundSuggestion(ctx({ spec: column }), 'bin.multiplier', 'max')).toBeNull();
	});

	it('restores the scatter a heatmap replaced instead of adding another', () => {
		const s = boundSuggestion(ctx({ replacedMarkType: 'dot' }), 'bin.multiplier', 'max');
		expect(s?.label).toBe('Restore dots · 5k rows');
		expect(s?.action).toEqual({ kind: 'restore' });
	});
});

describe('markSuggestions', () => {
	it('offers a scatter of two continuous columns as a 2D heatmap of counts, ungated', () => {
		const [s, ...rest] = markSuggestions(ctx({ spec: SCATTER, facts: null }));
		expect(rest).toEqual([]);
		expect(s.label).toBe('Switch to binned rects');
		expect(s.action).toEqual({
			kind: 'replace',
			spec: {
				mark: 'rect',
				table: 'points',
				x: { bin: 'x' },
				y: { bin: 'y' },
				fill: { aggregate: 'count' },
				tooltip: true
			}
		});
	});

	it('restores the heatmap a scatter replaced, while it is still hidden', () => {
		const [s] = markSuggestions(ctx({ spec: SCATTER, replacedMarkType: 'rect' }));
		expect(s.label).toBe('Restore binned rects');
		expect(s.action).toEqual({ kind: 'restore' });
	});

	it('offers no heatmap for a scatter on a band axis', () => {
		expect(markSuggestions(ctx({ spec: SCATTER, scaleTypes: { x: 'band', y: 'linear' } }))).toEqual(
			[]
		);
	});

	it('offers binned rects their dots under the same gate as at the bound', () => {
		expect(markSuggestions(ctx({})).map((s) => s.label)).toEqual(['Switch to dots · 5k rows']);
		expect(markSuggestions(ctx({ facts: { ...FITS, tableRows: null } }))).toEqual([]);
	});
});

describe('the way back from dots', () => {
	it('pushing dots past opaque offers the binned rects they replaced', () => {
		const s = boundSuggestion(ctx({ spec: SCATTER, replacedMarkType: 'rect' }), 'opacity', 'max');
		expect(s?.label).toBe('Restore binned rects');
		expect(s?.hint).toBe('binned rects');
		expect(s?.action).toEqual({ kind: 'restore' });
	});

	it('bins dots that replaced nothing; offers nothing at their faintest', () => {
		expect(boundSuggestion(ctx({ spec: SCATTER }), 'opacity', 'max')?.label).toBe(
			'Switch to binned rects'
		);
		expect(boundSuggestion(ctx({ spec: SCATTER }), 'opacity', 'min')).toBeNull();
		expect(boundSuggestion(ctx({}), 'opacity', 'max')).toBeNull();
	});
});

describe('formatRows', () => {
	it('says rows short', () => {
		expect(
			[0, 999, 1000, 4849, 9950, 10_400, 999_499, 999_600, 25_600_000].map(formatRows)
		).toEqual(['0', '999', '1k', '4.8k', '10k', '10k', '999k', '1M', '26M']);
	});
});
