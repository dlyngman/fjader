import { expect, it } from 'vitest';
import { ChartConfig } from '$lib/config';
import { exportSpec } from './export';

/** A chart's margins as its container registers them: `given`, over its `own` defaults. */
function marginOf(given: Record<string, number>, own?: Record<string, number>) {
	const config = new ChartConfig();
	const usual = { top: 30, right: 50, bottom: 35, left: 75 };
	const base = { ...usual, ...own };
	if (own) config.defaultMargin = () => base;
	const at = { ...base, ...given };
	config.registerChart({
		marginTop: () => at.top,
		marginRight: () => at.right,
		marginBottom: () => at.bottom,
		marginLeft: () => at.left
	});
	return exportSpec(config).margin;
}

it('an export says the margins that were given, not those a figure chose', () => {
	expect(marginOf({})).toBeUndefined();
	expect(marginOf({ left: 100 })).toEqual({ left: 100 });
	expect(marginOf({}, { top: 14, right: 24 })).toBeUndefined();
	expect(marginOf({ right: 50 }, { top: 14, right: 24 })).toEqual({ right: 50 });
});
