import { describe, expect, it } from 'vitest';
import {
	categoricalChannels,
	channelRoles,
	isCategoricalType,
	SERIES_CHANNEL,
	setupScalesReady
} from './channel-roles';

const LINEAR = { xScaleType: 'linear', yScaleType: 'linear', ordinalColor: false, faceted: false };

describe('channelRoles', () => {
	it('defaults to fill and r, with no series', () => {
		expect(channelRoles({})).toEqual({
			color: 'fill',
			size: 'r',
			series: null,
			ownSeries: null,
			seriesScale: false
		});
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
		const roles = channelRoles({ colorChannel: 'stroke', _orderConfig: { seriesChannel: 'by' } });
		expect(roles.series).toBe('by');
		expect(roles.ownSeries).toBe('by');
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
	const roles = channelRoles({ colorChannel: 'stroke', _orderConfig: { seriesChannel: 'by' } });

	it('is nothing but a series of its own on a continuous, uncoloured, unfaceted chart', () => {
		expect(categoricalChannels(channelRoles({}), LINEAR)).toEqual([]);
		expect(categoricalChannels(roles, LINEAR)).toEqual(['by']);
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
		).toEqual(['x', 'y', 'stroke', 'by', '__facet']);
	});

	it('does not name the series twice when it is the colour', () => {
		const shared = channelRoles({ _orderConfig: { seriesChannel: 'fill' } });
		expect(categoricalChannels(shared, { ...LINEAR, ordinalColor: true })).toEqual(['fill']);
	});
});

describe('what a coloured mark waits for, and its series ids (0.11.0: bars never drew)', () => {
	// A bar coloured by a field: its series is the fill, for a stack's order,
	// and it attaches no series scale.
	const bar = channelRoles({ _orderConfig: { seriesChannel: 'fill' } });
	// A line coloured by its stroke, and one with a `by`: both attach one.
	const line = channelRoles({
		colorChannel: 'stroke',
		_orderConfig: { seriesChannel: 'stroke' },
		seriesScale: true
	});
	const lineZ = channelRoles({
		colorChannel: 'stroke',
		_orderConfig: { seriesChannel: 'by' },
		seriesScale: true
	});
	const fillSelect = { fill: 'species' };
	const strokeSelect = { stroke: 'year' };

	it('a bar coloured by a field waits for its colour scale only, never a series scale', () => {
		expect(setupScalesReady(bar, fillSelect, false, false)).toBe(false);
		expect(setupScalesReady(bar, fillSelect, true, false)).toBe(true);
	});

	it('a mark with no colour field and no series waits for nothing', () => {
		const plain = channelRoles({});
		expect(setupScalesReady(plain, {}, false, false)).toBe(true);
	});

	it('a line with a series waits for its series scale, as well as its colour', () => {
		expect(setupScalesReady(line, strokeSelect, true, false)).toBe(false);
		expect(setupScalesReady(line, strokeSelect, true, true)).toBe(true);
		expect(setupScalesReady(lineZ, { by: 'sensor' }, false, false)).toBe(false);
		expect(setupScalesReady(lineZ, { by: 'sensor' }, false, true)).toBe(true);
	});

	it('a line with a constant colour and no by has no series: it waits for none', () => {
		const constant = channelRoles({
			colorChannel: 'stroke',
			_orderConfig: { seriesChannel: null },
			seriesScale: true
		});
		expect(setupScalesReady(constant, {}, false, false)).toBe(true);
	});

	const continuous = { ...LINEAR, ordinalColor: false, continuousColor: true };

	it('a line with a continuous stroke takes its series ids on their own channel', () => {
		expect(categoricalChannels(line, continuous)).toEqual([SERIES_CHANNEL]);
	});

	it('a bar with a continuous fill takes none: no dim of every value for an order', () => {
		expect(categoricalChannels(bar, continuous)).toEqual([]);
	});

	it('an ordinal colour carries the ids itself, for a bar and a line alike', () => {
		const ordinal = { ...LINEAR, ordinalColor: true };
		expect(categoricalChannels(bar, ordinal)).toEqual(['fill']);
		expect(categoricalChannels(line, ordinal)).toEqual(['stroke']);
	});
});
