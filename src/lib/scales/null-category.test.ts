import { describe, it, expect } from 'vitest';
import { BandScaleState } from './BandScaleState.svelte';
import { FieldIdentity, type DimValue } from '$lib/query-engine/categorical-identity';

/**
 * NULL is a category like any other, whichever comes first: a mark's
 * categories or the field's identity. The two are asked for in parallel, and
 * a plain bar's or a facet's categories can land before the identity does.
 */
describe('the NULL category of a band axis', () => {
	const scale = () => new BandScaleState('f', [], { sourceField: 'f' });

	for (const values of [
		['a', 'b', null],
		[2020, 2021, null],
		[Date.UTC(2024, 2, 1), null]
	] as DimValue[][]) {
		it(`is there in either order (${typeof values[0]}s)`, () => {
			for (const identityFirst of [true, false]) {
				const s = scale();
				const identity = new FieldIdentity(values, 'f');
				if (identityFirst) s.setIdentity(identity);
				s.addMark(values, 'm');
				s.updateDomainFromExtents();
				expect(s.effectiveDomain).toEqual(values);
				s.setIdentity(identity);
				expect(s.effectiveDomain).toEqual(values);
				expect([...s.displayOrder]).toEqual(values.map((_, i) => i));
			}
		});
	}

	it('keeps its place in an explicit domain', () => {
		const s = scale();
		s.addMark(['b', null, 'a'], 'm', { explicit: true });
		s.updateDomainFromExtents();
		s.setIdentity(new FieldIdentity(['a', 'b', null], 'f'));
		expect(s.effectiveDomain).toEqual(['b', null, 'a']);
	});

	it('is not made up: a mark that leaves it out has none', () => {
		const s = scale();
		s.addMark(['a', 'b'], 'm');
		s.updateDomainFromExtents();
		s.setIdentity(new FieldIdentity(['a', 'b', null], 'f'));
		expect(s.effectiveDomain).toEqual(['a', 'b']);
	});
});
