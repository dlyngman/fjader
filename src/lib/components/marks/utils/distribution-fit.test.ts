import { describe, it, expect } from 'vitest';
import { avg, count, sum } from '@uwdata/mosaic-sql';
import { bin } from '$lib/sql/bin';
import { kde } from '$lib/transforms/kde';
import { distributionFit } from './distribution-fit';

const ALL = [undefined, true, false, 'x', 'y'] as const;
const axes = (fits: ({ axis: string } | null)[]) => fits.map((f) => f?.axis ?? null);

describe('distributionFit: the axis a mark fits', () => {
	it('a histogram over bins that follow the view (RectYMark): y by default', () => {
		const select = { x1: bin('v'), x2: bin('v'), y2: count() };
		expect(axes(ALL.map((fd) => distributionFit(fd, select, [], 'y')))).toEqual([
			'y',
			'y',
			null,
			'x',
			'y'
		]);
	});

	it('a horizontal histogram (RectXMark, bins on y): x, by default and for true', () => {
		const select = { y1: bin('v'), y2: bin('v'), x2: sum('w') };
		expect(axes(ALL.map((fd) => distributionFit(fd, select, [], 'y')))).toEqual([
			'x',
			'x',
			null,
			'x',
			'y'
		]);
	});

	it('a line or dots of counts over such bins: y by default too', () => {
		expect(distributionFit(undefined, { x: bin('v'), y: count() }, [], 'y')).toEqual({
			axis: 'y',
			mode: 'settle'
		});
	});

	it('fixed bins, or an average: no default; true fits the value axis', () => {
		const fixed = { x1: bin('v', { step: 5 }), y2: count() };
		const mean = { x1: bin('v'), y2: avg('w') };
		const horizontal = { y1: bin('v', { step: 5 }), x2: count() };
		for (const select of [fixed, mean]) {
			expect(axes(ALL.map((fd) => distributionFit(fd, select, [], 'y')))).toEqual([
				null,
				'y',
				null,
				'x',
				'y'
			]);
		}
		expect(distributionFit(true, horizontal, [], 'y')?.axis).toBe('x');
	});

	it('a kde(): fitted by default for stat count, not for a density or a rate', () => {
		const select = { x: bin('v'), y: count() };
		expect(distributionFit(undefined, select, [kde({ stat: 'count' })], 'y')?.axis).toBe('y');
		expect(distributionFit(undefined, select, [kde()], 'y')).toBeNull();
		expect(distributionFit(undefined, select, [kde({ stat: 'rate' })], 'y')).toBeNull();
	});

	it('no bins: the mark’s default axis for true, no default', () => {
		expect(distributionFit(undefined, { x: 'a', y: 'b' }, [], 'y')).toBeNull();
		expect(distributionFit(true, { x: 'a', y: 'b' }, [], 'x')?.axis).toBe('x');
	});

	it('settles by default; a mode keeps the value axis', () => {
		const select = { y1: bin('v'), x2: count() };
		expect(distributionFit(undefined, select, [], 'y')).toEqual({ axis: 'x', mode: 'settle' });
		expect(distributionFit('live', select, [], 'y')).toEqual({ axis: 'x', mode: 'live' });
		expect(distributionFit({ mode: 'live' }, { x1: bin('v'), y2: count() }, [], 'y')).toEqual({
			axis: 'y',
			mode: 'live'
		});
	});
});
