import { describe, it, expect } from 'vitest';
import { resolveFitDomain } from './fit-domain';

describe('resolveFitDomain', () => {
	it('no fit for false or unset', () => {
		expect(resolveFitDomain(false, 'y')).toBeNull();
		expect(resolveFitDomain(undefined, 'x')).toBeNull();
	});

	it('true and settle: the default axis, settling', () => {
		expect(resolveFitDomain(true, 'x')).toEqual({ axis: 'x', mode: 'settle' });
		expect(resolveFitDomain('settle', 'y')).toEqual({ axis: 'y', mode: 'settle' });
	});

	it('live: the default axis, on every result', () => {
		expect(resolveFitDomain('live', 'x')).toEqual({ axis: 'x', mode: 'live' });
	});

	it('an axis named is taken as given, settling', () => {
		expect(resolveFitDomain('x', 'y')).toEqual({ axis: 'x', mode: 'settle' });
		expect(resolveFitDomain('y', 'x')).toEqual({ axis: 'y', mode: 'settle' });
	});

	it('an object: either part, the other defaulted', () => {
		expect(resolveFitDomain({ mode: 'live' }, 'x')).toEqual({ axis: 'x', mode: 'live' });
		expect(resolveFitDomain({ axis: 'y' }, 'x')).toEqual({ axis: 'y', mode: 'settle' });
		expect(resolveFitDomain({ axis: 'x', mode: 'live' }, 'y')).toEqual({
			axis: 'x',
			mode: 'live'
		});
	});
});
