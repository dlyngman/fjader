import { describe, expect, it } from 'vitest';
import {
	SETUP_ATTACH_STALL_MS,
	SETUP_QUERY_STALL_MS,
	setupStallMessage,
	setupStallThreshold
} from './setup-stall';
import { channelRoles, setupWaitsFor } from './channel-roles';

describe('what a setup waits for (setupWaitsFor)', () => {
	const bar = channelRoles({ _orderConfig: { seriesChannel: 'fill' } });
	const line = channelRoles({
		colorChannel: 'stroke',
		_orderConfig: { seriesChannel: 'stroke' },
		seriesScale: true
	});

	it('its colour scale, while a colour field has none attached', () => {
		expect(setupWaitsFor(bar, { fill: 'species' }, false, false)).toBe('colour scale');
		expect(setupWaitsFor(line, { stroke: 'year' }, false, false)).toBe('colour scale');
	});

	it('then a series scale, only for a mark that attaches one', () => {
		expect(setupWaitsFor(line, { stroke: 'year' }, true, false)).toBe('series scale');
		expect(setupWaitsFor(bar, { fill: 'species' }, true, false)).toBeNull();
	});

	it('nothing once both are there, or for a mark that needs neither', () => {
		expect(setupWaitsFor(line, { stroke: 'year' }, true, true)).toBeNull();
		expect(setupWaitsFor(channelRoles({}), {}, false, false)).toBeNull();
	});
});

describe('when a waiting setup says so (setupStallMessage)', () => {
	it('a scale its own channels attach: after a few seconds, as a bug', () => {
		expect(setupStallThreshold('series scale')).toBe(SETUP_ATTACH_STALL_MS);
		expect(setupStallMessage('series scale', SETUP_ATTACH_STALL_MS - 1)).toBeNull();
		const said = setupStallMessage('series scale', SETUP_ATTACH_STALL_MS);
		expect(said).toContain('series scale');
		expect(said).toContain('bug');
	});

	it('its queries: given longer, and not called a bug', () => {
		expect(setupStallMessage('queries', SETUP_ATTACH_STALL_MS)).toBeNull();
		const said = setupStallMessage('queries', SETUP_QUERY_STALL_MS);
		expect(said).toContain('queries');
		expect(said).not.toContain('bug');
	});

	it('the same words however long past it, so the console says it once', () => {
		expect(setupStallMessage('colour scale', 3_000)).toBe(
			setupStallMessage('colour scale', 60_000)
		);
	});
});
