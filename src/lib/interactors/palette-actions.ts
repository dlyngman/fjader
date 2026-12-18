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
