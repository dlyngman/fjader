/**
 * The rows an Other bar's tooltip adds: how many categories it holds, and,
 * while a selection reaches into it, how much of it is selected.
 */

import type { OtherRowStats } from '$lib/components/marks/lifecycle/other-rows.svelte';

export interface OtherTooltipRow {
	key: string;
	value: string;
}

/** `part` of `whole` in percent. One that rounds to 0 but is not 0 reads "<1%", so a sliver is not "0%". */
export function shareText(part: number, whole: number): string {
	const rounded = Math.round(whole === 0 ? 0 : (100 * part) / whole);
	return rounded === 0 && part > 0 ? '<1%' : `${rounded}%`;
}

/**
 * `format` writes a sum the way the chart writes its value axis. Rows:
 * - categories: "41", or "3 of 41" while a selection is active;
 * - selected: "1,234 of 5,678 (22%)", only while a selection is active.
 */
export function otherTooltipRows(
	stats: OtherRowStats,
	format: (value: number) => string
): OtherTooltipRow[] {
	const count = String(stats.memberCount);
	if (!stats.active) return [{ key: 'categories', value: count }];
	const share = shareText(stats.picked, stats.total);
	return [
		{ key: 'categories', value: `${stats.pickedCount} of ${count}` },
		{ key: 'selected', value: `${format(stats.picked)} of ${format(stats.total)} (${share})` }
	];
}
