import { describe, expect, it } from 'vitest';
import { tableFromArrays } from '@uwdata/flechette';
import { ArrowDataAccessor } from '$lib/data/DataAccessor';
import { binEdgeAlias } from '$lib/sql/bin';
import { exactAlias } from '$lib/sql/double-column';
import { pickedRow } from './picked-row';

const accessor = (columns: Record<string, unknown>) =>
	new ArrowDataAccessor(tableFromArrays(columns as never) as never);

describe('a picked row', () => {
	it('is its columns by channel, a measure in full, the query’s own left out', () => {
		const data = accessor({
			x: Float32Array.of(0, 1),
			y2: Float32Array.of(20_000_001, 20_000_003),
			[exactAlias('y2')]: Float64Array.of(20_000_001, 20_000_003),
			__dplot_rank: Float32Array.of(1, 2)
		});
		expect(pickedRow({ data, origins: {} }, 1).row).toEqual({ x: 1, y2: 20_000_003 });
		// What the drawn column holds of it.
		expect(data.getColumn('y2')![1]).not.toBe(20_000_003);
	});

	it('keeps the drawn NaN of a measure with no value', () => {
		const data = accessor({
			y: Float32Array.of(NaN),
			[exactAlias('y')]: Float64Array.of(NaN)
		});
		expect(pickedRow({ data, origins: {} }, 0).row.y).toBeNaN();
	});

	it('counts a time channel from the scale’s origin: a bin’s edge by its own column', () => {
		const data = accessor({
			x1: Float32Array.of(5),
			[binEdgeAlias('x1')]: Float64Array.of(1_000_005.25),
			y1: Float32Array.of(7),
			fill: Float32Array.of(3)
		});
		expect(pickedRow({ data, origins: { x: 1_000_000, y: 500 } }, 0).row).toEqual({
			x1: 1_000_005.25,
			y1: 507,
			fill: 3
		});
	});

	it('reads what a JS transform laid over the result', () => {
		const data = accessor({ spread: Float32Array.of(1) }).withOverlays({
			spread: Float32Array.of(9)
		});
		expect(pickedRow({ data, origins: {} }, 0).row).toEqual({ spread: 9 });
	});
});
