import { describe, expect, it } from 'vitest';
import type { LegendDeclaration } from '$lib/components/charts/declarations.svelte';
import type { ColorScaleState } from '$lib/scales/ColorScaleState.svelte';
import { ScaleRegistry } from '$lib/scales/ScaleRegistry.svelte';
import { figureLegends, plainLegend, scaleKey, type ChartColors } from './figure-legends';

const scale = (field: string, isOrdinal = true) =>
	({ field, isOrdinal }) as unknown as ColorScaleState;
const carrier = scale('carrier');
const month = scale('month');

interface Wrote {
	title?: string;
	selection?: string;
	position?: 'top' | 'right';
}
/** A `<Legend>` as its chart declares it. */
function legend(of: ColorScaleState | null, { title, selection, position = 'top' }: Wrote = {}) {
	return {
		position,
		scale: of,
		followsAxis: false,
		view: () => ({ scaleState: of, field: of?.field ?? null, title, selection })
	} as unknown as LegendDeclaration;
}
const chart = (scales: ColorScaleState[], ...legends: LegendDeclaration[]): ChartColors => ({
	scales: new Set(scales.map(scaleKey)),
	legends: legends.flatMap((l) => plainLegend(l) ?? [])
});
const titles = (charts: ChartColors[]) =>
	figureLegends(charts).map((l) => l.view.title ?? l.view.field);

describe('the legends a figure draws', () => {
	it('are of a scale two of its charts colour by, where one has a legend', () => {
		expect(titles([chart([carrier], legend(carrier)), chart([carrier])])).toEqual(['carrier']);
		expect(titles([chart([carrier]), chart([carrier], legend(carrier))])).toEqual(['carrier']);
		expect(titles([chart([carrier]), chart([carrier])])).toEqual([]);
	});

	it('are not of a scale one chart colours by, whatever its marks and legends', () => {
		const one = chart([carrier, carrier], legend(carrier), legend(carrier));
		expect(titles([one, chart([month])])).toEqual([]);
	});

	it('are one a scale, as the first wrote it, and one a selection', () => {
		const charts = [
			chart([carrier], legend(carrier, { title: 'first', position: 'right' })),
			chart([carrier], legend(carrier, { title: 'second' })),
			chart([carrier], legend(carrier, { title: 'other', selection: 'g' }))
		];
		expect(titles(charts)).toEqual(['first', 'other']);
		expect(figureLegends(charts).map((l) => l.position)).toEqual(['right', 'top']);
	});

	it('tell a ramp from swatches on one field', () => {
		const ramp = scale('carrier', false);
		expect(titles([chart([carrier], legend(carrier)), chart([ramp], legend(ramp))])).toEqual([]);
	});

	it('are the same over two scales of one field: one goes with its last chart, another comes back', () => {
		const again = scale('carrier');
		const [drawn] = figureLegends([chart([again], legend(again)), chart([carrier])]);
		expect(drawn.key).toBe(plainLegend(legend(carrier))!.key);
		expect(drawn.view.scaleState).toBe(again);
	});

	it('are none while a scale is not known', () => {
		expect(plainLegend(legend(null))).toBeNull();
	});
});

it('the registry says which charts wait for a colour scale, for as long as any mark does', () => {
	const registry = new ScaleRegistry();
	const first = registry.awaitColor('c');
	const second = registry.awaitColor('c');
	expect([registry.awaitsColor('c'), registry.awaitsColor('d')]).toEqual([true, false]);
	first();
	expect(registry.awaitsColor('c')).toBe(true);
	second();
	expect(registry.awaitsColor('c')).toBe(false);
});
