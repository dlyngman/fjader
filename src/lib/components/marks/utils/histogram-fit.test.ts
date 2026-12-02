import { describe, it, expect } from 'vitest';
import { histogramFit } from './histogram-fit';

const ALL = [undefined, true, false, 'x', 'y'] as const;
const axes = (fits: ({ axis: string } | null)[]) => fits.map((f) => f?.axis ?? null);

describe('the axis a Rect mark fits', () => {
	it('vertical histogram (RectYMark, bins on x): the count axis is y', () => {
		expect(axes(ALL.map((fd) => histogramFit(fd, true, 'y')))).toEqual(['y', 'y', null, 'x', 'y']);
	});

	it('horizontal histogram (RectXMark, bins on y): the count axis is x', () => {
		expect(axes(ALL.map((fd) => histogramFit(fd, true, 'x')))).toEqual(['x', 'x', null, 'x', 'y']);
	});

	it('not a histogram: no default; true means y, as before', () => {
		for (const countAxis of ['x', 'y'] as const) {
			expect(axes(ALL.map((fd) => histogramFit(fd, false, countAxis)))).toEqual([
				null,
				'y',
				null,
				'x',
				'y'
			]);
		}
	});

	it('settles by default; a mode keeps the count axis', () => {
		expect(histogramFit(undefined, true, 'x')).toEqual({ axis: 'x', mode: 'settle' });
		expect(histogramFit('live', true, 'x')).toEqual({ axis: 'x', mode: 'live' });
		expect(histogramFit({ mode: 'live' }, true, 'y')).toEqual({ axis: 'y', mode: 'live' });
	});
});
