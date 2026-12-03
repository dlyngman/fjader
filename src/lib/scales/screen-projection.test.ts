import { describe, it, expect } from 'vitest';
import { BandScaleState } from './BandScaleState.svelte';
import { LinearScaleState } from './LinearScaleState.svelte';
import { TimeScaleState } from './TimeScaleState.svelte';

/**
 * scaleDataToScreen is how a chart that shares a scale with the hovered one
 * places its synced crosshair: from the shared currentDataPoint, which is
 * whatever invertScreenToData answered on the hovered chart. So the two must
 * be inverses, in each scale's own data units.
 */

describe('BandScaleState.scaleDataToScreen', () => {
	function band(domain: string[]): BandScaleState {
		const s = new BandScaleState('category');
		s.addMark(domain, 'mark-1');
		s.updateDomainFromExtents();
		return s;
	}

	it('puts a slot at its band centre on x', () => {
		const s = band(['a', 'b', 'c']);
		for (let slot = 0; slot < 3; slot++) {
			expect(s.scaleDataToScreen(slot, 300)).toBeCloseTo(s.slotPosition(slot, 300));
		}
		expect(s.scaleDataToScreen(0, 300)!).toBeLessThan(s.scaleDataToScreen(2, 300)!);
	});

	it('runs top-down on y, like the bands', () => {
		const s = band(['a', 'b', 'c']);
		expect(s.scaleDataToScreen(0, 300, true)).toBeCloseTo(s.slotPosition(0, 300));
		expect(s.scaleDataToScreen(0, 300, true)!).toBeLessThan(100);
	});

	it('answers null for a slot the axis does not display', () => {
		const s = band(['a', 'b', 'c']);
		expect(s.scaleDataToScreen(-1, 300)).toBeNull();
		expect(s.scaleDataToScreen(3, 300)).toBeNull();
		expect(s.scaleDataToScreen(Number.NaN, 300)).toBeNull();
	});

	it('round-trips with invertScreenToData on both axes', () => {
		const s = band(['a', 'b', 'c', 'd']);
		for (const isY of [false, true]) {
			for (let slot = 0; slot < 4; slot++) {
				const px = s.scaleDataToScreen(slot, 400, isY)!;
				expect(s.invertScreenToData(px, 400, isY)).toBe(slot);
			}
		}
	});
});

describe('continuous scaleDataToScreen', () => {
	function onScreen<T extends LinearScaleState>(scale: T, lo: number, hi: number): T {
		scale.entered = true;
		scale.domain.set([lo, hi], { instant: true });
		return scale;
	}

	const scales: [string, () => LinearScaleState][] = [
		['linear', () => onScreen(new LinearScaleState('x'), -20, 80)],
		[
			'time',
			() => onScreen(new TimeScaleState('t', [0, 1], 'time', [0.001, 1000], {}, null), 0, 86400)
		]
	];

	for (const [name, make] of scales) {
		it(`${name}: round-trips with invertScreenToData on both axes`, () => {
			const s = make();
			for (const isY of [false, true]) {
				for (const px of [0, 37.5, 150, 300]) {
					const dp = s.invertScreenToData(px, 300, isY);
					expect(s.scaleDataToScreen(dp, 300, isY)).toBeCloseTo(px, 6);
				}
			}
		});

		it(`${name}: a shared data point lands proportionally in a differently sized chart`, () => {
			const s = make();
			const dp = s.invertScreenToData(75, 300, false);
			expect(s.scaleDataToScreen(dp, 600, false)).toBeCloseTo(150, 6);
			const dpY = s.invertScreenToData(75, 300, true);
			expect(s.scaleDataToScreen(dpY, 600, true)).toBeCloseTo(150, 6);
		});
	}
});
