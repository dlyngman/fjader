import type { ColorScaleState } from '$lib/scales/ColorScaleState.svelte';
import { identityKeyFor } from '$lib/query-engine/identity-key';
import { isColorConstant } from '$lib/scales/color-utils';

/**
 * The inner row of a band axis's labels (on a left axis, its column): which of a band's sub-bands is which,
 * where its marks are grouped (MarkGroup) and nothing else says.
 */

/** Between one row of labels and the next, in CSS px. */
export const LABEL_ROW_HEIGHT = 12;

/**
 * The most a group's name takes beside a left axis, in CSS px: a width of its
 * own, since the names are not known when the plot is laid out.
 */
export const GROUP_NAME_WIDTH = 40;

/** Between the names beside a left axis and the bands' labels, in CSS px. */
export const GROUP_COLUMN_GAP = 8;

/** The room a left axis keeps for the names, whether or not they fit. */
export const GROUP_COLUMN_WIDTH = GROUP_NAME_WIDTH + GROUP_COLUMN_GAP;

/** The least between two labels side by side in the inner row, in CSS px. */
const LABEL_CLEARANCE = 4;

/** A shortened label keeps at least this many characters: fewer name nothing. */
const MIN_KEPT = 3;

/** A mark's grouping, as the axis it splits the bands of reads it (MarkGroup). Reactive. */
export interface BandGroup {
	/** Null while the mark is on no band axis. */
	readonly axis: 'x' | 'y' | null;
	/** The grouping field's identity key; null while the mark is not grouped. */
	readonly key: string | null;
	/** The field itself, for its name. */
	readonly field: unknown;
	/** Whether the mark is on the chart and can draw its groups. */
	readonly drawn: boolean;
	/** The scale its categories' names are read from. */
	readonly scale: ColorScaleState | null;
	/**
	 * Its categories' ids in the order they stand in the band, each with an equal
	 * part of it; null until they are known.
	 */
	readonly ids: readonly number[] | null;
}

/** What this reads of a chart (ChartConfig). */
interface GroupedChart {
	readonly groups: Iterable<BandGroup>;
	readonly entries: ReadonlyMap<string, { hidden?: boolean; fill?: unknown; stroke?: unknown }>;
}

/** Charts told that their marks group one axis by different fields, or stand their groups differently. */
const told = new WeakSet<object>();

const sameIds = (a: readonly number[], b: readonly number[]) =>
	a.length === b.length && a.every((id, i) => id === b[i]);

/** The identity key of the field a colour channel colours by, or null. */
function colorKey(channel: unknown): string | null {
	if (typeof channel === 'string' && isColorConstant(channel)) return null;
	const own = channel !== null && typeof channel === 'object' && 'field' in channel;
	return identityKeyFor(own ? (channel as { field: unknown }).field : channel)?.key ?? null;
}

/**
 * The group a band axis names in a row of its own, or null for one row.
 *
 * By default only a group no visible mark of the chart is coloured by: the
 * colours, and their legend, name the others. A median in one colour over boxes
 * coloured by the field adds no row. `rows` 2 names it anyway, 1 never, which is
 * a left axis's default in a facet grid: every cell would give up the width.
 *
 * One rule for every mark that groups: bars, boxes, dots, violins side by side,
 * and the two halves of a split one, which have half a band each. None where
 * marks stand the same groups differently (a split violin that leaves NULL out
 * over boxes that keep its place): a name would be under one and beside the other.
 *
 * Known from the marks' props, before any data: the chart's margin is laid out
 * by it.
 */
export function groupToName(
	chart: GroupedChart,
	axis: 'x' | 'y',
	rows: 1 | 2 | undefined,
	faceted: boolean
): BandGroup | null {
	if (rows === 1 || (rows === undefined && axis === 'y' && faceted)) return null;
	let group: BandGroup | null = null;
	for (const g of chart.groups) {
		if (g.axis !== axis || !g.drawn || g.key === null) continue;
		if (group && group.key !== g.key) {
			if (!told.has(chart)) {
				told.add(chart);
				console.warn(
					`[fjader] The ${axis} axis does not name its groups: its marks group by ` +
						`different fields, "${group.key}" and "${g.key}".`
				);
			}
			return null;
		}
		if (group?.ids && g.ids && !sameIds(group.ids, g.ids)) {
			if (!told.has(chart)) {
				told.add(chart);
				console.warn(
					`[fjader] The ${axis} axis does not name its groups: its marks stand those of ` +
						`"${g.key}" in different places.`
				);
			}
			return null;
		}
		group = group?.ids ? group : g;
	}
	if (!group || rows === 2) return group;
	for (const entry of chart.entries.values()) {
		if (entry.hidden) continue;
		if (colorKey(entry.fill) === group.key || colorKey(entry.stroke) === group.key) return null;
	}
	return group;
}

/**
 * An axis's title where it names groups: its own, then the group's column, as
 * the labels read from the axis's own inwards (`island, sex`). Only the title a
 * chart gives itself: a label its author wrote (`labelled`) is left as written,
 * and an axis with no title gets none. `column` null is a group by an
 * expression, which has no name to show.
 */
export function titleWithGroup(
	title: string | null,
	labelled: boolean,
	column: string | null | undefined
): string | null {
	return title && column && !labelled ? `${title}, ${column}` : title;
}

/**
 * The room each name has, in CSS px, where sub-bands are `step` px apart; -1
 * for none. Under a bottom axis they stand side by side and share the step.
 * Beside a left one they stand over each other, each with the whole column, and
 * need a line's height: one number until the step crosses it, so what is made
 * of it is not made again on every px of a resize.
 */
export function nameRoom(axis: 'x' | 'y', step: number): number {
	if (axis === 'x') return Math.max(-1, step - LABEL_CLEARANCE);
	return step < LABEL_ROW_HEIGHT ? -1 : GROUP_NAME_WIDTH;
}

/**
 * The labels as they fit `room` px each, or null where they do not: the row is
 * shown whole or not at all. Those too long are shortened, unless one would
 * keep too little to be read or two would read alike.
 */
export function fitLabels(
	labels: readonly string[],
	room: number,
	width: (text: string) => number
): string[] | null {
	const fitted: string[] = [];
	let shortened = false;
	for (const label of labels) {
		if (width(label) <= room) {
			fitted.push(label);
			continue;
		}
		const chars = [...label];
		let short: string | null = null;
		for (let kept = chars.length - 1; kept >= MIN_KEPT; kept--) {
			const text = `${chars.slice(0, kept).join('').trimEnd()}…`;
			if (width(text) <= room) {
				short = text;
				break;
			}
		}
		if (short === null) return null;
		fitted.push(short);
		shortened = true;
	}
	return shortened && new Set(fitted).size < fitted.length ? null : fitted;
}
