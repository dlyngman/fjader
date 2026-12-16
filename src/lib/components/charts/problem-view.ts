/**
 * What a chart shows of its problems (ChartConfig.problems): a strip above
 * the plot, or a panel over it, and in what words. Pure: the chart's
 * template renders what this returns, and nothing when it returns null.
 *
 * A panel, covering the plot, only when nothing on the chart can draw: every
 * mark that draws data draws nothing (a fatal problem, or a stalled setup:
 * ChartProblem.drawsNothing). One broken mark beside a good one is a strip,
 * and the plot stays. Red only for a fatal problem.
 */

import type { ChartProblem, ProblemSeverity } from '$lib/config';

/** A mark of the chart, as far as its problems are worded and weighed. */
export interface ProblemMark {
	readonly id: string;
	readonly markType: string;
	/** Its table; a mark without one draws constants, and no data. */
	readonly table?: unknown;
}

export interface ProblemView {
	/** `fatal` when any line is a fatal problem: the view is red. */
	readonly severity: ProblemSeverity;
	/** Over the plot, which shows nothing; else a strip above it. */
	readonly panel: boolean;
	/** What is said, a problem a line, the fatal ones first. At most `MAX_LINES`. */
	readonly lines: readonly string[];
	/** How many more there are than `lines` says. */
	readonly more: number;
}

/** The most problems a chart spells out; the rest are counted, and in the console. */
export const MAX_LINES = 3;

/** What a reader calls each mark type. */
const NOUN: Record<string, string> = {
	areax: 'area',
	areay: 'area',
	barx: 'bar',
	bary: 'bar',
	dot: 'dot',
	line: 'line',
	parallel: 'parallel coordinates',
	rect: 'rect',
	rectx: 'rect',
	recty: 'rect',
	rulex: 'rule',
	ruley: 'rule',
	text: 'text'
};

const nounOf = (mark: ProblemMark): string => NOUN[mark.markType] ?? mark.markType;

/**
 * How a problem's line names its mark: by what it is, never by its id, which
 * is random and means nothing to a reader. By its table too when the chart
 * has another mark of that kind, and by its place among them when they share
 * the table as well.
 */
export function markSubject(mark: ProblemMark, marks: readonly ProblemMark[]): string {
	const noun = nounOf(mark);
	const alike = marks.filter((other) => nounOf(other) === noun);
	if (alike.length <= 1) return `The ${noun} mark`;
	const table = typeof mark.table === 'string' && mark.table ? mark.table : null;
	const onTable = alike.filter((other) => other.table === mark.table);
	if (table !== null && onTable.length === 1) return `The ${noun} mark on "${table}"`;
	const place = `${noun} mark ${alike.indexOf(mark) + 1}`;
	return table !== null ? `The ${place} (on "${table}")` : `The ${place}`;
}

/**
 * The view of `problems` for a chart with `marks`, or null for none.
 *
 * A mark that draws nothing says only that: what it would have drawn without
 * (a warning of the same mark) is beside the point.
 */
export function problemView(
	problems: readonly ChartProblem[],
	marks: readonly ProblemMark[]
): ProblemView | null {
	if (problems.length === 0) return null;

	const drawsNothing = (problem: ChartProblem): boolean =>
		problem.severity === 'fatal' || problem.drawsNothing === true;
	// Marks that draw nothing: their other lines are beside the point.
	const blankMarks = new Set<string>();
	let chartBlank = false;
	for (const problem of problems) {
		if (!drawsNothing(problem)) continue;
		if (problem.markId === null) chartBlank = true;
		else blankMarks.add(problem.markId);
	}

	const byId = new Map(marks.map((mark) => [mark.id, mark]));
	const line = (problem: ChartProblem): string => {
		const mark = problem.markId !== null ? byId.get(problem.markId) : undefined;
		if (!mark) return sentence(problem.message);
		return `${markSubject(mark, marks)} ${problem.message}`;
	};

	const fatal: string[] = [];
	const blank: string[] = [];
	const warnings: string[] = [];
	for (const problem of problems) {
		if (problem.severity === 'fatal') fatal.push(line(problem));
		else if (problem.drawsNothing) blank.push(line(problem));
		else if (problem.markId === null || !blankMarks.has(problem.markId)) {
			warnings.push(line(problem));
		}
	}
	const all = [...fatal, ...blank, ...warnings];

	// Every mark that draws data draws nothing. Not counted: a mark with no
	// table (a reference line at a constant), which would otherwise keep a
	// broken chart's panel a strip.
	const dataMarks = marks.filter((mark) => !!mark.table);
	const noneDraws = dataMarks.length > 0 && dataMarks.every((mark) => blankMarks.has(mark.id));

	return {
		severity: fatal.length > 0 ? 'fatal' : 'warning',
		panel: chartBlank || noneDraws,
		lines: all.slice(0, MAX_LINES),
		more: Math.max(0, all.length - MAX_LINES)
	};
}

/** A message that stands alone (the chart's own, or of a mark that has left): capitalised. */
function sentence(message: string): string {
	return message.charAt(0).toUpperCase() + message.slice(1);
}
