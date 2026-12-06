import { untrack } from 'svelte';
import { resolveChannel } from './channel-resolution';
import type { SizeScaleState } from '$lib/scales/SizeScaleState.svelte';
import type { ChartContext } from '$lib/types';
import type { ScaleRegistry } from '$lib/scales/ScaleRegistry.svelte';
import type { MarkSetupState } from './mark-types';
import { ScaleHold } from './ScaleHold';

export class MarkSize {
	#sizeProp: () => number | string | ((point: { x: number; y: number }) => number) | null;
	#rangeProp: () => [number, number];
	#setupState: () => MarkSetupState;
	#scaleRegistry: ScaleRegistry;
	#hold: ScaleHold;
	#chartContext: ChartContext;
	#isHidden: () => boolean;

	// Managed State
	scaleState: SizeScaleState | null = $state(null);

	constructor(
		getSize: () => number | string | ((point: { x: number; y: number }) => number) | null,
		getRange: () => [number, number],
		getSetup: () => MarkSetupState,
		scaleRegistry: ScaleRegistry,
		chartContext: ChartContext,
		isHidden: () => boolean = () => false
	) {
		this.#sizeProp = getSize;
		this.#rangeProp = getRange;
		this.#setupState = getSetup;
		this.#scaleRegistry = scaleRegistry;
		this.#chartContext = chartContext;
		this.#isHidden = isHidden;

		this.#hold = new ScaleHold(scaleRegistry);

		// The hold on the scale ends with the mark (an effect with no
		// dependencies: its cleanup runs only at teardown).
		$effect(() => () => this.#hold.release());

		// 1. Lifecycle: Create/Destroy Scale
		$effect(() => {
			const hidden = this.#isHidden();
			const mode = this.#mode;
			const field = this.#field;
			// Again when the chart's scales are replaced: the registry dropped
			// this one with the old ChartScales (its GPU slots may already be
			// someone else's), and holding it would write to a destroyed scale.
			void this.#chartContext.scaleGeneration;

			if (!hidden && mode === 'field' && field && this.#scaleRegistry) {
				untrack(() => {
					this.scaleState = this.#scaleRegistry.getOrCreateScale(
						field,
						'size',
						{ range: this.#rangeProp() },
						null
					) as SizeScaleState;
					this.#hold.hold(this.scaleState, this.#chartContext.chartId);
				});
			} else {
				this.scaleState = null;
				untrack(() => this.#hold.release());
			}
		});

		// 2. Lifecycle: Update Range
		$effect(() => {
			const range = this.#rangeProp();
			if (this.scaleState && range) {
				this.scaleState.setRange(range);
			}
		});

		// 3. Lifecycle: Connect to Setup (Domain Discovery)
		$effect(() => {
			const setup = this.#setupState();
			if (setup && this.scaleState && this.#mode === 'field') {
				setup.setSizeScale(this.scaleState);
			}
		});
	}

	// --- Internal Logic ---

	#mode: 'constant' | 'field' = $derived.by(() => {
		const s = this.#sizeProp();
		if (s == null) return 'constant';
		if (typeof s === 'number') return 'constant';
		if (typeof s === 'function') return 'constant';
		if (typeof s === 'string') return 'field';
		return 'constant';
	});

	#field: string | null = $derived.by(() => {
		const s = this.#sizeProp();
		if (typeof s === 'string') return s;
		return null;
	});

	// Field/expression for MarkLifecycle select (or null)
	selectField: string | null = $derived(this.#mode === 'field' ? this.#field : null);

	// Resolved Data for GPU
	data: Float32Array | null = $derived.by(() => {
		if (this.#mode !== 'field') return null;
		if (!this.scaleState?.ready) return null;

		const setup = this.#setupState();
		if (!setup?.data) return null;

		const raw = resolveChannel({
			value: this.#field,
			channel: 'r',
			dataAccessor: setup.data,
			instanceCount: setup.data.length
		});

		if (!raw) return null;
		return this.scaleState.processDataForGPU(raw as ArrayLike<number>);
	});

	sizeMode: number = $derived(this.#mode === 'field' ? 1 : 0);

	sizeScaleIndex: number = $derived(this.scaleState?.gpuIndex ?? 0);

	ready: boolean = $derived(this.#mode === 'constant' || (this.scaleState?.ready ?? false));
}
