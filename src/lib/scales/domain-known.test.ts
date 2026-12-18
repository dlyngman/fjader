import { describe, it, expect } from 'vitest';
import { LinearScaleState } from './LinearScaleState.svelte';
import { TimeScaleState } from './TimeScaleState.svelte';
import { LogScaleState } from './LogScaleState.svelte';

/**
 * A scale's domain is known once it is the data's, not the constructor's
 * placeholder ([0, 100]): what a chart waits for before drawing through a
 * scale a table switch just made (GPUCoordinator #chartWaitsForDomains).
 */
describe('a scale whose domain is known', () => {
	it('is not, until its first extent lands', () => {
		const s = new LinearScaleState('y');
		expect(s.domainKnown).toBe(false);
		// Entered (a scale swapped in after its chart entered) is not enough.
		s.entered = true;
		expect(s.domainKnown).toBe(false);
		s.addMark([13, 87], 'mark-1', { instant: true });
		expect(s.domainKnown).toBe(true);
	});

	it('is, from an extent equal to the placeholder: it is still the data’s', () => {
		const s = new LinearScaleState('y');
		s.addMark([0, 100], 'mark-1', { instant: true });
		expect(s.domainKnown).toBe(true);
	});

	it('stays so when its marks leave: the domain stays as it was', () => {
		const s = new LinearScaleState('y');
		s.addMark([13, 87], 'mark-1', { instant: true });
		s.removeMark('mark-1');
		expect(s.domainKnown).toBe(true);
	});

	it('is, with both ends pinned and no data', () => {
		const s = new LinearScaleState('y');
		s.setPinnedDomain([0, 1]);
		expect(s.domainKnown).toBe(true);
		const one = new LinearScaleState('y');
		one.setPinnedDomain([0, null]);
		expect(one.domainKnown).toBe(false);
	});

	it('is not, with pins the scale cannot take: a log axis pinned at 0', () => {
		const s = new LogScaleState('y');
		s.setPinnedDomain([0, 100]);
		expect(s.domainKnown).toBe(false);
		s.setPinnedDomain([1, 100]);
		expect(s.domainKnown).toBe(true);
	});

	it('is, driven by another scale (useXSelection)', () => {
		const s = new LinearScaleState('x');
		s.setExternalDomain(5, 10);
		expect(s.domainKnown).toBe(true);
	});

	it('on a time axis too', () => {
		const s = new TimeScaleState('t', [0, 1], 'time', [1, 1e12], {}, null);
		expect(s.domainKnown).toBe(false);
		s.addDatetimeExtent([new Date(Date.UTC(2024, 0, 1)), new Date(Date.UTC(2025, 0, 1))], 'm', {
			instant: true
		});
		expect(s.domainKnown).toBe(true);
	});
});
