/**
 * What a data-driven rule asks of its axes (RuleMarkX, RuleMarkY).
 *
 * Its position axis takes the type of the rule's column, as the other marks'
 * axes do: a rule over a date column is on a time axis. Asked at ACCEPT, not
 * PREFER: a rule marks a place on an axis the chart's other marks define, so
 * where they ask for another type the rule can draw on (a log axis, which no
 * column type implies) theirs stands, instead of the two conflicting. Its
 * extent axis is linear at ACCEPT.
 *
 * A constant rule (no table) registers nothing and does not come here.
 */
import { SCALE_PRIORITIES } from '$lib/scales/ScalePriorities';
import type { FieldRef } from '$lib/types';
import { inferMarkScaleType } from './inferMarkScaleType';
import { fitScaleConfig, type ResolvedFit } from './fit-domain';

/** The scale types a rule draws on, either axis. */
export const RULE_SCALE_TYPES = ['linear', 'time', 'log', 'symlog'];

/**
 * The type a rule asks its position axis for: its column's, where a rule can
 * draw on that (a category column gives a band, which it cannot: linear, as
 * before). Null while the table's schema loads.
 */
export function rulePositionType(
	field: FieldRef | number | null | undefined,
	table: string
): string | null {
	const type = inferMarkScaleType(field, table, null);
	if (type == null) return null;
	return RULE_SCALE_TYPES.includes(type) ? type : 'linear';
}

/** A rule's scale requirements: `position` is the axis its lines stand on. */
export function ruleScaleRequirements(
	position: 'x' | 'y',
	positionType: string,
	hasExtent: boolean,
	fit: ResolvedFit | null = null
) {
	const cross = position === 'x' ? 'y' : 'x';
	const own = {
		type: positionType,
		priority: SCALE_PRIORITIES.ACCEPT,
		config: fitScaleConfig(fit, position)
	};
	const extent = hasExtent
		? { type: 'linear', priority: SCALE_PRIORITIES.ACCEPT, config: fitScaleConfig(fit, cross) }
		: null;
	return position === 'x' ? { x: own, y: extent } : { x: extent, y: own };
}
