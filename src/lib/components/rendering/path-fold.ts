import type { RowLayout } from '$lib/components/marks/lifecycle/row-layout';

/**
 * Whether a path renderer's values TRAVEL from one result to the next
 * (BaseGPURenderer.writeMorphed) or are replaced (writeAttribute).
 *
 * They travel on a grid: there, row `i` is the same bin of the same series in
 * every result of one layout, so its old value is where it travels from.
 *
 * That is the FOLD, and it is for rows that correspond: the same bins, the
 * same series. Rows of another shape do not fold. A rebin, a moved window, a
 * series that came or went: the mark's store resamples the shape drawn and
 * the samples travel (MarkColumns, PathTransition); what it cannot resample
 * (an axis on another kind of scale, a catch-up result) lands at once. No row
 * is mapped onto another, and a path's renderer does not hold.
 *
 * Within a fold, a gap (a NaN: a mean over no rows) has no value to travel
 * from or to, and opens or closes at once (ResolveShader).
 *
 * Runs do not fold: row `i` is another point after a filter. Aggregated runs
 * are resampled like any other shape; the data's own rows are replaced. A
 * refused layout draws nothing either way.
 */
export function foldsBetweenUpdates(layout: RowLayout): boolean {
	return layout.kind === 'grid';
}

/**
 * Whether a write lands at once, not travelling: the first write of a
 * catch-up result's data version (MarkLifecycleV2.landsFor), which arrives
 * with changes nobody watched happen. One per renderer; call once per write.
 * For any renderer that morphs between results (Dots, Lines, Areas), not only
 * the path renderers this file is named for.
 *
 * Plain state, not reactive: only the write effect reads and sets it.
 */
export function landingTracker(): (dataVersion: number, landsFor: number) => boolean {
	let lastWritten = -1;
	return (dataVersion, landsFor) => {
		const first = dataVersion !== lastWritten;
		lastWritten = dataVersion;
		return first && landsFor !== 0 && landsFor === dataVersion;
	};
}
