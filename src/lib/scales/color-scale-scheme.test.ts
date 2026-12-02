import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ColorScaleState } from './ColorScaleState.svelte';
import { sampleSchemeColors } from './color-utils';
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

	it('samples inside the ramp, its ends left out', () => {
		const four = sampleSchemeColors('blues', 4)!;
		expect(four).toHaveLength(4);
		expect(new Set(four).size).toBe(4);
		expect(sampleSchemeColors('tableau10', 4)).toBeNull();
	});
});
