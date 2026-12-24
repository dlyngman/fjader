import { LinearScaleState } from './LinearScaleState.svelte';
import type { GPUCoordinator } from '$lib/gpu/GPUCoordinator.svelte';

/** What a spread scale draws through: its size slot, and who redraws while it moves. */
export interface SpreadScaleHost {
	gpu: Pick<
		GPUCoordinator,
		'addAnimatedSource' | 'removeAnimatedSource' | 'writeSizeConfig'
	> | null;
	/** The slot of the shared size configs it writes (ScaleRegistry.allocateSizeSlot). */
	slot: number;
	/** The charts drawing it: a held array. */
	charts(): string[];
}

/**
 * The scale a path spread across the bands of an axis measures its spread on (a
 * violin): 0 at the middle of the band, the widest value half the band away.
 *
 * One mark's own, on no axis and in no chart's scales: a linear scale for its
 * springs and its GPU params, stepped on the coordinator's loop, that writes
 * its domain to a size slot whenever a frame moves it. Everything drawn of the
 * mark reads that slot (sub-band.ts, bandSpreadWGSL), so nothing else is
 * uploaded while it moves.
 */
export class SpreadScaleState extends LinearScaleState {
	#host: SpreadScaleHost;
	/** SizeConfig: domainMin, domainMax, rangeMin, rangeMax (SizeScaleShaderLib). */
	#config = new Float32Array(4);
	#sent = new Float32Array(4).fill(NaN);
	#known = false;

	constructor(host: SpreadScaleHost) {
		super(
			'spread',
			[0, 1],
			'linear',
			undefined,
			{
				disableZoom: true,
				registry: { chartsUsing: () => host.charts() }
			},
			{
				// Not a registered scale: it joins the loop as any other source does.
				addAnimatingScale: (scale: SpreadScaleState) => host.gpu?.addAnimatedSource(scale),
				removeAnimatingScale: (scale: SpreadScaleState) => host.gpu?.removeAnimatedSource(scale)
			} as unknown as GPUCoordinator
		);
		this.#host = host;
	}

	/** Whether a widest value has been shown: until then there is nothing to hold. */
	get known(): boolean {
		return this.#known;
	}

	/**
	 * Which way the mark's bottom and top edges go from the middle, and how far
	 * of the half band: -1 and 1 mirrored, 0 for an edge on the middle.
	 */
	setSides(bottom: number, top: number): void {
		this.#config[2] = bottom;
		this.#config[3] = top;
		this.#write();
	}

	/**
	 * Half the band is `widest` from now on. `eased` springs there; `unit` is a
	 * change of what the values count (a rebin's counts), which tweens so that
	 * every value keeps the place it is drawn at (LinearScaleState.discrete); the
	 * first, and `once`, are there at once.
	 */
	show(widest: number, how: 'eased' | 'unit' | 'once' = 'eased'): void {
		if (!(widest > 0) || !Number.isFinite(widest)) return;
		const first = !this.#known;
		this.#known = true;
		if (how === 'unit' && !first) {
			this.discrete(() => this.domain.set([0, widest], { instant: true }));
			return;
		}
		this.domain.set([0, widest], { instant: first || how === 'once' });
		// A scale tweens only once it has been drawn on.
		if (first) this.entered = true;
		if (first || how === 'once') this.#write();
	}

	override updateRenderState(extrapolationDt: number): void {
		super.updateRenderState(extrapolationDt);
		this.#write();
	}

	/** To the slot, when what it holds is not what is drawn. Allocates nothing. */
	#write(): void {
		const config = this.#config;
		config[0] = 0;
		// 0 until a widest value is known: the shader then draws no width.
		config[1] = this.#known ? this.gpuState.domainMax : 0;
		const sent = this.#sent;
		if (config[1] === sent[1] && config[2] === sent[2] && config[3] === sent[3]) {
			return;
		}
		sent.set(config);
		this.#host.gpu?.writeSizeConfig(this.#host.slot, config.buffer);
	}
}
