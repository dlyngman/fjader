import { describe, expect, it } from 'vitest';
import { categoricalChannels, channelRoles, isCategoricalType } from './channel-roles';

const LINEAR = { xScaleType: 'linear', yScaleType: 'linear', ordinalColor: false, faceted: false };

describe('channelRoles', () => {
	it('defaults to fill and r, with no series', () => {
		expect(channelRoles({})).toEqual({ color: 'fill', size: 'r', series: null, ownSeries: null });
	});

	it("takes the mark's own colour and size channels", () => {
		const roles = channelRoles({ colorChannel: 'stroke', sizeChannel: 'strokeWidth' });
		expect(roles.color).toBe('stroke');
		expect(roles.size).toBe('strokeWidth');
	});

	it('has no series of its own when the series is the colour channel', () => {
		const roles = channelRoles({
			colorChannel: 'stroke',
			_orderConfig: { seriesChannel: 'stroke' }
		});
		expect(roles.series).toBe('stroke');
		expect(roles.ownSeries).toBeNull();
	});

	it('has one on a separate channel', () => {
		const roles = channelRoles({ colorChannel: 'stroke', _orderConfig: { seriesChannel: 'z' } });
		expect(roles.series).toBe('z');
		expect(roles.ownSeries).toBe('z');
	});

	it('has none for an order config without a series', () => {
		expect(channelRoles({ _orderConfig: { seriesChannel: null } }).ownSeries).toBeNull();
	});
});

describe('isCategoricalType', () => {
	it('is a band or a point scale', () => {
		expect(isCategoricalType('band')).toBe(true);
		expect(isCategoricalType('point')).toBe(true);
		for (const type of ['linear', 'log', 'time', '', null, undefined]) {
			expect(isCategoricalType(type)).toBe(false);
		}
	});
});

describe('categoricalChannels', () => {
	const roles = channelRoles({ colorChannel: 'stroke', _orderConfig: { seriesChannel: 'z' } });

	it('is nothing but a series of its own on a continuous, uncoloured, unfaceted chart', () => {
		expect(categoricalChannels(channelRoles({}), LINEAR)).toEqual([]);
		expect(categoricalChannels(roles, LINEAR)).toEqual(['z']);
	});

	it('is each band or point axis', () => {
		expect(categoricalChannels(channelRoles({}), { ...LINEAR, xScaleType: 'band' })).toEqual(['x']);
		expect(
			categoricalChannels(channelRoles({}), { ...LINEAR, xScaleType: 'point', yScaleType: 'band' })
		).toEqual(['x', 'y']);
	});

	it('is the colour channel only under an ordinal colour scale', () => {
		expect(categoricalChannels(channelRoles({}), { ...LINEAR, ordinalColor: true })).toEqual([
			'fill'
		]);
	});

	it('is x, y, the colour, the series, the facet, in that order', () => {
		expect(
			categoricalChannels(roles, {
				xScaleType: 'band',
				yScaleType: 'band',
				ordinalColor: true,
				faceted: true
			})
		).toEqual(['x', 'y', 'stroke', 'z', '__facet']);
	});

	it('does not name the series twice when it is the colour', () => {
		const shared = channelRoles({ _orderConfig: { seriesChannel: 'fill' } });
		expect(categoricalChannels(shared, { ...LINEAR, ordinalColor: true })).toEqual(['fill']);
	});
});
