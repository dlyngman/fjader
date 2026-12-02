import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ColorScaleState } from './ColorScaleState.svelte';
import { parseColorToRGBA, sampleSchemeColors } from './color-utils';
import type { ScaleRegistry } from './ScaleRegistry.svelte';
import { FieldIdentity } from '$lib/query-engine/categorical-identity';

/**
 * A categorical field keeps its type whatever its scheme: `scheme: 'blues'` on
 * levels samples the ramp into one colour per category. Switching a categorical
 * scale to a ramp scheme made it continuous over its strings, and its gradient
 * found no colour to bake (a TypeError reading `rgb` of null).
 */
describe('a categorical colour scale with a ramp scheme', () => {
	const registry = {
		allocateColorSlot: () => 0,
		allocatePaletteSlot: () => 0,
		allocateRampSlot: () => 0,
		releasePaletteSlot: () => {},
		releaseRampSlot: () => {},
		invalidateChartsUsingScale: () => {}
	} as unknown as ScaleRegistry;
	const LEVELS = ['0', '11+', '1–4', '5–10'];

	let warn: ReturnType<typeof vi.spyOn>;
	beforeEach(() => {
		warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
	});
	afterEach(() => warn.mockRestore());

	it('made with one, samples a colour per category', () => {
		const s = new ColorScaleState(
			{ field: 'level', type: 'ordinal', scheme: 'blues', domain: LEVELS },
			registry,
			null
		);
		// Colours by palette rank, as the GPU draws them (and getColor reads).
		s.setIdentity(new FieldIdentity(LEVELS));
		expect(s.isOrdinal).toBe(true);
		const colors = LEVELS.map((v) => s.getColor(v));
		expect(new Set(colors).size).toBe(LEVELS.length);
	});

	it('switched to one, stays categorical and draws (no continuous ramp over strings)', () => {
		const s = new ColorScaleState(
			{ field: 'level', type: 'ordinal', scheme: 'tableau10', domain: LEVELS },
			registry,
			null
		);
		s.setIdentity(new FieldIdentity(LEVELS));
		expect(() => s.setScheme('blues')).not.toThrow();
		expect(s.isOrdinal).toBe(true);
		expect(new Set(LEVELS.map((v) => s.getColor(v))).size).toBe(LEVELS.length);
	});

	it('draws on the GPU the colours its legend and tooltip read, through a toggle', () => {
		// What the GPU draws: the palette uploaded, at a value's rank.
		let palette: Float32Array = new Float32Array(0);
		const coordinator = {
			addAnimatedSource: () => {},
			removeAnimatedSource: () => {},
			writeColorConfig: () => {},
			writeColorConfigSlotBase: () => {},
			writeColorPalette: (_slot: number, data: Float32Array) => (palette = data),
			writeColorRamp: () => {}
		};
		const PINNED = ['0', '1–4', '5–10', '11+'];
		const SHADES = ['#deebf7', '#9ecae1', '#4292c6', '#08519c'];
		const s = new ColorScaleState(
			{
				field: 'level',
				type: 'ordinal',
				scheme: 'tableau10',
				domain: LEVELS,
				range: SHADES,
				pinnedDomain: PINNED
			},
			{ ...registry, chartsUsing: () => [] } as unknown as ScaleRegistry,
			coordinator as never
		);
		s.setIdentity(new FieldIdentity(LEVELS));
		const agrees = () => {
			for (const value of LEVELS) {
				const rank = s.slots.to[LEVELS.indexOf(value)];
				const gpu = Array.from(palette.slice(rank * 4, rank * 4 + 3)).map((c) =>
					Math.round(c * 255)
				);
				const cpu = parseColorToRGBA(s.getColor(value))
					.slice(0, 3)
					.map((c) => Math.round(c * 255));
				expect(gpu).toEqual(cpu);
			}
		};
		agrees();
		// The pin switched off, as MarkColor does it: the scheme, then the range.
		s.setScheme('blues');
		s.setRange(null, null);
		agrees();
		// And on again.
		s.setRange(SHADES, PINNED);
		agrees();
	});

	it('a numeric field takes its scheme’s type: a diverging scheme is diverging, made or switched', () => {
		const numeric = (scheme: string) =>
			new ColorScaleState(
				{ field: 'delay', type: 'sequential', scheme, domain: [-10, 0, 40] },
				registry,
				null
			);
		const switched = numeric('viridis');
		switched.setScheme('rdbu');
		expect(switched.scaleType).toBe('diverging');
		expect(numeric('rdbu').scaleType).toBe('diverging');
		// The categorical field, by contrast, stays categorical.
		const levels = new ColorScaleState(
			{ field: 'level', type: 'ordinal', scheme: 'tableau10', domain: LEVELS },
			registry,
			null
		);
		levels.setScheme('blues');
		expect(levels.scaleType).toBe('ordinal');
	});

	it('a transform type is kept, its render type from the scheme', () => {
		const s = new ColorScaleState(
			{ field: 'n', type: 'log', scheme: 'viridis', domain: [1, 1000] },
			registry,
			null
		);
		expect(s.scaleType).toBe('log');
		expect(s.isContinuous).toBe(true);
	});

	it('knows Observable Plot’s BuRd and BuYlRd: diverging, RdBu and RdYlBu reversed', () => {
		const s = new ColorScaleState(
			{ field: 'anomaly', type: 'sequential', scheme: 'BuRd', domain: [-1, 0, 1] },
			registry,
			null
		);
		expect(s.scaleType).toBe('diverging');
		expect(sampleSchemeColors('BuRd', 1)).toEqual(sampleSchemeColors('RdBu', 1));
		expect(sampleSchemeColors('BuRd', 3)).toEqual([...sampleSchemeColors('RdBu', 3)!].reverse());
		expect(sampleSchemeColors('BuYlRd', 3)).toEqual(
			[...sampleSchemeColors('RdYlBu', 3)!].reverse()
		);
	});

	it('samples inside the ramp, its ends left out', () => {
		const four = sampleSchemeColors('blues', 4)!;
		expect(four).toHaveLength(4);
		expect(new Set(four).size).toBe(4);
		expect(sampleSchemeColors('tableau10', 4)).toBeNull();
	});
});
