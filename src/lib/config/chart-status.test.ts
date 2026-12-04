import { describe, expect, it } from 'vitest';
import { ChartConfig, type ChartProblem } from './ChartConfig.svelte';

// Each status is read ONCE a chart here. Vitest compiles `.svelte.ts` for the
// server, where a derived is worked out on its first read and kept: a second
// read after a change would see the first answer. In a browser it follows.

const fatal: ChartProblem = {
	markId: 'bar-1',
	kind: 'setup',
	severity: 'fatal',
	message: 'draws nothing: its setup failed.'
};
const facet: ChartProblem = {
	markId: null,
	kind: 'facet',
	severity: 'fatal',
	message: 'too many categories to facet by.'
};

describe('a chart’s status', () => {
	it('starts loading, with no problem', () => {
		const { status } = new ChartConfig();
		expect(status.loading).toBe(true);
		expect(status.problems).toEqual([]);
	});

	it('is one object for the chart’s life, read when asked', () => {
		const config = new ChartConfig();
		const { status } = config;
		config.entrance.open();
		config.report(fatal);
		expect(config.status).toBe(status);
		expect(status.loading).toBe(false);
		expect(status.problems).toEqual([fatal]);
	});
});

describe('loading', () => {
	it('ends when the chart’s entrance gate opens: its last mark has its first data', () => {
		const waiting = new ChartConfig();
		waiting.entrance.hold('bar-1');
		waiting.entrance.hold('line-1');
		waiting.entrance.release('bar-1');
		expect(waiting.status.loading).toBe(true);
		waiting.entrance.destroy();

		const landed = new ChartConfig();
		landed.entrance.hold('bar-1');
		landed.entrance.hold('line-1');
		landed.entrance.release('bar-1');
		landed.entrance.release('line-1');
		expect(landed.status.loading).toBe(false);
	});

	it('ends for a chart whose only mark fails: it has nothing to wait for', () => {
		const config = new ChartConfig();
		config.entrance.hold('bar-1');
		config.report(fatal);
		expect(config.status.loading).toBe(false);
	});

	it('does not start again: the gate opens once', () => {
		const config = new ChartConfig();
		config.entrance.open();
		config.entrance.hold('late-1');
		expect(config.status.loading).toBe(false);
	});

	it('is the container’s to say where it knows better than the gate', () => {
		// A faceted chart before its categories are known: no mark has mounted
		// in a cell, and the gate may well be open.
		const discovering = new ChartConfig();
		discovering.describe({ loading: () => true, problems: () => [] });
		discovering.entrance.open();
		expect(discovering.status.loading).toBe(true);

		// Refused: it will never load, whatever its gate holds.
		const refused = new ChartConfig();
		refused.describe({ loading: () => false, problems: () => [] });
		refused.entrance.hold('bar-1');
		expect(refused.status.loading).toBe(false);
	});

	it('is the gate’s again once the container has nothing to add', () => {
		const held = new ChartConfig();
		held.describe({ loading: () => null, problems: () => [] });
		held.entrance.hold('bar-1');
		expect(held.status.loading).toBe(true);

		const open = new ChartConfig();
		open.describe({ loading: () => null, problems: () => [] });
		open.entrance.open();
		expect(open.status.loading).toBe(false);
	});
});

describe('the status’s problems', () => {
	it('are the marks’ own list while the chart itself has none: the same array', () => {
		const config = new ChartConfig();
		config.describe({ loading: () => null, problems: () => [] });
		config.report(fatal);
		expect(config.status.problems).toBe(config.problems);
	});

	it('put the chart’s own problem first', () => {
		const config = new ChartConfig();
		config.describe({ loading: () => null, problems: () => [facet] });
		config.report(fatal);
		expect(config.status.problems).toEqual([facet, fatal]);
	});

	it('leave the marks’ list as it was: the chart’s own problem is not a mark’s', () => {
		const config = new ChartConfig();
		config.describe({ loading: () => null, problems: () => [facet] });
		expect(config.problems).toEqual([]);
		expect(config.status.problems).toEqual([facet]);
	});
});
