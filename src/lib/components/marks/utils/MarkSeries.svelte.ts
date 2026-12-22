import { untrack } from 'svelte';
import { resolveChannel } from './channel-resolution';
import { isNode } from '@uwdata/mosaic-sql';
import { isColorConstant } from '$lib/scales/color-utils';
import type { ColorScaleState } from '$lib/scales/ColorScaleState.svelte';
import type { ChartContext } from '$lib/types';
import type { ScaleRegistry } from '$lib/scales/ScaleRegistry.svelte';
import type { MarkSetupState } from './mark-types';
import { ScaleHold } from './ScaleHold';
import { SERIES_CHANNEL } from '../lifecycle/channel-roles';
import { identityKeyFor } from '$lib/query-engine/identity-key';

/**
 * MarkSeries - Handles series grouping for connected topology marks (Lines, Areas)
 *
 * Registers an ordinal color scale for the series field via the scale registry.
 * When series and color reference the same field, the registry deduplicates
 * and they share the same scale (same domain, same indices, same legend).
 */
export class MarkSeries {
	#seriesProp: () => string | object | null;
	#channelName: string | (() => string);
	#setupState: () => MarkSetupState;
	#scaleRegistry: ScaleRegistry;
	#hold: ScaleHold;
	#chartContext: ChartContext;
	#colorScale: () => ColorScaleState | null;
	#isHidden: () => boolean;

	scaleState: ColorScaleState | null = $state(null);

	get #channel(): string {
		return typeof this.#channelName === 'function' ? this.#channelName() : this.#channelName;
	}

	constructor(
		getSeries: () => string | object | null,
		channelName: string | (() => string),
		getSetup: () => MarkSetupState,
		scaleRegistry: ScaleRegistry,
		chartContext: ChartContext,
		getColorScale: () => ColorScaleState | null = () => null,
		isHidden: () => boolean = () => false
	) {
		this.#seriesProp = getSeries;
		this.#channelName = channelName;
		this.#setupState = getSetup;
		this.#scaleRegistry = scaleRegistry;
		this.#chartContext = chartContext;
		this.#colorScale = getColorScale;
		this.#isHidden = isHidden;
		this.#hold = new ScaleHold(scaleRegistry);

		// The hold on the scale ends with the mark (an effect with no
		// dependencies: its cleanup runs only at teardown).
		$effect(() => () => this.#hold.release());

		// Lifecycle: Create/Destroy Scale
		// Series grouping is always ordinal
		$effect(() => {
			const hidden = this.#isHidden();
			const field = this.#field;
			// Again when the chart's scales are replaced: the registry dropped
			// this one with the old ChartScales (its GPU slots may already be
			// someone else's), and holding it would write to a destroyed scale.
			void this.#chartContext.scaleGeneration;
			if (!hidden && field && this.#scaleRegistry) {
				untrack(() => {
					// Use raw field name - registry deduplicates automatically
					// when series and color share the same field
					const scaleName = isNode(field) ? field.toString() : field;

					this.scaleState = this.#scaleRegistry.getOrCreateScale(
						scaleName as string,
						'color',
						{ type: 'ordinal' },
						null
					) as ColorScaleState;
					this.#hold.hold(this.scaleState, this.#chartContext.chartId);
				});
			} else {
				this.scaleState = null;
				untrack(() => this.#hold.release());
			}
		});

		// Lifecycle: Connect to Setup (Domain Discovery)
		$effect(() => {
			const setup = this.#setupState();
			if (setup && this.scaleState && this.#field) {
				setup.setSeriesScale(this.scaleState);
			}
		});
	}

	// The series field (null if not set or if value is a constant CSS color)
	// For the `by` channel, skip isColorConstant check: `by` is always a field reference
	//
	// A colour given as an object (`fill={{ field, domain, range }}`, as
	// MarkColor reads it) groups by its `field` like a bare one. Read as no
	// series, an area's transitions merged every band into one shape while it
	// travelled, and it looked gone until each transition landed.
	#field: string | object | null = $derived.by(() => {
		const s = this.#seriesProp();
		if (s == null) return null;
		if (isNode(s)) return s;
		if (typeof s === 'string') {
			// A `by` or a `group` is always a field, never a CSS colour by its name.
			const isField = this.#channel === 'by' || this.#channel === 'group';
			if (!isField && isColorConstant(s)) return null;
			return s;
		}
		if (typeof s === 'object' && 'field' in s) {
			const field = (s as { field: unknown }).field;
			if (typeof field === 'string' || isNode(field)) return field as string | object;
		}
		return null;
	});

	// Field for MarkLifecycle select
	selectField: string | object | null = $derived(this.#field);

	/**
	 * The series column for the GPU: each row's series id. Null for a mark
	 * with no series, and until a series' scale and data are there.
	 *
	 * No column of zeros for a mark with no series. A renderer takes a column
	 * to mean the mark groups by a series, and then says nothing of its rows
	 * to its store until the series scale says how many there are (LinesDriver
	 * and AreasDriver, `seriesCount`). A mark with no series has no such scale,
	 * so with a column it waited for good, and its path never travelled
	 * between results: a smoothing overlay snapped from one period to the
	 * next. Without one, a renderer draws its one series over zeros of its own.
	 */
	data: Float32Array | null = $derived.by(() => {
		const field = this.#field;
		const setup = this.#setupState();

		if (!field) return null;

		// Wait for scale and data
		if (!this.scaleState?.ready) return null;
		if (!setup?.data) return null;

		// A continuous colour's field: its ids, not the raw values the colour
		// channel carries for the ramp. Null until the result carries them.
		if (this.#idsOnColor) {
			const ids = setup.data.getColumn(SERIES_CHANNEL);
			return ids ? this.scaleState.processDataForGPU(ids as ArrayLike<number>) : null;
		}

		const raw = resolveChannel({
			value: field,
			channel: this.#channel,
			dataAccessor: setup.data,
			instanceCount: setup.data.length
		});

		if (!raw) {
			return new Float32Array(setup.data.length);
		}

		return this.scaleState.processDataForGPU(raw);
	});

	/**
	 * Whether the renderer reads selection activity through the series scale:
	 * 1 for a `by` of its own, a field that carries ids, so a selection on it
	 * dims the other series. 0 without `by` (the series is the colour, read
	 * already), for a `by` on the colour field (the registry hands both
	 * channels one scale, and reading it twice is a load for nothing), and
	 * before the scale has an identity, while its values are not ids yet.
	 * Routing (MarkLifecycleV2's reads) lists the same field in the same
	 * cases, so the mark dims rather than filters exactly when this is 1.
	 */
	activityMode: number = $derived.by(() => {
		const scale = this.scaleState;
		if (this.#channel !== 'by' || !scale?.hasIdentity) return 0;
		return scale === this.#colorScale() ? 0 : 1;
	});

	/** The series scale's colour config index, read when `activityMode` is 1. */
	activityScaleIndex: number = $derived(this.scaleState?.gpuIndex ?? 0);

	/**
	 * Whether the series ids come on a channel of their own (SERIES_CHANNEL):
	 * the series is the colour channel (no `by`), the colour scale has
	 * attached and is continuous (a numeric `stroke`), and its field has a
	 * dim. Not before the colour scale attaches: an ordinal colour would read
	 * as continuous. A computed colour (an aggregate, a window) has no dim
	 * and reads its values as before.
	 */
	#idsOnColor: boolean = $derived.by(() => {
		if (this.#channel === 'by' || this.#channel === 'group' || !this.#field) return false;
		const color = this.#colorScale();
		return !!color && !color.isOrdinal && identityKeyFor(this.#field) !== null;
	});

	// Ready when: no field (single series) or scale is ready; with the ids on
	// a channel of their own, once a result carries them, so the mark never
	// draws its series as one while they are on the way.
	ready: boolean = $derived.by(() => {
		if (!this.#field) return true;
		if (!this.scaleState?.ready) return false;
		return !this.#idsOnColor || !!this.#setupState()?.data?.hasColumn(SERIES_CHANNEL);
	});
}
