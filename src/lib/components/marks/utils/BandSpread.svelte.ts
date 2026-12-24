import { untrack } from 'svelte';
import type { GPUCoordinator } from '$lib/gpu/GPUCoordinator.svelte';
import type { ScaleRegistry } from '$lib/scales/ScaleRegistry.svelte';
import { SpreadScaleState } from '$lib/scales/SpreadScaleState.svelte';
import type { ChartContext } from '$lib/types';
import { widestOf } from './band-spread';

/** How long after its last result a violin's width settles: as a fit's axis does (FitDomain). */
const SETTLE_MS = 300;

export interface BandSpreadOptions {
	/** Whether the mark is spread across bands, and on the chart. */
	active: () => boolean;
	sides: () => { bottom: number; top: number };
	/** Its spread, a value a row; null until a result is there. */
	values: () => Float32Array | null;
	/** Whether that result lands at once (a chart back in view): so does its width. */
	lands: () => boolean;
	/**
	 * How wide its bins are, where that is what a value counts (a count a bin, a
	 * sum): other bins are then another unit. Null where the values do not
	 * follow it (a density).
	 */
	unit: () => number | null;
	scaleRegistry: ScaleRegistry;
	gpuCoordinator: GPUCoordinator | null;
	chartContext: ChartContext;
}

/**
 * The scale a violin's spread is measured on, for as long as the mark is one:
 * its size slot is taken when it becomes one and given back when it is hidden,
 * is one no more, or goes.
 *
 * Its widest value fills half the band. Held while results keep coming (a
 * brush, a bandwidth scrubbed), so a violin nothing filters stays as it is, and
 * settled once they rest.
 */
export class BandSpread {
	#scale: SpreadScaleState | null = $state.raw(null);
	#slot = $state(-1);
	/** The bins' width at the last result, where it is the values' unit. */
	#unit: number | null = null;

	constructor(options: BandSpreadOptions) {
		const { scaleRegistry, gpuCoordinator, chartContext } = options;
		const charts: string[] = [];
		$effect(() => {
			if (!options.active()) return;
			return untrack(() => {
				const slot = scaleRegistry.allocateSizeSlot();
				const scale = new SpreadScaleState({
					gpu: gpuCoordinator,
					slot,
					charts: () => {
						charts.length = 0;
						const cells = chartContext.facetChartIds;
						if (cells?.length) charts.push(...cells);
						else charts.push(chartContext.chartId);
						return charts;
					}
				});
				this.#slot = slot;
				this.#scale = scale;
				return () => {
					scale.destroy();
					this.#scale = null;
					this.#slot = -1;
					scaleRegistry.releaseSizeSlot(slot);
				};
			});
		});
		$effect(() => {
			const { bottom, top } = options.sides();
			const scale = this.#scale;
			untrack(() => {
				scale?.setSides(bottom, top);
				this.#redraw(options);
			});
		});
		$effect(() => {
			const scale = this.#scale;
			const values = options.values();
			if (!scale || !values) return;
			const lands = untrack(options.lands);
			const unit = untrack(options.unit);
			const widest = widestOf(values);
			// By more than an f32's edges differ from bin to bin.
			const rebinned =
				unit !== null && this.#unit !== null && Math.abs(unit / this.#unit - 1) > 1e-3;
			this.#unit = unit;
			if (!scale.known || lands || rebinned) {
				// With the curves, whose values are in the new unit from this result on.
				untrack(() => {
					scale.show(widest, lands || !rebinned ? 'once' : 'unit');
					this.#redraw(options);
				});
				return;
			}
			const settle = setTimeout(() => scale.show(widest), SETTLE_MS);
			return () => clearTimeout(settle);
		});
	}

	/** An instant change writes a uniform with no frame of its own. */
	#redraw({ gpuCoordinator, chartContext }: BandSpreadOptions): void {
		const cells = chartContext.facetChartIds;
		if (cells?.length) for (const id of cells) gpuCoordinator?.invalidateChart(id);
		else gpuCoordinator?.invalidateChart(chartContext.chartId);
	}

	/** The size slot its shaders read; -1 while it has none. */
	get slot(): number {
		return this.#slot;
	}

	/** The scale, while the mark is spread across bands. */
	get scale(): SpreadScaleState | null {
		return this.#scale;
	}
}
