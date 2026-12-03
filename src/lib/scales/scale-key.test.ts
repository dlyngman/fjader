/**
 * Which scale an axis uses (scaleKeyFor), and the facet cells' hold on it
 * (FacetCellScales).
 */
import { describe, it, expect } from 'vitest';
import { scaleKeyFor, canonicalKey, type AxisSpec } from './scale-key';
import { ScaleRegistry } from './ScaleRegistry.svelte';
import { FacetCellScales } from './FacetCellScales';

const spec = (over: Partial<AxisSpec> = {}): AxisSpec => ({
	chartId: 'c1',
	axis: 'x',
	type: 'linear',
	group: null,
	unshared: false,
	column: 'distance',
	table: 'flights',
	aggregate: false,
	followsSelection: false,
	fitted: false,
	pinned: false,
	config: {},
	...over
});

describe('scaleKeyFor', () => {
	it('shares by table and column', () => {
		expect(scaleKeyFor(spec())).toMatchObject({ name: '"flights"."distance"', owner: null });
		expect(scaleKeyFor(spec({ table: 'trains' })).name).not.toBe(scaleKeyFor(spec()).name);
	});

	it('shares by group, whatever the column, a pin staying in it', () => {
		expect(scaleKeyFor(spec({ group: 'g', pinned: true }))).toMatchObject({
			name: 'group:g',
			owner: null
		});
	});

	it.each([
		['follows a selection, even in a group', { followsSelection: true, group: 'g' }, 'selection'],
		['is fitted, even in a group', { fitted: true, group: 'g' }, 'fit'],
		['xScale={false}', { unshared: true }, 'unshared'],
		['pinned', { pinned: true }, 'pinned'],
		['an aggregate or stacked measure', { aggregate: true }, 'aggregate'],
		['no column', { column: null }, 'no-column']
	] as const)("the chart's own when it %s", (_name, over, owner) => {
		expect(scaleKeyFor(spec(over))).toMatchObject({ name: 'c1:x', owner });
	});

	it('a pinned band axis stays shared by its column (a pin is continuous only)', () => {
		expect(scaleKeyFor(spec({ type: 'band', pinned: true }))).toMatchObject({
			name: '"flights"."distance"',
			owner: null
		});
	});

	it('canonical keys ignore config key order', () => {
		expect(canonicalKey('a', 'band', { padding: 0.1, sourceField: 's' })).toBe(
			canonicalKey('a', 'band', { sourceField: 's', padding: 0.1 })
		);
	});
});

describe('FacetCellScales', () => {
	function setup() {
		const registry = new ScaleRegistry();
		const cells = new FacetCellScales(registry);
		const scaleOf = (name: string, holder: string) =>
			registry.getOrCreateScale(name, 'linear', {}, holder);
		return { registry, cells, scaleOf };
	}

	it('a re-keyed axis lets go of the old scale in every cell', () => {
		const { registry, cells, scaleOf } = setup();
		cells.register(['c1', 'c2'], (axis, cell) => scaleOf(`old-${axis}`, cell));
		expect(registry.findScale('old-x', 'linear')).not.toBeNull();
		cells.register(['c1', 'c2'], (axis, cell) => scaleOf(axis === 'x' ? 'new-x' : 'old-y', cell));
		expect(registry.findScale('old-x', 'linear')).toBeNull();
		expect(registry.findScale('new-x', 'linear')).not.toBeNull();
		expect(registry.findScale('old-y', 'linear')).not.toBeNull();
	});

	it('with x and y on one scale, a re-keyed x keeps the scale y holds', () => {
		const { registry, cells, scaleOf } = setup();
		cells.register(['c1'], (_axis, cell) => scaleOf('both', cell));
		const both = registry.findScale('both', 'linear')!;
		cells.register(['c1'], (axis, cell) => scaleOf(axis === 'x' ? 'x-only' : 'both', cell));
		expect(registry.findScale('both', 'linear')).toBe(both);
		expect(registry.chartsUsing(both)).toEqual(['c1']);
	});

	it('a cell that is gone lets go; the scale lives while another cell holds it', () => {
		const { registry, cells, scaleOf } = setup();
		cells.register(['c1', 'c2'], (axis, cell) => scaleOf(`s-${axis}`, cell));
		const x = registry.findScale('s-x', 'linear')!;
		cells.register(['c1'], (axis, cell) => scaleOf(`s-${axis}`, cell));
		expect(registry.chartsUsing(x)).toEqual(['c1']);
		cells.release();
		expect(registry.findScale('s-x', 'linear')).toBeNull();
	});
});
