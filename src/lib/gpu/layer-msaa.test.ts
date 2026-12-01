import { describe, it, expect } from 'vitest';
import { msaaPreference } from './layer-msaa';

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
