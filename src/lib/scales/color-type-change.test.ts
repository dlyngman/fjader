/**
 * A mark's colour channel changing its type after mount (sequential to
 * diverging, say) keeps its one continuous scale per field, with the domain
 * the mark's setup gave it: the registry does not start another scale for the
 * new type, which would have no domain and draw nothing.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ScaleRegistry } from './ScaleRegistry.svelte';
import type { ColorScaleState } from './ColorScaleState.svelte';
import { THEME_SCHEME } from './theme';

let log: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
	log = vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => log.mockRestore());

const colour = (reg: ScaleRegistry, config: Record<string, unknown>) =>
	reg.getOrCreateScale('v', 'color', config, 'chart-1') as ColorScaleState;

describe('a colour scale whose type changes', () => {
	it('is the same scale, with its domain, for sequential and diverging', () => {
		const reg = new ScaleRegistry();
		const sequential = colour(reg, { type: 'sequential' });
		sequential.setDomain([-0.2, 1]);
		const diverging = colour(reg, { type: 'diverging' });
		expect(diverging).toBe(sequential);
		expect(diverging.domain).toEqual([-0.2, 1]);
	});

	it('takes the theme’s default scheme for the new type, and is that type', () => {
		// A theme with a diverging ramp. With none, the diverging default is
		// viridis (FjaderTheme.diverging), a sequential ramp, which then decides.
		const reg = new ScaleRegistry({ diverging: 'rdbu' });
		const s = colour(reg, { type: 'sequential' });
		s.setDomain([-0.2, 1]);
		expect(s.scheme).toBe(THEME_SCHEME.sequential);
		expect(s.scaleType).toBe('sequential');
		s.setTransform('diverging');
		expect(s.scheme).toBe(THEME_SCHEME.diverging);
		expect(s.scaleType).toBe('diverging');
		// And back.
		s.setTransform('sequential');
		expect(s.scheme).toBe(THEME_SCHEME.sequential);
		expect(s.scaleType).toBe('sequential');
	});

	it('keeps a scheme a mark named, whose own type still decides', () => {
		const reg = new ScaleRegistry();
		const s = colour(reg, { type: 'sequential', scheme: 'blues' });
		s.setTransform('diverging');
		expect(s.scheme).toBe('blues');
		expect(s.scaleType).toBe('sequential');
	});

	it('leaves an ordinal scale alone: a categorical channel declares no type', () => {
		const reg = new ScaleRegistry();
		const s = colour(reg, { type: 'ordinal' });
		const scheme = s.scheme;
		s.setTransform('sequential');
		expect(s.isOrdinal).toBe(true);
		expect(s.scheme).toBe(scheme);
	});
});
