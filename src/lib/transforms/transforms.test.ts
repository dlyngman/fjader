// src/lib/transforms/transforms.test.ts

import { describe, it, expect, vi } from 'vitest';
import {
	filter,
	having,
	rank,
	topN,
	stack,
	stackY,
	stackX,
	normalize,
	withImplicitStack,
	dense,
	fitExtent,
	kde
} from './index';
import { TransformCompiler } from './TransformCompiler';
import type { MarkConfig } from '$lib/types';
import { bin, AutoBinNode } from '../sql/bin';
import { Query, count, gt, sum, column, type SelectQuery } from '@uwdata/mosaic-sql';
import { ObjectDataAccessor } from '$lib/data/DataAccessor';
import type { JsTransform } from '$lib/types';

/** A JS-stage transform that changes nothing: stands for any (kde, a JS stack). */
const jsStage = (): JsTransform => ({ stage: 'js', type: 'js-stage', apply: (data) => data });

/** Helper: wrap plain objects as DataAccessor for tests. */
function toAccessor(data: Record<string, unknown>[]) {
	return new ObjectDataAccessor(data);
}

describe('Transforms', () => {
	describe('SQL Transforms', () => {
		it('filter() adds WHERE clause', () => {
			const q = Query.from('sales').select({ x: 'product', y: sum('revenue') });

			const transform = filter(gt('revenue', 0));
			const result = transform.apply(q);

			const sql = result.toString();
			expect(sql).toContain('WHERE');
			expect(sql).toMatch(/revenue.*> 0/);
		});
	});

	describe('JS Transforms', () => {
		it('stack() calculates y0 and y1', () => {
			const data = toAccessor([
				{ x: 'Jan', y: 10, region: 'North' },
				{ x: 'Jan', y: 20, region: 'South' },
				{ x: 'Feb', y: 15, region: 'North' }
			]);

			const transform = stackY({ engine: 'js' });
			const result = transform.apply(data, { markType: 'bar', table: 't', x: 'x', y: 'y' });

			const y0 = result.getColumn('y0');
			const y1 = result.getColumn('y1');

			expect(result.length).toBe(3);
			expect(y0?.[0]).toBe(0);
			expect(y1?.[0]).toBe(10);
			expect(y0?.[1]).toBe(10);
			expect(y1?.[1]).toBe(30);
			// Feb group resets
			expect(y0?.[2]).toBe(0);
			expect(y1?.[2]).toBe(15);
		});

		it('stackY() works with series-first ordering (area/line data order)', () => {
			// Connected topology marks arrive sorted by series, then x
			const data = toAccessor([
				{ x: 'Jan', y: 10, series: 'North' },
				{ x: 'Feb', y: 15, series: 'North' },
				{ x: 'Jan', y: 20, series: 'South' },
				{ x: 'Feb', y: 25, series: 'South' }
			]);

			const transform = stackY({ engine: 'js' });
			const result = transform.apply(data, { markType: 'area', table: 't', x: 'x', y: 'y' });

			const y0 = result.getColumn('y0') as Float32Array;
			const y1 = result.getColumn('y1') as Float32Array;

			// North at Jan: first in Jan group → y0=0, y1=10
			expect(y0[0]).toBe(0);
			expect(y1[0]).toBe(10);
			// North at Feb: first in Feb group → y0=0, y1=15
			expect(y0[1]).toBe(0);
			expect(y1[1]).toBe(15);
			// South at Jan: stacks on North → y0=10, y1=30
			expect(y0[2]).toBe(10);
			expect(y1[2]).toBe(30);
			// South at Feb: stacks on North → y0=15, y1=40
			expect(y0[3]).toBe(15);
			expect(y1[3]).toBe(40);
		});

		it('stackY() with expand offset normalizes to 0-1', () => {
			const data = toAccessor([
				{ x: 'Jan', y: 10, region: 'North' },
				{ x: 'Jan', y: 20, region: 'South' }
			]);

			const transform = stackY({ offset: 'expand', engine: 'js' });
			const result = transform.apply(data, { markType: 'area', table: 't', x: 'x', y: 'y' });

			const y0 = result.getColumn('y0') as Float32Array;
			const y1 = result.getColumn('y1') as Float32Array;

			expect(y0[0]).toBeCloseTo(0);
			expect(y1[0]).toBeCloseTo(1 / 3); // 10/30
			expect(y0[1]).toBeCloseTo(1 / 3);
			expect(y1[1]).toBeCloseTo(1); // 30/30
		});

		it('stackY() preserves NaN for gap semantics', () => {
			// NaN in value column (represents Arrow null from DuckDB) must propagate
			// to y0/y1 so GPU shaders can discard vertices and create gaps.
			// stackY groups by x, accumulates y — NaN rows get NaN output
			// without poisoning the group's cumulative sum.
			const data = toAccessor([
				{ x: 'Jan', y: 10, series: 'A' },
				{ x: 'Feb', y: NaN, series: 'A' },
				{ x: 'Mar', y: 20, series: 'A' },
				{ x: 'Jan', y: 5, series: 'B' },
				{ x: 'Feb', y: 15, series: 'B' }
			]);

			const transform = stackY({ engine: 'js' });
			const result = transform.apply(data, { markType: 'area', table: 't', x: 'x', y: 'y' });

			const y0 = result.getColumn('y0') as Float32Array;
			const y1 = result.getColumn('y1') as Float32Array;

			// Row 0: A at Jan → first in group, y0=0, y1=10
			expect(y0[0]).toBe(0);
			expect(y1[0]).toBe(10);
			// Row 1: A at Feb → NaN propagates to both y0 and y1
			expect(y0[1]).toBeNaN();
			expect(y1[1]).toBeNaN();
			// Row 2: A at Mar → new group, y0=0, y1=20
			expect(y0[2]).toBe(0);
			expect(y1[2]).toBe(20);
			// Row 3: B at Jan → stacks on A's Jan (cum=10), y0=10, y1=15
			expect(y0[3]).toBe(10);
			expect(y1[3]).toBe(15);
			// Row 4: B at Feb → NaN didn't increment Feb's cumulative, y0=0, y1=15
			expect(y0[4]).toBe(0);
			expect(y1[4]).toBe(15);
		});

		it('stackX() creates x0 and x1', () => {
			const data = toAccessor([
				{ y: 'A', x: 10 },
				{ y: 'A', x: 20 }
			]);

			const transform = stackX({ engine: 'js' });
			const result = transform.apply(data, { markType: 'bar', table: 't', x: 'x', y: 'y' });

			const x0 = result.getColumn('x0') as Float32Array;
			const x1 = result.getColumn('x1') as Float32Array;

			expect(x0[0]).toBe(0);
			expect(x1[0]).toBe(10);
			expect(x0[1]).toBe(10);
			expect(x1[1]).toBe(30);
		});

		it('normalize() scales stacked values to percentages', () => {
			// Pre-stack the data
			const stacked = toAccessor([
				{ x: 'Jan', y: 10, region: 'North' },
				{ x: 'Jan', y: 20, region: 'South' }
			]);

			const stackTransform = stackY({ engine: 'js' });
			const stackedResult = stackTransform.apply(stacked, {
				markType: 'area',
				table: 't',
				x: 'x',
				y: 'y'
			});

			const normalizeTransform = normalize({ engine: 'js' });
			const result = normalizeTransform.apply(stackedResult, {
				markType: 'area',
				table: 't',
				x: 'x',
				y: 'y'
			});

			const y0 = result.getColumn('y0') as Float32Array;
			const y1 = result.getColumn('y1') as Float32Array;

			expect(y0[0]).toBeCloseTo(0);
			expect(y1[0]).toBeCloseTo(100 / 3); // (10/30)*100
			expect(y0[1]).toBeCloseTo(100 / 3);
			expect(y1[1]).toBeCloseTo(100);
		});
	});

	describe('withImplicitStack', () => {
		it('adds stack when series grouping exists and no explicit bounds', () => {
			const result = withImplicitStack([], false, 'y');
			expect(result).toHaveLength(1);
			expect(result[0].type).toBe('stack');
		});

		it('skips stack when explicit bounds are set', () => {
			const result = withImplicitStack([], true, 'y');
			expect(result).toHaveLength(0);
		});

		it('skips stack when already present in transforms', () => {
			const result = withImplicitStack([stackY()], false, 'y');
			expect(result).toHaveLength(1); // no duplicate
		});

		it('adds SQL stack by default (no preceding JS transform)', () => {
			const result = withImplicitStack([topN(5)], false, 'y');
			expect(result[1].stage).toBe('sql');
		});

		it('adds JS stack after a JS-stage transform, never SQL-after-JS', () => {
			const result = withImplicitStack([jsStage()], false, 'y');
			expect(result[1].stage).toBe('js');
			// Must not throw — this is the regression: the auto-injected stack
			// used to always default to SQL, appended after a JS transform.
			expect(() => new TransformCompiler(result)).not.toThrow();
		});

		it('overlays after a kde(), unless told to stack', () => {
			const curves = [kde()];
			expect(withImplicitStack(curves, false, 'y')).toBe(curves);
			expect(withImplicitStack(curves, false, 'x')).toBe(curves);
			const stacked = withImplicitStack(curves, false, 'x', true);
			expect(stacked.map((t) => `${t.type}:${t.stage}`)).toEqual(['kde:js', 'stack:js']);
			expect(stacked[1].spec).toMatchObject({ transform: 'stackX' });
		});

		it('stack: false adds none, and leaves a written one', () => {
			expect(withImplicitStack([], false, 'y', false)).toEqual([]);
			const written = [stackY()];
			expect(withImplicitStack(written, false, 'y', false)).toBe(written);
		});

		it('stack: true does not stack explicit bounds or a single series', () => {
			expect(withImplicitStack([kde()], true, 'y', true)).toHaveLength(1);
		});

		it('runs a written stack after a kde() in JS, its axis and offset kept', () => {
			for (const [stack, transform] of [
				[stackY, 'stackY'],
				[stackX, 'stackX']
			] as const) {
				const result = withImplicitStack([kde(), stack({ offset: 'center' })], false, 'y');
				expect(result[1]).toMatchObject({
					stage: 'js',
					type: 'stack',
					spec: { transform, engine: 'js', offset: 'center' }
				});
				expect(() => new TransformCompiler(result)).not.toThrow();
			}
		});
	});

	describe('TransformCompiler', () => {
		it('separates SQL and JS transforms', () => {
			const transforms = [filter(gt('revenue', 0)), topN(10), stack(), jsStage()];

			const compiler = new TransformCompiler(transforms);

			expect(compiler.sqlTransforms).toHaveLength(3); // filter + topN + stack (SQL by default)
			expect(compiler.jsTransforms).toHaveLength(1); // the JS stage
		});

		it('throws on invalid ordering', () => {
			const transforms = [
				stackY({ engine: 'js' }), // JS
				filter(gt('x', 0)) // SQL - wrong order!
			];

			expect(() => new TransformCompiler(transforms)).toThrow(/Invalid transform order/);
		});

		it('applies SQL transforms to query', () => {
			const compiler = new TransformCompiler([filter(gt('revenue', 0))]);

			const q = Query.from('sales').select({ y: sum('revenue') });
			const result = compiler.applyToQuery(q);

			expect(result.toString()).toContain('revenue');
			expect(result.toString()).toContain('> 0');
		});

		it('applies SQL topN CTE to query using mark config aliases', () => {
			const compiler = new TransformCompiler([topN(3)], {
				markType: 'bary',
				table: 'sales',
				x: 'x',
				y: 'y2'
			});

			const q = Query.from('sales')
				.select({ x: column('category'), y2: sum('revenue') })
				.groupby(column('category'));
			const sql = compiler.applyToQuery(q).toString();

			// Rows with no value last, then by value; ties broken on the band, so
			// the top n is deterministic.
			expect(sql).toMatch(/ROW_NUMBER\(\) OVER \(ORDER BY \(NOT .+\) ASC, "y2" DESC, "x"\)/);
			expect(sql).toMatch(/"__dplot_rank" <= 3/);
			// Published rather than consumed and dropped: the band axis reads this
			// column to order itself, because row order does not survive the stack
			// wrapper a bar mark adds. The __dplot_ prefix keeps it out of tooltips.
			expect(sql).toMatch(/SELECT "x", "y2", "__dplot_rank" FROM/);
		});

		it('SQL topN swaps axes for barx', () => {
			const compiler = new TransformCompiler([topN(3)], {
				markType: 'barx',
				table: 'sales',
				x: 'x2',
				y: 'y'
			});

			const q = Query.from('sales')
				.select({ x2: sum('revenue'), y: column('category') })
				.groupby(column('category'));
			const sql = compiler.applyToQuery(q).toString();

			expect(sql).toMatch(/ASC, "x2" DESC, "y"\)/);
		});

		it('SQL topN throws a clear error when the value alias is missing', () => {
			const compiler = new TransformCompiler([topN(3)], {
				markType: 'bary',
				table: 'sales',
				x: 'x',
				y: 'y'
			});

			const q = Query.from('sales')
				.select({ x: column('category'), y2: sum('revenue') })
				.groupby(column('category'));

			expect(() => compiler.applyToQuery(q)).toThrow(/value column "y" not in query select/);
		});

		it('applies JS transforms via DataAccessor', () => {
			const compiler = new TransformCompiler([stackY()]);

			const data = toAccessor([
				{ x: 'A', y: 10 },
				{ x: 'A', y: 20 }
			]);

			const result = compiler.applyToData(data, { markType: 'bar', table: 't', x: 'x', y: 'y' });

			expect(result.getColumn('y0')).toBeTruthy();
			expect(result.getColumn('y1')).toBeTruthy();
		});

		it('hasStackTransform() detects stack', () => {
			const withStack = new TransformCompiler([stackY()]);
			const without = new TransformCompiler([topN(10)]);

			expect(withStack.hasStackTransform()).toBe(true);
			expect(without.hasStackTransform()).toBe(false);
		});
	});

	describe('Auto Binning', () => {
		it('creates AutoBinNode by default', () => {
			const result = bin('age');

			expect(result).toBeInstanceOf(AutoBinNode);
			expect(result.isAutoBinNode).toBe(true);
		});

		it('re-buckets a time interval by whole units when the step multiplier changes', () => {
			// The multiplier moves the interval through the ones auto-bins choose
			// (ladderInterval); `INTERVAL 6.78 day` would be a parser error.
			const stats = { date: { min: 0, max: 400 * 86_400_000 } };
			const weekly = bin('date', { interval: 'day', step: 7 });
			const sqlAt = (m: number) => String(weekly.resolve(stats, 'time', null, m));
			expect(sqlAt(1)).toContain('INTERVAL 7 day');
			expect(sqlAt(1.03)).toContain('INTERVAL 7 day');
			expect(sqlAt(1.2)).toContain('INTERVAL 7 day');
			expect(sqlAt(0.5)).toContain('INTERVAL 7 day');
			expect(sqlAt(0.3)).toContain('INTERVAL 1 month');
			expect(sqlAt(5)).toContain('INTERVAL 1 day');
			expect(sqlAt(20)).toContain('INTERVAL 6 hour');
			expect(weekly.padding(stats, 'time', null, 5, 0)).toMatchObject({
				interval: 'INTERVAL 1 day'
			});
			// A numeric step keeps its fraction.
			expect(
				String(bin('v', { step: 7 }).resolve({ v: { min: 0, max: 100 } }, 'linear', null, 2))
			).not.toContain('INTERVAL');
		});

		it('creates AutoBinNode for explicit step', () => {
			const result = bin('age', { step: 5 });

			expect(result).toBeInstanceOf(AutoBinNode);
			expect(result.isAutoBinNode).toBe(true);
			expect(result.options.step).toBe(5);
		});

		it('resolves AutoBinNode with field stats', () => {
			const autoBin = bin('age');

			const fieldInfo = {
				age: { min: 18, max: 75, type: 'number' }
			};

			const resolved = autoBin.resolve(fieldInfo, 'linear');

			// Should return a Mosaic SQL expression (binHistogram uses floor)
			expect(resolved.toString().toLowerCase()).toContain('floor');
		});

		it('resolves explicit step with correct offset for extent', () => {
			const autoBin = bin('age', { step: 5 });
			const offset1 = autoBin.withOffset(1);

			const fieldInfo = {
				age: { min: 18, max: 75, type: 'number' }
			};

			const base = autoBin.resolve(fieldInfo, 'linear').toString();
			const upper = offset1.resolve(fieldInfo, 'linear').toString();

			// Both should use floor, but offset version should differ
			expect(base.toLowerCase()).toContain('floor');
			expect(upper.toLowerCase()).toContain('floor');
			expect(base).not.toBe(upper);
		});
	});
});

describe('dense().alignment', () => {
	// The one place dense()'s conditions live. apply() joins on what this
	// returns, and a mark decides whether — and along which axis — it may morph
	// from the same answer, so the two cannot disagree.
	const grouped = {
		markType: 'barY',
		table: 't',
		groupKeys: ['x'],
		identity: { x: { dim: 'dim_species', size: 3, positional: true } }
	} as MarkConfig;
	const axis = (dim: string) => ({ dim, size: 3, positional: true });

	it('names the one dimmed channel the select carries', () => {
		expect(dense().alignment!(['x', 'y'], grouped)).toEqual(['x']);
	});

	it('refuses when opted out', () => {
		expect(dense({ enabled: false }).alignment!(['x', 'y'], grouped)).toBeNull();
	});

	it('refuses raw rows, which are not one per category however the join goes', () => {
		expect(dense().alignment!(['x', 'y'], { ...grouped, groupKeys: null })).toBeNull();
	});

	it('refuses two dimmed axes, which would need the cross product', () => {
		const both = { ...grouped, identity: { x: axis('dim_a'), y: axis('dim_b') } };
		expect(dense().alignment!(['x', 'y'], both as MarkConfig)).toBeNull();
	});

	it('ignores a dim for a channel the select does not carry', () => {
		const extra = { ...grouped, identity: { x: axis('dim_a'), y: axis('dim_b') } };
		expect(dense().alignment!(['y', 'x2'], { ...extra, groupKeys: ['y'] } as MarkConfig)).toEqual([
			'y'
		]);
	});

	describe('says why it refused, once, and only when the mark meant to morph', () => {
		// A refusal is invisible on screen: right values, no motion. The reason
		// is stated so it does not have to be re-derived from the conditions.
		function info() {
			return vi.spyOn(console, 'info').mockImplementation(() => {});
		}

		it('names the reason, and repeats it no matter how many queries are built', () => {
			const spy = info();
			const both = { ...grouped, identity: { x: axis('dim_a'), y: axis('dim_b') } } as MarkConfig;
			const d = dense();
			d.alignment!(['x', 'y'], both);
			d.alignment!(['x', 'y'], both);
			d.apply(Query.from('t').select({ x: column('x'), y: column('y') }) as SelectQuery, both);

			expect(spy).toHaveBeenCalledTimes(1);
			expect(spy.mock.calls[0][0]).toMatch(/2 categorical positional axes/);
			spy.mockRestore();
		});

		it('quotes the row count against the limit, which is the actionable one', () => {
			const spy = info();
			const huge = {
				...grouped,
				groupKeys: ['x', 'fill'],
				identity: {
					x: { dim: 'dim_a', size: 5000, positional: true },
					fill: { dim: 'dim_b', size: 20, positional: false }
				}
			} as MarkConfig;
			dense().alignment!(['x', 'y', 'fill'], huge);

			expect(spy).toHaveBeenCalledTimes(1);
			expect(spy.mock.calls[0][0]).toMatch(/over the 10000 limit/);
			spy.mockRestore();
		});

		it('stays silent for a mark that never could have morphed', () => {
			// A scatter with two continuous axes, a raw ungrouped mark, an opt-out,
			// and a mark whose identity has not landed yet. Announcing these would
			// be noise on every chart in the library.
			const spy = info();
			dense().alignment!(['x', 'y'], { markType: 'dot', table: 't' } as MarkConfig);
			dense().alignment!(['x', 'y'], { ...grouped, groupKeys: null });
			dense({ enabled: false }).alignment!(['x', 'y'], grouped);
			dense().alignment!(['x', 'y'], { ...grouped, identity: undefined } as MarkConfig);

			expect(spy).not.toHaveBeenCalled();
			spy.mockRestore();
		});
	});

	it('refuses a group key it cannot enumerate, rather than padding it as a measure', () => {
		// A series with no dim: its values cannot be listed, so its missing pairs
		// cannot be restored, and filling it with 0 would misalign the rows.
		const series = { ...grouped, groupKeys: ['x', 'fill'] };
		expect(dense().alignment!(['x', 'y', 'fill'], series as MarkConfig)).toBeNull();
		const withDim = {
			...series,
			identity: { ...grouped.identity, fill: { dim: 'dim_island', size: 3, positional: false } }
		};
		// Aligned on the band, then the series crossed in with it.
		expect(dense().alignment!(['x', 'y', 'fill'], withDim as MarkConfig)).toEqual(['x', 'fill']);
	});

	it('refuses when padding every combination would pass the row limit', () => {
		const config = (categories: number, series: number) =>
			({
				...grouped,
				groupKeys: ['x', 'fill'],
				identity: {
					x: { dim: 'dim_species', size: categories, positional: true },
					fill: { dim: 'dim_island', size: series, positional: false }
				}
			}) as MarkConfig;
		// Each series dim counts one more, for the -1 a NULL series carries.
		expect(dense().alignment!(['x', 'y', 'fill'], config(500, 19))).toEqual(['x', 'fill']);
		expect(dense().alignment!(['x', 'y', 'fill'], config(5000, 19))).toBeNull();
	});

	it('refuses before identity setup has handed over any dims', () => {
		expect(dense().alignment!(['x', 'y'], { ...grouped, identity: undefined })).toBeNull();
	});
});

describe('dense().alignment on a binned axis', () => {
	// A histogram's bins are enumerable like a dim's ids: edge k is
	// min + alpha * (k + offset), and a rect carries the same bins twice, its
	// upper edge at offset 1.
	const bins = (count = 40) => ({
		x1: { kind: 'number' as const, source: '"x"', min: 0, alpha: 50, count, offset: 0 },
		x2: { kind: 'number' as const, source: '"x"', min: 0, alpha: 50, count, offset: 1 }
	});
	const histogram = {
		markType: 'recty',
		table: 't',
		groupKeys: ['x1', 'x2'],
		bins: bins()
	} as MarkConfig;
	const ALIASES = ['x1', 'x2', 'y'];

	it('aligns on the lower edge, with no identity at all', () => {
		expect(dense().alignment!(ALIASES, histogram)).toEqual(['x1']);
	});

	it('crosses a series in, once its dim has landed, and waits for it silently before', () => {
		const spy = vi.spyOn(console, 'info').mockImplementation(() => {});
		const series = { ...histogram, groupKeys: ['x1', 'x2', 'fill'] } as MarkConfig;
		expect(dense().alignment!([...ALIASES, 'fill'], series)).toBeNull();
		const withDim = {
			...series,
			identity: { fill: { dim: 'dim_carrier', size: 10, positional: false } }
		} as MarkConfig;
		expect(dense().alignment!([...ALIASES, 'fill'], withDim)).toEqual(['x1', 'fill']);
		expect(spy).not.toHaveBeenCalled();
		spy.mockRestore();
	});

	it('refuses, saying why, bins on both axes, bins beside a band, and too many rows', () => {
		const spy = vi.spyOn(console, 'info').mockImplementation(() => {});
		const twoD = {
			...histogram,
			groupKeys: ['x1', 'x2', 'y1', 'y2'],
			bins: {
				...bins(),
				y1: { kind: 'number' as const, source: '"x"', min: 0, alpha: 1, count: 30, offset: 0 }
			}
		} as MarkConfig;
		expect(dense().alignment!(['x1', 'x2', 'y1', 'y2', 'fill'], twoD)).toBeNull();
		const beside = {
			...histogram,
			groupKeys: ['x1', 'x2', 'y'],
			identity: { y: { dim: 'dim_species', size: 3, positional: true } }
		} as MarkConfig;
		expect(dense().alignment!(ALIASES, beside)).toBeNull();
		expect(dense().alignment!(ALIASES, { ...histogram, bins: bins(20_000) })).toBeNull();
		expect(spy.mock.calls.map((c) => c[0])).toEqual([
			expect.stringMatching(/both axes/),
			expect.stringMatching(/beside a categorical one/),
			expect.stringMatching(/20000 bins/)
		]);
		spy.mockRestore();
	});

	it('aligns time buckets like numeric bins, and counts their estimate against the limit', () => {
		const months = (count: number, offset: number) => ({
			kind: 'time' as const,
			source: '"d"',
			interval: 'INTERVAL 1 month',
			minMs: 0,
			maxMs: 1,
			t0: 0,
			count,
			offset
		});
		const timeHistogram = { ...histogram, bins: { x1: months(48, 0), x2: months(48, 1) } };
		expect(dense().alignment!(ALIASES, timeHistogram)).toEqual(['x1']);
		const spy = vi.spyOn(console, 'info').mockImplementation(() => {});
		const tooMany = { ...histogram, bins: { x1: months(20_000, 0), x2: months(20_000, 1) } };
		expect(dense().alignment!(ALIASES, tooMany)).toBeNull();
		expect(spy).toHaveBeenCalledTimes(1);
		spy.mockRestore();
	});

	it('pads nothing for a bin channel that is not a group key, or a select without one', () => {
		expect(dense().alignment!(['x', 'y'], { ...histogram, groupKeys: ['x'] })).toBeNull();
		expect(dense().alignment!(ALIASES, { ...histogram, groupKeys: null })).toBeNull();
	});
});

describe('TransformCompiler.padRows', () => {
	// What a preagg table may hold in place of padding its reads: only when
	// nothing before padding would see the extra rows.
	const config = {
		markType: 'recty',
		table: 't',
		groupKeys: ['x1', 'x2'],
		bins: {
			x1: { kind: 'number' as const, source: '"x"', min: 0, alpha: 50, count: 20, offset: 0 },
			x2: { kind: 'number' as const, source: '"x"', min: 0, alpha: 50, count: 20, offset: 1 }
		}
	} as MarkConfig;
	const ALIASES = ['x1', 'x2', 'y'];

	it('gives the zero rows padding would add, as a SELECT of every channel', () => {
		const rows = new TransformCompiler([dense()], config).padRows(ALIASES);
		expect(rows).toMatch(/range\(0, 20\)/);
		expect(rows).toMatch(/AS "x1".*AS "x2".*AS "y"/s);
	});

	it('gives none past a topN, whose ranking would see them, or with nothing to pad', () => {
		const ranked = { ...config, identity: {} } as MarkConfig;
		expect(new TransformCompiler([topN(3), dense()], ranked).padRows(ALIASES)).toBeNull();
		expect(new TransformCompiler([], config).padRows(ALIASES)).toBeNull();
		expect(new TransformCompiler([dense({ enabled: false })], config).padRows(ALIASES)).toBeNull();
	});

	it('leaves a read of a padded table as it is, apart from its order', () => {
		const query = Query.from('t').select({ x1: column('x1'), x2: column('x2'), y: column('y') });
		const padded = new TransformCompiler([dense()], config).applyToQuery(query as SelectQuery, {
			padded: true
		});
		expect(String(padded)).toBe(String(query));
	});
});

describe('topN with a getter count', () => {
	// A getter keeps the transform the same object while the count changes, so a
	// mark is not rebuilt; the SQL reads it when assembled, and `specs` is what a
	// mark's effect reads to know when to re-query.
	const config: MarkConfig = { markType: 'bary', table: 'sales', x: 'x', y: 'y2' };
	const query = () =>
		Query.from('sales')
			.select({ x: column('category'), y2: sum('revenue') })
			.groupby(column('category'));

	it('ranks by the count as it is when the query is assembled', () => {
		let count = 3;
		const compiler = new TransformCompiler([topN(() => count)], config);
		expect(compiler.applyToQuery(query()).toString()).toMatch(/"__dplot_rank" <= 3/);

		count = 5;
		expect(compiler.applyToQuery(query()).toString()).toMatch(/"__dplot_rank" <= 5/);
		expect(compiler.specs[0]).toMatchObject({ transform: 'topN', n: 5 });
	});

	it('reads the getter through specs, which is what a reactive caller tracks', () => {
		let reads = 0;
		const compiler = new TransformCompiler([topN(() => (reads++, 4))], config);
		void compiler.specs;
		expect(reads).toBe(1);
	});
});

describe('TransformCompiler.paramKey', () => {
	it("is '' with no transform that reads anything when applied", () => {
		expect(new TransformCompiler([dense(), stackY(), topN(3)]).paramKey()).not.toBe('');
		expect(new TransformCompiler([dense(), stackY()]).paramKey()).toBe('');
		expect(new TransformCompiler().paramKey()).toBe('');
	});

	it('follows a getter count, an override of it, a sort and the fitted channels', () => {
		let n = 3;
		let override: number | null = null;
		let sort: { axis: 'x'; channel: string; direction: 'asc' | 'desc' } | null = null;
		let fitted: string[] | null = null;
		const config = {
			markType: 'bar',
			table: 't',
			getParam: <T extends number | string>(_id: string, base: T): T => (override ?? base) as T
		} as MarkConfig;
		const compiler = new TransformCompiler(
			[topN(() => n), rank(() => sort), fitExtent(() => fitted)],
			config
		);
		const keys = [compiler.paramKey()];
		const changed = () => {
			const key = compiler.paramKey();
			expect(compiler.paramKey()).toBe(key);
			expect(keys).not.toContain(key);
			keys.push(key);
		};
		n = 5;
		changed();
		override = 7;
		changed();
		sort = { axis: 'x', channel: 'y', direction: 'desc' };
		changed();
		sort = { axis: 'x', channel: 'y', direction: 'asc' };
		changed();
		fitted = ['y'];
		changed();
	});

	it('asks a transform without one for its spec, where that is a getter', () => {
		let value = 1;
		const custom = {
			stage: 'sql' as const,
			type: 'custom',
			get spec() {
				return { transform: 'custom', value };
			},
			apply: (query: SelectQuery) => query
		};
		const compiler = new TransformCompiler([custom]);
		const before = compiler.paramKey();
		value = 2;
		expect(compiler.paramKey()).not.toBe(before);
	});
});

describe('SQL transforms that filter, and the ones that do not', () => {
	// A preagg table groups the source rows away, so a transform that names source
	// rows or aggregates over them cannot run on it as it runs on the base table.
	// This pins down which transforms those are. Only the user-facing filter() and
	// having() are: the built-ins wrap the grouped query in a subquery and add window
	// functions or joins, which work the same on a preagg table's aggregated result.
	const config: MarkConfig = { markType: 'bary', table: 'sales', x: 'x', y: 'y2' };
	const grouped = () =>
		Query.from('sales')
			.select({ x: column('category'), y2: sum('revenue') })
			.groupby(column('category'));

	it('no built-in transform adds a HAVING; if one starts to, hasHaving() must know it', () => {
		const builtIns = {
			topN: topN(3),
			'topN with Other': topN(3, { includeOthers: true }),
			rank: rank({ axis: 'x', channel: 'y2', direction: 'desc' }),
			stackY: stackY(),
			normalize: normalize(),
			dense: dense()
		};
		for (const [name, transform] of Object.entries(builtIns)) {
			const compiler = new TransformCompiler([transform], config);
			const sql = compiler.applyToQuery(grouped()).toString();
			expect(sql, name).not.toMatch(/HAVING/i);
			expect(compiler.hasHaving(), name).toBe(false);
			expect(compiler.rowFilters(), name).toEqual([]);
		}
	});

	it('having() is found by hasHaving() and emits the HAVING', () => {
		const compiler = new TransformCompiler([having(gt(count(), 100))], config);
		expect(compiler.hasHaving()).toBe(true);
		expect(compiler.applyToQuery(grouped()).toString()).toMatch(/HAVING.*> 100/);
	});

	it('filter() is a row filter: found by rowFilters(), and left out when the table has it', () => {
		const compiler = new TransformCompiler([filter(gt('revenue', 0)), topN(3)], config);
		expect(compiler.hasHaving()).toBe(false);
		expect(compiler.rowFilters()).toHaveLength(1);

		const applied = compiler.applyToQuery(grouped()).toString();
		expect(applied).toMatch(/WHERE.*revenue.*> 0/);
		// The topN still runs; only the filter is left out.
		const skipped = compiler
			.applyToQuery(grouped(), undefined, { skipRowFilters: true })
			.toString();
		expect(skipped).not.toMatch(/revenue.*> 0/);
		// The topN's own WHERE (on its rank) is not a row filter and stays.
		expect(skipped).toMatch(/"__dplot_rank" <= 3/);
	});
});
