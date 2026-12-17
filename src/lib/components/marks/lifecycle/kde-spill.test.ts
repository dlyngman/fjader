import { describe, expect, it } from 'vitest';
import { avg, count, isAggregateExpression, sql, sum } from '@uwdata/mosaic-sql';
import { bin } from '$lib/sql/bin';
import { kde, KDE_LEFT, KDE_RIGHT } from '$lib/transforms/kde';
import { kdeSpillOf, kdeSpillSelect, withKdeValueAxis, type KdeAxisConfig } from './kde-spill';
import type { BinPadding } from '$lib/types';

const NUMERIC: BinPadding = {
	kind: 'number',
	source: '"v"',
	min: 0,
	alpha: 2,
	count: 30,
	offset: 0.5
};

describe('kdeSpillOf: which marks bin linearly', () => {
	it('a binned line of counts: its y, each row weighing 1', () => {
		const spill = kdeSpillOf({ x: bin('v'), x1: bin('v'), y: count() }, [kde()]);
		expect(spill?.axis).toBe('x');
		expect(spill?.channels).toEqual(['y']);
		expect(String(spill?.weight)).toBe('1');
	});

	it('an area: y and y2, the same count; not a constant baseline', () => {
		const spill = kdeSpillOf({ x: bin('v'), y: count(), y1: 0, y2: count() }, [kde()]);
		expect(spill?.channels).toEqual(['y', 'y2']);
	});

	it('a sum(w): each row weighs w', () => {
		const spill = kdeSpillOf({ y: bin('v'), x: sum('w') }, [kde()]);
		expect(spill?.axis).toBe('y');
		expect(String(spill?.weight)).toBe('"w"');
	});

	it('none for a DISTINCT or a FILTERed aggregate: its weight is not each row’s', () => {
		expect(kdeSpillOf({ x: bin('v'), y: count().where(sql`"k" > 1`) }, [kde()])).toBeNull();
		expect(kdeSpillOf({ x: bin('v'), y: sum('w').distinct() }, [kde()])).toBeNull();
	});

	it('an expression weight is one factor: sum(a + b) weighs each row a + b', () => {
		const spill = kdeSpillOf({ x: bin('v'), y: sum(sql`"a" + "b"`) }, [kde()])!;
		const select = kdeSpillSelect(spill, { x: NUMERIC });
		expect(String(select[KDE_LEFT])).toContain('("a" + "b") *');
	});

	it('none for an average, for simple binning, without kde() or without a bin', () => {
		expect(kdeSpillOf({ x: bin('v'), y: avg('w') }, [kde()])).toBeNull();
		expect(kdeSpillOf({ x: bin('v'), y: count() }, [kde({ binning: 'simple' })])).toBeNull();
		expect(kdeSpillOf({ x: bin('v'), y: count() }, [])).toBeNull();
		expect(kdeSpillOf({ x: 'v', y: count() }, [kde()])).toBeNull();
	});
});

describe('kdeSpillSelect', () => {
	it('two sums, aggregates in the select, by the point channel’s offset', () => {
		const spill = kdeSpillOf({ x: bin('v'), y: count() }, [kde()])!;
		const select = kdeSpillSelect(spill, { x: NUMERIC });
		expect(Object.keys(select)).toEqual([KDE_LEFT, KDE_RIGHT]);
		expect(isAggregateExpression(select[KDE_LEFT])).toBeTruthy();
		expect(String(select[KDE_LEFT])).toContain('CAST(0.5 AS DOUBLE) -');
		expect(String(select[KDE_RIGHT])).toContain('- CAST(0.5 AS DOUBLE)');
	});

	it('nothing for a time axis, or before the bins are resolved', () => {
		const spill = kdeSpillOf({ x: bin('t'), y: count() }, [kde()])!;
		const time = {
			kind: 'time',
			source: '"t"',
			interval: "INTERVAL '1 day'",
			minMs: 0,
			maxMs: 1,
			t0: 0,
			count: 3,
			offset: 0.5
		} as BinPadding;
		expect(kdeSpillSelect(spill, { x: time })).toEqual({});
		expect(kdeSpillSelect(spill, null)).toEqual({});
	});
});

describe('withKdeValueAxis: held as a histogram’s count axis', () => {
	const requirement = (type: string) => ({
		type,
		priority: 1,
		config: { __fitDomain: true } as Record<string, unknown>
	});
	const held = (config: KdeAxisConfig): KdeAxisConfig => withKdeValueAxis(config);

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

	it('an AreaMarkX: its x', () => {
		const config = held({
			select: { y: bin('v'), x: count() },
			transforms: [kde()],
			scaleRequirements: { x: requirement('linear'), y: requirement('linear') }
		});
		expect(config.scaleRequirements?.x?.config?.disableZoom).toBe(true);
		expect(config.zeroBaseline).toEqual({ x: true });
	});

	it('the same config without kde() or without a bin', () => {
		const line = { select: { x: bin('v'), y: count() }, transforms: [], scaleRequirements: {} };
		expect(withKdeValueAxis(line)).toBe(line);
		const unbinned = { select: { x: 'v', y: count() }, transforms: [kde()], scaleRequirements: {} };
		expect(withKdeValueAxis(unbinned)).toBe(unbinned);
	});
});
