import { describe, expect, it } from 'vitest';
import { avg, count, sql, sum } from '@uwdata/mosaic-sql';
import { bin } from '$lib/sql/bin';
import { kde } from '$lib/transforms/kde';
import {
	distributionAxisOf,
	rebinChangesUnit,
	rebinningAxisOf,
	withDistributionAxis,
	type DistributionAxisConfig
} from './distribution-axis';

describe('rebinningAxisOf: whose units change as the bins do', () => {
	it('a count or sum over bins that follow the view, on any mark', () => {
		expect(rebinningAxisOf({ x1: bin('v'), x2: bin('v'), y1: 0, y2: count() }, [])).toBe('y');
		expect(rebinningAxisOf({ y1: bin('v'), y2: bin('v'), x1: 0, x2: sum('w') }, [])).toBe('x');
		expect(rebinningAxisOf({ x: bin('date'), y: count() }, [])).toBe('y');
		expect(rebinningAxisOf({ x: bin('v', { steps: 50 }), y: count() }, [])).toBe('y');
	});

	it('a DISTINCT or FILTERed count is still one', () => {
		expect(rebinningAxisOf({ x: bin('v'), y: count().where(sql`"k" > 1`) }, [])).toBe('y');
		expect(rebinningAxisOf({ x: bin('v'), y: sum('w').distinct() }, [])).toBe('y');
	});

	it('none over fixed bins, for an average, or without bins', () => {
		expect(rebinningAxisOf({ x: bin('v', { step: 5 }), y: count() }, [])).toBeNull();
		expect(rebinningAxisOf({ x: bin('t', { interval: 'day' }), y: count() }, [])).toBeNull();
		expect(rebinningAxisOf({ x1: bin('v'), y2: avg('w') }, [])).toBeNull();
		expect(rebinningAxisOf({ x: 'v', y: count() }, [])).toBeNull();
		expect(rebinningAxisOf({ x: bin('a'), y: bin('b'), fill: count() }, [])).toBeNull();
	});

	it('a kde(): only its count, a density and a rate being divided by the bin width', () => {
		const select = { x: bin('v'), y: count() };
		expect(rebinningAxisOf(select, [kde({ stat: 'count' })])).toBe('y');
		expect(rebinningAxisOf(select, [kde()])).toBeNull();
		expect(rebinningAxisOf(select, [kde({ stat: 'rate' })])).toBeNull();
	});
});

describe('rebinChangesUnit: whether other bins give other units', () => {
	it('a total over any bins, fixed ones too (a palette edit rebins them)', () => {
		expect(rebinChangesUnit({ x: bin('v'), y: count() }, [])).toBe(true);
		expect(rebinChangesUnit({ x1: bin('v', { step: 5 }), y2: sum('w') }, [])).toBe(true);
	});

	it('not an average, a kde() density or rate, or a mark without bins', () => {
		expect(rebinChangesUnit({ x: bin('v'), y: avg('w') }, [])).toBe(false);
		expect(rebinChangesUnit({ x: bin('v'), y: count() }, [kde()])).toBe(false);
		expect(rebinChangesUnit({ x: bin('v'), y: count() }, [kde({ stat: 'rate' })])).toBe(false);
		expect(rebinChangesUnit({ x: bin('v'), y: count() }, [kde({ stat: 'count' })])).toBe(true);
		expect(rebinChangesUnit({ x: 'v', y: count() }, [])).toBe(false);
	});
});

describe('distributionAxisOf: the axis held', () => {
	it('a rebinning total, or any kde() over bins, whatever it smooths', () => {
		expect(distributionAxisOf({ x: bin('v'), y: count() }, [])).toBe('y');
		expect(distributionAxisOf({ x: bin('v'), y: avg('w') }, [kde()])).toBe('y');
		expect(distributionAxisOf({ y: bin('v'), x: count() }, [kde()])).toBe('x');
	});

	it('none over fixed bins, for an average, or for a kde() without bins', () => {
		expect(distributionAxisOf({ x1: bin('v', { step: 5 }), y2: count() }, [])).toBeNull();
		expect(distributionAxisOf({ x1: bin('v'), y2: avg('w') }, [])).toBeNull();
		expect(distributionAxisOf({ x: 'v', y: count() }, [kde()])).toBeNull();
	});

	it('none for bins on both axes (a heatmap), even with a kde()', () => {
		expect(distributionAxisOf({ x: bin('a'), y: bin('b'), fill: count() }, [kde()])).toBeNull();
	});
});

describe('withDistributionAxis', () => {
	const requirement = (type: string) => ({
		type,
		priority: 1,
		config: { __fitDomain: true } as Record<string, unknown>
	});
	const held = (config: DistributionAxisConfig) => withDistributionAxis(config);

	it('a KDE line: no zoom on y, zero in its domain; x left alone', () => {
		const config = held({
			select: { x: bin('v'), y: count() },
			transforms: [kde()],
			scaleRequirements: { x: requirement('linear'), y: requirement('linear') }
		});
		expect(config.scaleRequirements?.y?.config).toEqual({ __fitDomain: true, disableZoom: true });
		expect(config.scaleRequirements?.x?.config).toEqual({ __fitDomain: true });
		expect(config.zeroBaseline).toEqual({ y: true });
	});

	it('a horizontal histogram: its x, a null zeroBaseline replaced', () => {
		const config = held({
			select: { y1: bin('v'), y2: bin('v'), x1: 0, x2: count() },
			scaleRequirements: { x: requirement('linear'), y: requirement('linear') },
			zeroBaseline: null
		});
		expect(config.scaleRequirements?.x?.config?.disableZoom).toBe(true);
		expect(config.scaleRequirements?.y?.config?.disableZoom).toBeUndefined();
		expect(config.zeroBaseline).toEqual({ x: true });
	});

	it('the same config over fixed bins, for an average, or with no requirement', () => {
		for (const select of [
			{ x1: bin('v', { step: 5 }), y2: count() },
			{ x1: bin('v'), y2: avg('w') }
		]) {
			const config = { select, scaleRequirements: { y: requirement('linear') } };
			expect(withDistributionAxis(config)).toBe(config);
		}
		const none = { select: { x1: bin('v'), y2: count() }, scaleRequirements: {} };
		expect(withDistributionAxis(none)).toBe(none);
	});
});
