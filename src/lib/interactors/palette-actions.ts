import type { ChartConfig } from '$lib/config/ChartConfig.svelte';
import type { MarkEntry } from '$lib/config/ChartConfig.svelte';
import type { ParamDescriptor } from '$lib/lod/param-types';
import { CHART_CHANNEL_DEFS } from './palette-channels';

/**
 * The chart tab's reset: each mark's chart-level channels (its scale types)
 * back to what was authored, then the chart's own props. Reverted, not
 * cleared: a mark authored with `preferredXScaleType="log"` keeps its log.
 */
export function resetChartTab(config: ChartConfig): void {
	for (const entry of config.entries.values()) {
		if (entry.derived || config.isDynamicLayerExiting(entry.id)) continue;
		for (const def of Object.values(CHART_CHANNEL_DEFS)) config.revertMarkProp(entry.id, def.prop);
	}
	config.revertChart();
}

/**
 * The param a mark's numeric palette row edits, when the mark declares one
 * by the row's prop (dots' `opacity`, which Shift+scroll scrubs too): the row
 * then shows and writes the value drawn, the override, not the authored base
 * under it. Null: the row edits the mark's prop.
 */
export function rowParam(params: readonly ParamDescriptor[], prop: string): ParamDescriptor | null {
	for (const param of params) if (param.id === prop) return param;
	return null;
}

/** What a mark's numeric row shows: its param's value where it has one, else the prop. */
export function numericRowValue(
	entry: MarkEntry,
	prop: string,
	params: readonly ParamDescriptor[]
): unknown {
	const param = rowParam(params, prop);
	return param ? param.get() : entry[prop as keyof MarkEntry];
}

/** Write a mark's numeric row: through its param where it has one, else to the prop. */
export function writeNumericRow(
	config: ChartConfig,
	entryId: string,
	prop: string,
	value: number,
	params: readonly ParamDescriptor[]
): void {
	const param = rowParam(params, prop);
	if (param) param.set(value);
	else config.setMarkProp(entryId, prop, value);
}

/** A row of a palette value list: a column, an option (its value; null is auto), or the constant entry. */
export interface ValueRow {
	readonly name: string;
	readonly value?: string | number | null;
	readonly isConstantEntry?: boolean;
}

/**
 * Whether `row` is what the channel held when its list opened: what Escape
 * returns to while arrowing previews others. `option`: the list is of an
 * option's values (matched by value, unset as auto), not of columns (by
 * name, a number as the constant entry).
 */
export function isOpenedRow(row: ValueRow, opened: unknown, option: boolean): boolean {
	if (option) return (row.value ?? null) === (opened ?? null);
	if (row.isConstantEntry) return typeof opened === 'number';
	return typeof opened === 'string' && row.name === opened;
}
