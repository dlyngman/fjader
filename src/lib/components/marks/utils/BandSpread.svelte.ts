import { untrack } from 'svelte';
import type { SpreadHold } from '$lib/scales/SpreadScales';
import type { SpreadScaleState } from '$lib/scales/SpreadScaleState.svelte';
import type { ChartContext } from '$lib/types';
import { widestOf } from './band-spread';

/** The component's own problem (props:), which a lifecycle's setup leaves standing. */
const NO_SLOT = 'props:width';

export interface BandSpreadOptions {
	markId: string;
	/** Whether the mark is spread across bands, and on the chart. */
	active: () => boolean;
	/** What its width means, for the marks it shares a scale with; null: a scale of its own. */
	key: () => string | null;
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
	chartContext: ChartContext;
}

/**
 * A mark's part in the scale its spread is measured on (SpreadScales), for as
 * long as it is a violin: joined when it becomes one, left when it is hidden,
 * is one no more, or goes, and told the widest value of each result.
 */
export class BandSpread {
	#hold: SpreadHold | null = $state.raw(null);
	/** The bins' width at the last result, where it is the values' unit. */
	#unit: number | null = null;

	constructor(options: BandSpreadOptions) {
		const { chartContext, markId } = options;
		const key = $derived(options.key());
		$effect(() => {
			if (!options.active()) return;
			// The chart's, which are made after its marks mount and may be replaced.
			const scales = chartContext.spreadScales;
			const name = key;
			if (!scales) return;
			return untrack(() => {
				const hold = scales.join(markId, name);
				if (!hold) {
					// Its place is not known without one, and nothing is drawn (Violin.place).
					const { config } = chartContext;
					config?.report?.({
						markId,
						kind: NO_SLOT,
						severity: 'fatal',
						message:
							'draws nothing: the page has no size scale left for its width. Violins of one ' +
							'unit in a chart share one; every other, and every mark sized by a field, takes its own.'
					});
					return () => config?.resolve?.(markId, NO_SLOT);
				}
				this.#hold = hold;
				return () => {
					hold.leave();
					this.#hold = null;
				};
			});
		});
		$effect(() => {
			const hold = this.#hold;
			const values = options.values();
			if (!hold || !values) return;
			untrack(() => {
				const unit = options.unit();
				// By more than an f32's edges differ from bin to bin.
				const rebinned =
					unit !== null && this.#unit !== null && Math.abs(unit / this.#unit - 1) > 1e-3;
				this.#unit = unit;
				hold.report(widestOf(values), options.lands() ? 'once' : rebinned ? 'unit' : 'settle');
			});
		});
	}

	/** The size slot its shaders read; -1 while it has none. */
	get slot(): number {
		return this.#hold?.slot ?? -1;
	}

	/** The scale, while the mark is spread across bands. */
	get scale(): SpreadScaleState | null {
		return this.#hold?.scale ?? null;
	}
}
