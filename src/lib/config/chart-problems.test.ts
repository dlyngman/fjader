import { describe, expect, it } from 'vitest';
import { ChartConfig, type ChartProblem } from './ChartConfig.svelte';

const problem = (over: Partial<ChartProblem> = {}): ChartProblem => ({
	markId: 'bar-1',
	kind: 'query',
	severity: 'fatal',
	message: 'draws nothing: its query failed.',
	...over
});

describe('a chart’s problems', () => {
	it('are none for a healthy chart: the same empty list, however often it is read', () => {
		const config = new ChartConfig();
		expect(config.problems).toEqual([]);
		expect(config.problems).toBe(config.problems);
		expect(config.problems).toBe(new ChartConfig().problems);
	});

	it('are listed in the order first reported', () => {
		const config = new ChartConfig();
		config.report(problem({ markId: 'bar-1' }));
		config.report(problem({ markId: 'line-1', kind: 'setup' }));
		expect(config.problems.map((p) => p.markId)).toEqual(['bar-1', 'line-1']);
	});

	it('change nothing when the same problem is reported again', () => {
		const config = new ChartConfig();
		config.report(problem());
		const before = config.problems;
		config.report(problem());
		expect(config.problems).toBe(before);
	});

	it('take a new message of the same mark and kind in its predecessor’s place', () => {
		const config = new ChartConfig();
		config.report(problem());
		config.report(problem({ markId: 'line-1' }));
		config.report(problem({ message: 'draws nothing: another reason.' }));
		expect(config.problems).toHaveLength(2);
		expect(config.problems[0].message).toBe('draws nothing: another reason.');
	});

	it('keep two channels of one mark apart, by their kinds', () => {
		const config = new ChartConfig();
		config.report(problem({ kind: 'identity:x' }));
		config.report(problem({ kind: 'identity:y' }));
		expect(config.problems.map((p) => p.kind)).toEqual(['identity:x', 'identity:y']);
	});

	it('lose one when it is resolved, and are the empty list again after the last', () => {
		const config = new ChartConfig();
		const none = config.problems;
		config.report(problem());
		config.report(problem({ kind: 'sort', severity: 'warning' }));
		config.resolve('bar-1', 'query');
		expect(config.problems.map((p) => p.kind)).toEqual(['sort']);
		config.resolve('bar-1', 'sort');
		expect(config.problems).toBe(none);
	});

	it('change nothing when what is resolved was never reported', () => {
		const config = new ChartConfig();
		config.report(problem());
		const before = config.problems;
		config.resolve('bar-1', 'sort');
		config.resolve('line-1', 'query');
		expect(config.problems).toBe(before);
	});

	it('hold a problem of the chart itself, under no mark', () => {
		const config = new ChartConfig();
		config.report(problem({ markId: null, kind: 'facet' }));
		config.resolve(null, 'facet');
		expect(config.problems).toEqual([]);
	});

	it('go with their mark when it leaves', () => {
		const config = new ChartConfig();
		config.report(problem({ markId: 'bar-1' }));
		config.report(problem({ markId: 'line-1' }));
		config.unregisterMark('bar-1');
		expect(config.problems.map((p) => p.markId)).toEqual(['line-1']);
	});
});

describe('what a mark’s rebuilt lifecycle has not said', () => {
	it('is dropped, and what it has said is kept', () => {
		const config = new ChartConfig();
		config.report(problem({ kind: 'query' }));
		config.report(problem({ kind: 'sort', severity: 'warning' }));
		config.report(problem({ markId: 'line-1', kind: 'query' }));
		config.resolveExcept('bar-1', new Set(['sort']));
		expect(config.problems.map((p) => `${p.markId}:${p.kind}`)).toEqual([
			'bar-1:sort',
			'line-1:query'
		]);
	});

	it('changes nothing when every problem of the mark is one it has said', () => {
		const config = new ChartConfig();
		config.report(problem({ kind: 'sort', severity: 'warning' }));
		const before = config.problems;
		config.resolveExcept('bar-1', new Set(['sort', 'tooltip']));
		expect(config.problems).toBe(before);
	});
});

describe('a fatal problem and the chart’s entrance', () => {
	it('releases its mark’s hold, so the marks beside it are not kept waiting', () => {
		const config = new ChartConfig();
		config.entrance.hold('bar-1');
		config.report(problem());
		expect(config.entrance.opened).toBe(true);
	});

	it('leaves the gate to a sibling still loading', () => {
		const config = new ChartConfig();
		config.entrance.hold('bar-1');
		config.entrance.hold('line-1');
		config.report(problem({ markId: 'bar-1' }));
		expect(config.entrance.opened).toBe(false);
		config.entrance.release('line-1');
		expect(config.entrance.opened).toBe(true);
		config.entrance.destroy();
	});

	it('is not released by a warning: the mark still draws, and enters with its data', () => {
		const config = new ChartConfig();
		config.entrance.hold('bar-1');
		config.report(problem({ kind: 'sort', severity: 'warning' }));
		expect(config.entrance.opened).toBe(false);
	});
});
