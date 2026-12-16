/**
 * Which scale an axis uses: the one place a scale's identity is decided.
 *
 * Charts whose axes get the same key share one scale state, its domain, its
 * zoom and its pan. The rule, in order:
 *
 * 1. Following another chart's selection (`useXSelection`) or fitted to the
 *    data in view (`fitDomain`): the chart's own, even in a named group. Its
 *    domain is driven by this chart and moves no other.
 * 2. A named group (`xScale="g"`, continuous axes only): shared with the
 *    charts naming it, whatever their columns. A pinned domain stays in it.
 * 3. `xScale={false}`, a pinned domain (`xDomain`), an aggregate or a stacked
 *    measure, or no column: the chart's own. Two counts or two stacks are
 *    rarely one quantity, and a pin is this chart's choice.
 * 4. Otherwise the table and column, across charts: the same column of
 *    another table (two datasets with a `date`) is another axis unless a
 *    group names both.
 *
 * Labels are not part of it: they are what an axis is called, and "date" vs
 * "Date" must not break a link, nor `yLabel="Flights"` join two counts.
 *
 * The key is a value (`ScaleKey`); `canonicalKey` is its string, which the
 * registry indexes by. Nothing else builds key strings.
 */

/** Why an axis is its chart's own rather than shared. */
export type OwnReason =
	| 'selection'
	| 'fit'
	| 'unshared'
	| 'pinned'
	| 'aggregate'
	| 'no-column'
	| 'unused';

/** What decides an axis's scale. */
export interface AxisSpec {
	chartId: string;
	axis: 'x' | 'y';
	type: string;
	/** The named group, already refused on band and point axes. */
	group: string | null;
	/** `xScale={false}`. */
	unshared: boolean;
	/** The column the axis shows (a bin's field), or null. */
	column: string | null;
	/** The table of the marks showing that column, or null. */
	table: string | null;
	/** An aggregate, or a measure a transform stacks or normalizes. */
	aggregate: boolean;
	followsSelection: boolean;
	fitted: boolean;
	/** The chart has passed a domain prop for this axis (sticky). */
	pinned: boolean;
	/** What configures the scale itself (band padding, its field, a topN's key). */
	config: Record<string, unknown>;
}

export interface ScaleKey {
	/** The scale's name: `group:g`, `"table"."column"`, or `<chartId>:<axis>` for an own axis. */
	name: string;
	type: string;
	/** Why the axis is its chart's own; null when shared by group or column. */
	owner: OwnReason | null;
	config: Record<string, unknown>;
}

const isBand = (type: string) => type === 'band' || type === 'point';

/** A named group's scale name: prefixed, so no column of the same text falls into it. */
export const groupScaleName = (group: string) => `group:${group}`;

/** A shared column's scale name, and what a follower links by: the table and the column. */
export const columnScaleName = (table: string | null, column: string) =>
	table ? `${JSON.stringify(table)}.${JSON.stringify(column)}` : column;

export function scaleKeyFor(spec: AxisSpec): ScaleKey {
	const own = (owner: OwnReason): ScaleKey => ({
		name: `${spec.chartId}:${spec.axis}`,
		type: spec.type,
		owner,
		config: spec.config
	});
	if (spec.followsSelection) return own('selection');
	if (spec.fitted) return own('fit');
	if (spec.group) {
		return { name: groupScaleName(spec.group), type: spec.type, owner: null, config: spec.config };
	}
	if (spec.unshared) return own('unshared');
	if (spec.pinned && !isBand(spec.type)) return own('pinned');
	if (spec.aggregate) return own('aggregate');
	if (!spec.column) return own('no-column');
	return {
		name: columnScaleName(spec.table, spec.column),
		type: spec.type,
		owner: null,
		config: spec.config
	};
}

/**
 * The scale of an axis no mark asks for (ChartScales gives one where the chart
 * still draws: its other axis, its border, a pinned domain). Named apart from
 * the chart's own axis (`<chartId>:<axis>`), so a mark that later asks for
 * the axis is given a fresh scale, never this one's placeholder domain.
 */
export function unusedAxisKey(chartId: string, axis: 'x' | 'y'): ScaleKey {
	return { name: `${chartId}:${axis}:unused`, type: 'linear', owner: 'unused', config: {} };
}

/** Key order and nesting do not change the string. */
export function stableStringify(obj: unknown): string {
	if (obj === null || typeof obj !== 'object') return JSON.stringify(obj);
	if (Array.isArray(obj)) return `[${obj.map(stableStringify).join(',')}]`;
	return `{${Object.keys(obj as Record<string, unknown>)
		.sort()
		.map((k) => `${JSON.stringify(k)}:${stableStringify((obj as Record<string, unknown>)[k])}`)
		.join(',')}}`;
}

/** The registry's index for a scale: name, type and configuration. */
export function canonicalKey(name: string, type: string, config: Record<string, unknown>): string {
	const configKey = Object.keys(config).length > 0 ? `-${stableStringify(config)}` : '';
	return `${name}-${type}${configKey}`;
}
