import type { DataAccessor } from '$lib/data/DataAccessor';
import type { ColorScaleState } from '$lib/scales/ColorScaleState.svelte';
import type { TableColumn } from '$lib/gpu/TableColumns.svelte';
import type { SizeScaleState } from '$lib/scales/SizeScaleState.svelte';

export interface MarkSetupState {
	data: DataAccessor;
	setColorScale(scale: ColorScaleState): void;
	setSeriesScale(scale: ColorScaleState): void;
	setSizeScale(scale: SizeScaleState): void;
	/** Its table's columns, where the mark draws from them and not from `data` (MarkLifecycleV2). */
	readonly resident?: { readonly columns: { fill?: TableColumn; group?: TableColumn } } | null;
}
