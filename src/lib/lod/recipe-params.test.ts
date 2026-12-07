import { describe, it, expect } from 'vitest';
import { Query, column, sum } from '@uwdata/mosaic-sql';
import {
	createOpacityParam,
	createTopNParam,
	createRollingAvgParams,
	OPACITY_MAX,
	OPACITY_MIN
} from './recipe-params';
import { RollingAvgNode } from '$lib/sql/rolling-avg';
import { topN } from '$lib/transforms';

function store() {
	const map = new Map<string, number | string>();
	return {
		map,
		getParam: <T extends number | string>(id: string, base: T): T =>
			(map.has(id) ? map.get(id) : base) as T,
		setParam: (id: string, value: number | string) => {
			map.set(id, value);
		}
	};
}

describe('createTopNParam', () => {
	it('scrolls up for more categories and down for fewer, clamped to [1, total]', () => {
		const s = store();
		let total: number | null = 8;
		const param = createTopNParam({
			getBase: () => 5,
			getMax: () => total,
			includeOthers: false,
			getParam: s.getParam,
			setParam: s.setParam
		});

		expect(param.get()).toBe(5);
		expect(param.range?.max).toBe(8);
		expect(param.summary?.()).toBe('top 5');
		expect(param.scrub?.bound()).toBeNull();

		// Sub-threshold delta changes nothing.
		expect(param.scrub?.step(-30)).toBe(false);
		expect(param.get()).toBe(5);

		// Reaching 60px up (+1 category).
		expect(param.scrub?.step(-30)).toBe(true);
		expect(param.get()).toBe(6);
		expect(param.scrub?.readout()).toBe('top 6');

		// Push to max (8) and verify bound + readout + no scroll debt at bound.
		expect(param.scrub?.step(-120)).toBe(true);
		expect(param.get()).toBe(8);
		expect(param.scrub?.bound()).toBe('max');
		expect(param.scrub?.readout()).toBe('top 8 · all');
		expect(param.scrub?.step(-180)).toBe(false);
		expect(param.get()).toBe(8);

		// Immediately moves down on reversal without unwinding bound debt.
		expect(param.scrub?.step(60)).toBe(true);
		expect(param.get()).toBe(7);

		// Push to min (1).
		expect(param.scrub?.step(600)).toBe(true);
		expect(param.get()).toBe(1);
		expect(param.scrub?.bound()).toBe('min');
		expect(param.scrub?.readout()).toBe('top 1 · min');

		// Live max updates when identity changes.
		total = 15;
		expect(param.range?.max).toBe(15);
	});

	it('topN SQL apply reads MarkConfig.getParam without mutating the transform', () => {
		const t = topN(5);
		const baseQuery = Query.from('sales')
			.select({ x: column('category'), y: sum('revenue') })
			.groupby('category');
		const sqlDefault = t
			.apply(baseQuery, { markType: 'bary', table: 'sales', x: 'x', y: 'y' })
			.toString();
		const sqlOverridden = t
			.apply(baseQuery, {
				markType: 'bary',
				table: 'sales',
				x: 'x',
				y: 'y',
				getParam: <T extends number | string>(id: string, base: T): T =>
					(id === 'topN.n' ? 9 : base) as T
			})
			.toString();

		expect(sqlDefault).toContain('<= 5');
		expect(sqlOverridden).toContain('<= 9');
		expect(t.spec?.n).toBe(5);
	});
});

describe('createRollingAvgParams', () => {
	it('exposes scrubbable rollingAvg.window and option-cycling rollingAvg.mode', () => {
		const s = store();
		const node = new RollingAvgNode('value', 'day', null, 3, 'centered');
		const [win, mode] = createRollingAvgParams({
			node,
			getParam: s.getParam,
			setParam: s.setParam
		});

		expect(win.id).toBe('rollingAvg.window');
		expect(win.get()).toBe(3);
		expect(win.summary?.()).toBe('±3');
		expect(mode.id).toBe('rollingAvg.mode');
		expect(mode.options).toEqual(['centered', 'trailing', 'leading']);

		// Scroll down (+60) increases window (smoother).
		expect(win.scrub?.step(60)).toBe(true);
		expect(win.get()).toBe(4);
		expect(win.scrub?.readout()).toBe('rolling avg 4, centered');

		// Change mode via palette setter.
		mode.set('trailing');
		expect(mode.get()).toBe('trailing');
		expect(win.summary?.()).toBe('←4');
		expect(win.scrub?.readout()).toBe('rolling avg 4, trailing');

		// Scroll up to 0 hits min bound.
		expect(win.scrub?.step(-240)).toBe(true);
		expect(win.get()).toBe(0);
		expect(win.scrub?.bound()).toBe('min');
		expect(win.scrub?.readout()).toBe('rolling avg off');
		expect(win.summary?.()).toBeNull();
	});
});

describe('createOpacityParam', () => {
	function opacity(base: number) {
		const overrides = new Map<string, number | string>();
		const param = createOpacityParam({
			getBase: () => base,
			getParam: <T extends number | string>(id: string, b: T) => (overrides.get(id) as T) ?? b,
			setParam: (id, value, b) => {
				if (value === b) overrides.delete(id);
				else overrides.set(id, value);
			}
		});
		return { param, overrides };
	}

	it('steps by ratios: down (coarser) more opaque up to 1, up (finer) fainter', () => {
		const { param } = opacity(0.2);
		expect(param.scrub!.step(60)).toBe(true);
		expect(param.get()).toBe(0.25);
		expect(param.scrub!.step(-60)).toBe(true);
		expect(param.scrub!.step(-60)).toBe(true);
		expect(param.get()).toBe(0.16);
	});

	it('is at its bound opaque at 1 and faintest at OPACITY_MIN, and says so', () => {
		const { param } = opacity(0.2);
		for (let i = 0; i < 20; i++) param.scrub!.step(60);
		expect(param.get()).toBe(OPACITY_MAX);
		expect(param.scrub!.bound()).toBe('max');
		expect(param.scrub!.step(60)).toBe(false);
		expect(param.scrub!.readout()).toBe('opacity 1 · opaque');
		for (let i = 0; i < 40; i++) param.scrub!.step(-60);
		expect(param.get()).toBe(OPACITY_MIN);
		expect(param.scrub!.bound()).toBe('min');
		expect(param.scrub!.readout()).toBe('opacity 0.02 · faintest');
	});

	it('says which bound a wheel step pushes toward: coarser (down) is opaque', () => {
		const { param } = opacity(1);
		expect(param.scrub!.bound()).toBe('max');
		expect(param.scrub!.towards!(30)).toBe('max');
		// A step away from opaque, not yet a change: no push past it.
		expect(param.scrub!.towards!(-30)).toBe('min');
		expect(param.scrub!.step(-30)).toBe(false);
	});

	it('waits for a step’s worth of scroll, and writes no override back at its base', () => {
		const { param, overrides } = opacity(0.2);
		expect(param.scrub!.step(30)).toBe(false);
		expect(param.scrub!.step(30)).toBe(true);
		param.set(0.2);
		expect(overrides.size).toBe(0);
	});
});
