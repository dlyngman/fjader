import { describe, it, expect } from 'vitest';
import { layerSamples, msaaPreference } from './layer-msaa';

/**
 * Which layers want multisampling: by the mark types renderers register with.
 */
describe('msaaPreference', () => {
	it.each(['dots', 'dots-faceted'])('%s avoids it: a dot antialiases itself', (type) => {
		expect(msaaPreference(type)).toBe('avoid');
	});

	it.each([
		'lines',
		'lines-faceted',
		'lines-monotone',
		'areas',
		'areas-step-faceted',
		'parallel-lines',
		'parallel-lines-monotone',
		'rects',
		'rects-faceted',
		'rects-seams-x'
	])('%s requires it: its edges have nothing else', (type) => {
		expect(msaaPreference(type)).toBe('require');
	});

	it.each([
		'grid-line-x',
		'grid-line-y',
		'axis-x',
		'axis-y',
		'axis-parallel',
		'plot-border',
		'texts',
		'texts-faceted',
		'labels-box',
		'labels-box-faceted',
		'ruleX',
		'ruleX-extent-faceted',
		'ruleY'
	])('%s is drawn either way', (type) => {
		expect(msaaPreference(type)).toBe('any');
	});

	it('a mark type it does not know requires it, as every layer did', () => {
		expect(msaaPreference('something-new')).toBe('require');
	});
});

describe('layerSamples', () => {
	const A = 'avoid';
	const R = 'require';
	const N = 'any';

	it('a scatter and its guides have no multisampling at all', () => {
		expect(layerSamples([N, N, A, N], 4)).toEqual([1, 1, 1, 1]);
	});

	it('a chart with no layer that avoids it is multisampled whole, as before', () => {
		expect(layerSamples([N, R, R, N], 4)).toEqual([4, 4, 4, 4]);
	});

	it('guides alone are drawn without it', () => {
		expect(layerSamples([N, N], 4)).toEqual([1, 1]);
		expect(layerSamples([], 4)).toEqual([]);
	});

	it('cuts only where avoid meets require, in either order', () => {
		// A grid, an area, dots, a line, an axis.
		expect(layerSamples([N, R, A, R, N], 4)).toEqual([4, 4, 1, 4, 4]);
		// Dots under a line: guides before them ride with the dots.
		expect(layerSamples([N, A, R], 4)).toEqual([1, 1, 4]);
		// A line under dots.
		expect(layerSamples([R, A], 4)).toEqual([4, 1]);
	});

	it('a guide between two runs rides with the one that is open', () => {
		expect(layerSamples([A, N, R, N, A, N], 4)).toEqual([1, 1, 4, 4, 1, 1]);
	});

	it('never splits for a guide: dots and guides in any order are one run', () => {
		expect(layerSamples([A, N, A, N, N, A], 4)).toEqual([1, 1, 1, 1, 1, 1]);
	});

	it('with a coordinator that does not multisample, everything is 1', () => {
		expect(layerSamples([N, R, A, R], 1)).toEqual([1, 1, 1, 1]);
	});
});
