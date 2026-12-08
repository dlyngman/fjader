import { describe, it, expect } from 'vitest';
import {
	boundSuggestions,
	describe as describeCloud,
	formatRows,
	LAYER_UNDER_OPACITY,
	markSuggestions,
	modesOf,
	representationName,
	startOpacity,
	type MarkSuggestion,
	type SuggestionContext
} from './mark-suggestions';
import type { MarkSpec } from '$lib/spec/types';
import { OPACITY_MIN } from '$lib/lod/recipe-params';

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

const FITS = {
	binnedFillInView: 5_000,
	tableRows: 50_000,
	maxResidentRows: 33_554_432,
	plotArea: 600 * 400
};

function ctx(over: Partial<SuggestionContext>): SuggestionContext {
	return {
		spec: HEATMAP,
		facts: FITS,
		scaleTypes: { x: 'linear', y: 'linear' },
		replacedMarkType: null,
		layeredOver: false,
		laidOverMarkType: null,
		...over
	};
}

/** Finer past a bound: the first suggestion offered. */
const finer = (c: SuggestionContext): MarkSuggestion | undefined => boundSuggestions(c, true)[0];
const coarser = (c: SuggestionContext): MarkSuggestion | undefined => boundSuggestions(c, false)[0];

describe('the point cloud', () => {
	it('is the same rows whether shown as binned rects or dots', () => {
		const types = { x: 'linear', y: 'linear' };
		expect(describeCloud(HEATMAP, types)).toMatchObject({ table: 'points', x: 'x', y: 'y' });
		expect(describeCloud(SCATTER, types)).toMatchObject({
			table: 'points',
			x: 'x',
			y: 'y',
			measure: null
		});
		expect(representationName(HEATMAP, types)).toBe('binned rects');
		expect(representationName(SCATTER, types)).toBe('dots');
	});

	it('is none for dots on a band axis, rects binned on one axis, or a fill that is no aggregate', () => {
		const types = { x: 'linear', y: 'linear' };
		expect(describeCloud(SCATTER, { x: 'band', y: 'linear' })).toBeNull();
		expect(describeCloud({ ...HEATMAP, y: 'y' }, types)).toBeNull();
		expect(describeCloud({ ...HEATMAP, fill: 'density' }, types)).toBeNull();
	});
});

describe('finer past a bound: binned rects to dots', () => {
	it('replaces with the dots of their rows, carrying data, selection and tooltip', () => {
		const s = finer(ctx({}));
		expect(s?.actions.replace).toEqual({
			kind: 'replace',
			label: 'Switch to dots · 5k rows',
			spec: {
				mark: 'dot',
				table: 'points',
				x: 'x',
				y: 'y',
				// 5k rows of 2 px dots over 600 × 400 px cover 0.26 of it: sparse,
				// so they start at the most opaque they start at.
				opacity: 0.8,
				r: 2,
				selection: 'brush',
				selectionResponse: 'filter',
				tooltip: true
			}
		});
	});

	it('or lays plain dots over them, the rects dimmed: both modes, replace first', () => {
		const avg: MarkSpec = { ...HEATMAP, fill: 'avg(v)' };
		const s = finer(ctx({ spec: avg }))!;
		expect(modesOf(s)).toEqual(['replace', 'layer']);
		const layer = s.actions.layer;
		expect(layer?.kind).toBe('layer');
		if (layer?.kind !== 'layer') return;
		expect(layer.label).toBe('Dots on top · 50k rows in all');
		expect(layer.dim).toBe(LAYER_UNDER_OPACITY);
		// Uncoloured, where replacing colours them by v: no second colour scale.
		expect(layer.spec).not.toHaveProperty('fill');
		expect(s.actions.replace?.kind === 'replace' && s.actions.replace.spec).toMatchObject({
			fill: 'v',
			scheme: 'blues'
		});
	});

	it('reads a count as a component exports it, and a field as written', () => {
		expect(finer(ctx({ spec: { ...HEATMAP, fill: 'count()' } }))?.actions.replace?.label).toBe(
			'Switch to dots · 5k rows'
		);
		const hyphen = finer(ctx({ spec: { ...HEATMAP, fill: 'avg(dep-delay)' } }));
		expect(
			hyphen?.actions.replace?.kind === 'replace' && hyphen.actions.replace.spec
		).toMatchObject({ fill: 'dep-delay' });
	});

	it('says the rows: in view for a count, else the table’s', () => {
		const at = (binnedFillInView: number | null) =>
			finer(ctx({ facts: { ...FITS, binnedFillInView } }))?.actions.replace?.label;
		expect(at(850)).toBe('Switch to dots · 850 rows');
		expect(at(48_200)).toBe('Switch to dots · 48k rows');
		expect(at(1_234_567)).toBe('Switch to dots · 1.2M rows');
		expect(at(null)).toBe('Switch to dots · 50k rows in all');
	});

	it('offers none for a table the device cannot hold, or one whose rows are not counted', () => {
		expect(finer(ctx({ facts: { ...FITS, tableRows: 40_000_000 } }))).toBeUndefined();
		expect(finer(ctx({ facts: { ...FITS, tableRows: null } }))).toBeUndefined();
		expect(finer(ctx({ facts: { ...FITS, maxResidentRows: null } }))).toBeUndefined();
		expect(finer(ctx({ facts: null }))).toBeUndefined();
	});

	it('offers none over rects that have dots laid over them already', () => {
		expect(boundSuggestions(ctx({ layeredOver: true }), true)).toEqual([]);
	});

	it('restores the dots the rects replaced, in their place only', () => {
		const s = finer(ctx({ replacedMarkType: 'dot' }))!;
		expect(s.actions.replace).toEqual({ kind: 'restore', label: 'Restore dots · 5k rows' });
		expect(modesOf(s)).toEqual(['replace']);
	});

	it('offers nothing finer than dots, nor coarser than binned rects', () => {
		expect(boundSuggestions(ctx({ spec: SCATTER }), true)).toEqual([]);
		expect(boundSuggestions(ctx({}), false)).toEqual([]);
	});
});

describe('coarser past a bound: dots to binned rects', () => {
	it('restores the binned rects the dots replaced', () => {
		const s = coarser(ctx({ spec: SCATTER, replacedMarkType: 'rect' }))!;
		expect(s.actions.replace).toEqual({ kind: 'restore', label: 'Restore binned rects' });
	});

	it('bins dots that replaced nothing to a count; rects are not laid over dots', () => {
		const s = coarser(ctx({ spec: { ...SCATTER, fill: 'cluster' } }))!;
		expect(s.actions.replace).toMatchObject({
			kind: 'replace',
			label: 'Switch to binned rects',
			spec: { mark: 'rect', x: { bin: 'x' }, y: { bin: 'y' }, fill: { aggregate: 'count' } }
		});
		expect(modesOf(s)).toEqual(['replace']);
	});

	it('takes dots laid over rects away, rather than binning them again', () => {
		expect(boundSuggestions(ctx({ spec: SCATTER, laidOverMarkType: 'rect' }), false)).toEqual([
			{
				id: 'remove',
				actions: { replace: { kind: 'remove', label: 'Remove dots' } }
			}
		]);
	});
});

describe('markSuggestions (the palette)', () => {
	it('lists both levels for a mark, and only the removal for a layer', () => {
		expect(markSuggestions(ctx({})).map((s) => s.id)).toEqual(['dots']);
		expect(markSuggestions(ctx({ spec: SCATTER })).map((s) => s.id)).toEqual(['binned-rects']);
		expect(
			markSuggestions(ctx({ spec: SCATTER, laidOverMarkType: 'rect' })).map((s) => s.id)
		).toEqual(['remove']);
	});
});

describe('startOpacity', () => {
	it('aims at an overlap over the plot, within the opacity range', () => {
		const area = 600 * 400;
		expect(startOpacity(5_000, area)).toBe(0.8);
		expect(startOpacity(50_000, area)).toBe(0.19);
		expect(startOpacity(5_000_000, area)).toBe(OPACITY_MIN);
	});

	it('falls back to 0.2 when the rows in view or the plot are not known', () => {
		expect(startOpacity(null, 1000)).toBe(0.2);
		expect(startOpacity(1000, null)).toBe(0.2);
		expect(startOpacity(0, 1000)).toBe(0.2);
	});

	it('starts dots of an aggregate other than a count at 0.2: it counts no rows', () => {
		const s = finer(ctx({ spec: { ...HEATMAP, fill: 'avg(v)' } }));
		expect(s?.actions.replace?.kind === 'replace' && s.actions.replace.spec).toMatchObject({
			opacity: 0.2
		});
	});
});

describe('formatRows', () => {
	it('says rows short', () => {
		expect(
			[0, 999, 1000, 4849, 9950, 10_400, 999_499, 999_600, 25_600_000].map(formatRows)
		).toEqual(['0', '999', '1k', '4.8k', '10k', '10k', '999k', '1M', '26M']);
	});
});
