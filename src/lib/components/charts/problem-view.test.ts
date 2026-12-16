import { describe, expect, it } from 'vitest';
import type { ChartProblem } from '$lib/config';
import { markSubject, MAX_LINES, problemView, type ProblemMark } from './problem-view';

const bars: ProblemMark = { id: 'bary-1', markType: 'bary', table: 'flights' };
const line: ProblemMark = { id: 'line-1', markType: 'line', table: 'late' };
const rule: ProblemMark = { id: 'ruley-1', markType: 'ruley' };

const fatal = (
	markId: string | null,
	message = 'draws nothing: its query failed.'
): ChartProblem => ({
	markId,
	kind: 'query',
	severity: 'fatal',
	message
});
const warning = (markId: string | null, kind = 'sort'): ChartProblem => ({
	markId,
	kind,
	severity: 'warning',
	message: 'its y axis is not sorted.'
});

/** A setup that has stalled: no failure, but the mark draws nothing (setup-stall.ts). */
const stalled = (markId: string): ChartProblem => ({
	markId,
	kind: 'setup-stall',
	severity: 'warning',
	message: 'draws nothing: its setup has waited more than 3 s for its series scale.',
	drawsNothing: true
});

describe('problemView', () => {
	it('is nothing for a chart with no problem', () => {
		expect(problemView([], [bars, line])).toBeNull();
	});

	it('is a strip when one mark is broken and another draws', () => {
		const view = problemView([fatal('line-1')], [bars, line])!;
		expect(view.panel).toBe(false);
		expect(view.severity).toBe('fatal');
		expect(view.lines).toEqual(['The line mark draws nothing: its query failed.']);
	});

	it('is a panel when every mark that draws data is broken', () => {
		const view = problemView([fatal('bary-1'), fatal('line-1')], [bars, line])!;
		expect(view.panel).toBe(true);
		expect(view.lines).toHaveLength(2);
	});

	it('is a panel for one broken mark that is the chart’s only data mark', () => {
		expect(problemView([fatal('bary-1')], [bars])!.panel).toBe(true);
	});

	it('does not count a constant reference line as a mark that draws', () => {
		expect(problemView([fatal('bary-1')], [bars, rule])!.panel).toBe(true);
	});

	it('is a muted strip for warnings alone', () => {
		const view = problemView([warning('bary-1')], [bars, line])!;
		expect(view.severity).toBe('warning');
		expect(view.panel).toBe(false);
		expect(view.lines).toEqual(['The bar mark its y axis is not sorted.']);
	});

	it('is never a panel for warnings, however many', () => {
		expect(problemView([warning('bary-1'), warning('line-1')], [bars, line])!.panel).toBe(false);
	});

	it('is a panel for a fatal problem of the chart itself', () => {
		const view = problemView([fatal(null, 'the facet has too many categories.')], [bars])!;
		expect(view.panel).toBe(true);
		expect(view.lines).toEqual(['The facet has too many categories.']);
	});

	it('puts the fatal lines first', () => {
		const view = problemView([warning('bary-1'), fatal('line-1')], [bars, line])!;
		expect(view.lines[0]).toContain('The line mark draws nothing');
		expect(view.lines[1]).toContain('The bar mark');
	});

	it('leaves out the warnings of a mark that draws nothing', () => {
		const view = problemView([warning('line-1'), fatal('line-1')], [bars, line])!;
		expect(view.lines).toEqual(['The line mark draws nothing: its query failed.']);
	});

	it('spells out the first few and counts the rest', () => {
		const marks = [1, 2, 3, 4, 5].map((n) => ({ id: `m${n}`, markType: 'line', table: `t${n}` }));
		const view = problemView(
			marks.map((mark) => fatal(mark.id)),
			marks
		)!;
		expect(view.lines).toHaveLength(MAX_LINES);
		expect(view.more).toBe(2);
	});

	it('says a problem of a mark that has left as a sentence of its own', () => {
		const view = problemView([fatal('gone-1')], [bars])!;
		expect(view.lines).toEqual(['Draws nothing: its query failed.']);
		expect(view.panel).toBe(false);
	});
});

describe('markSubject', () => {
	it('is the mark’s kind, when it is the only one of that kind', () => {
		expect(markSubject(bars, [bars, line])).toBe('The bar mark');
		expect(markSubject({ id: 'a', markType: 'recty', table: 't' }, [])).toBe('The rect mark');
	});

	it('never names the mark by its id', () => {
		expect(markSubject(bars, [bars, line])).not.toContain('bary-1');
	});

	it('adds the table when the chart has another mark of that kind', () => {
		const other: ProblemMark = { id: 'bary-2', markType: 'bary', table: 'late' };
		expect(markSubject(other, [bars, other])).toBe('The bar mark on "late"');
	});

	it('treats horizontal and vertical bars as one kind', () => {
		const across: ProblemMark = { id: 'barx-1', markType: 'barx', table: 'late' };
		expect(markSubject(across, [bars, across])).toBe('The bar mark on "late"');
	});

	it('adds the mark’s place when two of a kind share a table', () => {
		const second: ProblemMark = { id: 'bary-2', markType: 'bary', table: 'flights' };
		expect(markSubject(second, [bars, second])).toBe('The bar mark 2 (on "flights")');
		expect(markSubject(bars, [bars, second])).toBe('The bar mark 1 (on "flights")');
	});

	it('falls back to the mark type it does not know a word for', () => {
		expect(markSubject({ id: 'x', markType: 'violin', table: 't' }, [])).toBe('The violin mark');
	});
});

describe('problemView of a mark that draws nothing and has not failed', () => {
	it('is a panel, not red, when it is the chart’s only data mark', () => {
		const view = problemView([stalled('bary-1')], [bars])!;
		expect(view.panel).toBe(true);
		expect(view.severity).toBe('warning');
	});

	it('is a strip beside a mark that draws', () => {
		expect(problemView([stalled('bary-1')], [bars, line])!.panel).toBe(false);
	});

	it('counts with fatal marks toward a panel, red when one is fatal', () => {
		const view = problemView([stalled('bary-1'), fatal('line-1')], [bars, line])!;
		expect(view.panel).toBe(true);
		expect(view.severity).toBe('fatal');
		expect(view.lines[0]).toContain('query failed');
	});

	it('comes after the fatal lines and before the warnings, whose of its own mark it hides', () => {
		const view = problemView(
			[warning('line-1'), stalled('bary-1'), warning('bary-1', 'tip'), fatal('line-1')],
			[bars, line]
		)!;
		expect(view.lines).toEqual([
			'The line mark draws nothing: its query failed.',
			'The bar mark draws nothing: its setup has waited more than 3 s for its series scale.'
		]);
	});
});
