<script lang="ts">
	import { hasEntered } from '$lib/scales/entered';
	import { guideOrigin } from '$lib/scales/time-origin';
	import { getContext, untrack } from 'svelte';
	import { GuideHandoff } from './guide-handoff.svelte';
	import { GridLine } from '../rendering';
	import type { ChartContext, ContinuousScaleState, ScaleStateInstance } from '$lib/types';
	import type { BandScaleState } from '$lib/scales/BandScaleState.svelte';

	interface Props {
		axis?: 'both' | 'x' | 'y';
		color?: [number, number, number, number];
		lineWidth?: number;
		zIndex?: number;
	}

	let {
		axis = 'both',
		color = [0.8, 0.8, 0.8, 0.4],
		lineWidth = 1,
		zIndex = -10
	}: Props = $props();

	const chartContext = getContext<ChartContext>('chart');

	// Get scales based on axis prop
	// An axis no mark draws on, with no domain pinned, has no lines to place.
	const xScale = $derived(
		(axis === 'x' || axis === 'both') && !chartContext.axisWithoutMarks?.('x')
			? chartContext.xScaleState
			: null
	);
	const yScale = $derived(
		(axis === 'y' || axis === 'both') && !chartContext.axisWithoutMarks?.('y')
			? chartContext.yScaleState
			: null
	);

	// A band axis draws a line for every id in its dim, positioned through the slot
	// table like a bar and faded with its category; `tickVisibility` is what each
	// line fades toward. Any other axis draws its ticks, fully.
	const xBand = $derived(chartContext.scaleTypes?.x === 'band');
	const yBand = $derived(chartContext.scaleTypes?.y === 'band');

	// One reusable buffer per axis. A continuous axis re-ticks on every pan frame,
	// so copying into a fresh array each time would allocate per frame; this
	// grows when a band axis's dim does and is otherwise reused. Uncapped: a band
	// axis draws a line per id in its dim.
	let xBuffer: Float32Array<ArrayBuffer> = new Float32Array(64);
	let yBuffer: Float32Array<ArrayBuffer> = new Float32Array(64);
	// A continuous axis's line opacities (its tick frame), reused like the positions.
	let xAlphaBuffer: Float32Array<ArrayBuffer> = new Float32Array(64);
	let yAlphaBuffer: Float32Array<ArrayBuffer> = new Float32Array(64);
	/** A continuous axis's opacities, and whether its positions are plot fractions, as ticksOf last wrote them. */
	let xFrameAlpha: Float32Array<ArrayBuffer> | null = null;
	let yFrameAlpha: Float32Array<ArrayBuffer> | null = null;
	let xPlotSpace = false;
	let yPlotSpace = false;
	/**
	 * A continuous axis's last frame at rest and the positions written from it:
	 * the same frame is the same ticks (tickFrame), so a pan frame that keeps
	 * them hands the line layer the same positions, and it uploads nothing.
	 */
	let xLastFrame: unknown = null;
	let yLastFrame: unknown = null;
	let xLastPositions: Float32Array | null = null;
	let yLastPositions: Float32Array | null = null;
	/**
	 * What each axis's values were written less: on a time scale an origin of
	 * the grid's own near the view as drawn (guideOrigin), chosen as its lines
	 * are written; else 0.
	 */
	let xOrigin = 0;
	let yOrigin = 0;
	/** Each axis's origin as its lines' layer says it: on a time scale its own, else none. */
	let xOriginSaid: number | null = null;
	let yOriginSaid: number | null = null;

	function grow(buffer: Float32Array<ArrayBuffer>, n: number): Float32Array<ArrayBuffer> {
		return buffer.length >= n ? buffer : new Float32Array(Math.max(n, buffer.length * 2));
	}

	function ticksOf(
		scale: ScaleStateInstance | null,
		which: 'x' | 'y',
		band: boolean
	): Float32Array | null {
		// None until the scale has entered: its domain is a placeholder before that.
		if (!scale || !hasEntered(scale)) return null;
		if (!band && 'tickFrame' in scale) {
			// The axis's own tick frame. Through a discrete change, each line at the
			// fraction of the plot its set puts it at (fixed pixels: GridLine's plot
			// space, so it cannot trail the moving domain by a frame) and faded as
			// that set is; at rest the live tick values, fully drawn, as before.
			const continuous = scale as ContinuousScaleState;
			const frame = continuous.tickFrame();
			if (frame.length === 0) return null;
			const plot = continuous.crossfading;
			// Read untracked: the lines are written again whenever the drawn view
			// moves them (a new tick frame).
			const time = 'queryOriginNow' in continuous;
			const origin = time
				? untrack(() => {
						const [min, max] = continuous.domain.current;
						return guideOrigin(which === 'x' ? xOrigin : yOrigin, min, max);
					})
				: 0;
			if (which === 'x') xOriginSaid = time ? origin : null;
			else yOriginSaid = time ? origin : null;
			const last = which === 'x' ? xLastPositions : yLastPositions;
			if (
				!plot &&
				last &&
				frame === (which === 'x' ? xLastFrame : yLastFrame) &&
				origin === (which === 'x' ? xOrigin : yOrigin)
			) {
				return last;
			}
			if (which === 'x') xOrigin = origin;
			else yOrigin = origin;
			const positions = grow(which === 'x' ? xBuffer : yBuffer, frame.length);
			const alphas = grow(which === 'x' ? xAlphaBuffer : yAlphaBuffer, frame.length);
			for (let i = 0; i < frame.length; i++) {
				positions[i] = plot ? frame[i].position : frame[i].value - origin;
				alphas[i] = frame[i].alpha;
			}
			if (which === 'x') xPlotSpace = plot;
			else yPlotSpace = plot;
			const alpha = alphas.subarray(0, frame.length);
			const written = positions.subarray(0, frame.length);
			// Kept only at rest: a crossfade writes new opacities every frame.
			if (which === 'x') {
				xBuffer = positions;
				xAlphaBuffer = alphas;
				xFrameAlpha = alpha;
				xLastFrame = plot ? null : frame;
				xLastPositions = plot ? null : written;
			} else {
				yBuffer = positions;
				yAlphaBuffer = alphas;
				yFrameAlpha = alpha;
				yLastFrame = plot ? null : frame;
				yLastPositions = plot ? null : written;
			}
			return written;
		}
		if (which === 'x') xPlotSpace = false;
		else yPlotSpace = false;
		// This path writes the same buffers: a kept frame's positions are gone.
		if (which === 'x') xLastFrame = xLastPositions = null;
		else yLastFrame = yLastPositions = null;
		const ticks = scale.getTicks ? (scale.getTicks() as ArrayLike<number>) : null;
		if (!ticks || ticks.length === 0) return null;
		const buffer = grow(which === 'x' ? xBuffer : yBuffer, ticks.length);
		if (which === 'x') xBuffer = buffer;
		else yBuffer = buffer;
		// Not a tick frame (a band axis's ids, a scale without one): the values as
		// they are, through the chart's params.
		if (which === 'x') xOrigin = 0;
		else yOrigin = 0;
		if (which === 'x') xOriginSaid = null;
		else yOriginSaid = null;
		for (let i = 0; i < ticks.length; i++) buffer[i] = ticks[i];
		return buffer.subarray(0, ticks.length);
	}

	function visibilityOf(scale: ScaleStateInstance | null, band: boolean): Float32Array | null {
		return band && scale ? (scale as BandScaleState).tickVisibility() : null;
	}

	const xTickValues = $derived(ticksOf(xScale, 'x', xBand));
	const yTickValues = $derived(ticksOf(yScale, 'y', yBand));
	// Read after the positions, which wrote a continuous axis's opacities.
	const xAlpha = $derived(xTickValues && (xBand ? visibilityOf(xScale, true) : xFrameAlpha));
	const yAlpha = $derived(yTickValues && (yBand ? visibilityOf(yScale, true) : yFrameAlpha));
	const xSpace = $derived(xTickValues && xPlotSpace ? 'plot' : 'value');
	// Read after the positions, which wrote it with them.
	const xLineOrigin = $derived(xTickValues ? xOriginSaid : null);
	const yLineOrigin = $derived(yTickValues ? yOriginSaid : null);
	const ySpace = $derived(yTickValues && yPlotSpace ? 'plot' : 'value');
	// A band axis's line opacity follows its layout: when that landed at once
	// (a catch-up result), the opacity lands with it.
	const landedOf = (scale: ScaleStateInstance | null, band: boolean) =>
		band && scale ? (scale as BandScaleState).slotsLandedLayout : 0;
	const xLands = $derived(landedOf(xScale, xBand));
	const yLands = $derived(landedOf(yScale, yBand));

	// --- A scale swap hands the lines off (a column switch), as the axis does ---

	/** What outgoing lines draw while they fade: positions as plot fractions, and their opacities. */
	interface FrozenLines {
		positions: Float32Array;
		alpha: Float32Array | null;
	}

	/**
	 * One axis's lines through a hand-off: when the chart's scale for it is
	 * another continuous one (scale identity is table and column), the lines
	 * drawn are frozen at fixed places and fade out, and the new ones fade in.
	 * What is drawn is copied as it is committed (`record`), into buffers
	 * reused: the positions are computed in place, and by the time the swap is
	 * seen they are already the new scale's.
	 */
	function lineGuide() {
		const handoff = new GuideHandoff<FrozenLines>(() => {});
		let drawnWith: ContinuousScaleState | null = null;
		let positions = new Float32Array(64);
		let alpha = new Float32Array(64);
		let n = 0;
		let hasAlpha = false;
		let plot = false;
		/** What the recorded values are less (the grid's own origin when written, guideOrigin; 0 off a time scale). */
		let origin = 0;
		return {
			handoff,
			/** After a commit: copy what is drawn. */
			record(
				values: Float32Array | null,
				alphas: Float32Array | null,
				space: 'plot' | 'value',
				less: number
			) {
				origin = less;
				n = values ? values.length : 0;
				if (n > positions.length) positions = new Float32Array(Math.max(n, positions.length * 2));
				if (values) positions.set(values);
				hasAlpha = !!alphas;
				if (alphas) {
					if (alphas.length > alpha.length)
						alpha = new Float32Array(Math.max(alphas.length, alpha.length * 2));
					alpha.set(alphas);
				}
				plot = space === 'plot';
			},
			/** The chart's scale now: another continuous one hands the lines off. */
			check(scale: ScaleStateInstance | null, band: boolean) {
				const before = drawnWith;
				drawnWith =
					!band && scale && hasEntered(scale) && 'tickFrame' in scale
						? (scale as ContinuousScaleState)
						: null;
				if (!before || !drawnWith || before === drawnWith || n === 0) return;
				const frozen = new Float32Array(n);
				const toScreen = (before as unknown as { scaleDataToScreen?(v: number, r: number): number })
					.scaleDataToScreen;
				for (let i = 0; i < n; i++) {
					frozen[i] =
						plot || !toScreen ? positions[i] : toScreen.call(before, positions[i] + origin, 1);
				}
				handoff.handOff({ positions: frozen, alpha: hasAlpha ? alpha.slice(0, n) : null });
			}
		};
	}
	const xGuide = lineGuide();
	const yGuide = lineGuide();
	// The hand-offs first: they see the lines as committed before the copies below take the new ones.
	$effect(() => {
		const s = xScale;
		const band = xBand;
		untrack(() => xGuide.check(s, band));
	});
	$effect(() => {
		const s = yScale;
		const band = yBand;
		untrack(() => yGuide.check(s, band));
	});
	$effect(() => {
		const v = xTickValues;
		const a = xAlpha;
		const sp = xSpace;
		untrack(() => xGuide.record(v, a, sp, xOrigin));
	});
	$effect(() => {
		const v = yTickValues;
		const a = yAlpha;
		const sp = ySpace;
		untrack(() => yGuide.record(v, a, sp, yOrigin));
	});
</script>

<!-- One invocation for live and frozen alike: lines frozen on a hand-off keep their component and renderer. -->
{#each xGuide.handoff.layers as layer (layer.id)}
	{#if layer.frozen || xTickValues}
		<GridLine
			axis="x"
			positions={layer.frozen ? layer.frozen.positions : xTickValues!}
			alpha={layer.frozen ? layer.frozen.alpha : xAlpha}
			space={layer.frozen ? 'plot' : xSpace}
			origin={layer.frozen ? null : xLineOrigin}
			landsFor={layer.frozen ? 0 : xLands}
			bandAxis={!layer.frozen && xBand ? 'x' : null}
			{color}
			{lineWidth}
			{zIndex}
			fadeFrom={layer.incoming ? 0 : 1}
			fadeTo={layer.frozen ? 0 : 1}
			onFaded={layer.frozen ? () => xGuide.handoff.faded(layer.id) : undefined}
		/>
	{/if}
{/each}
{#each yGuide.handoff.layers as layer (layer.id)}
	{#if layer.frozen || yTickValues}
		<GridLine
			axis="y"
			positions={layer.frozen ? layer.frozen.positions : yTickValues!}
			alpha={layer.frozen ? layer.frozen.alpha : yAlpha}
			space={layer.frozen ? 'plot' : ySpace}
			origin={layer.frozen ? null : yLineOrigin}
			landsFor={layer.frozen ? 0 : yLands}
			bandAxis={!layer.frozen && yBand ? 'y' : null}
			{color}
			{lineWidth}
			{zIndex}
			fadeFrom={layer.incoming ? 0 : 1}
			fadeTo={layer.frozen ? 0 : 1}
			onFaded={layer.frozen ? () => yGuide.handoff.faded(layer.id) : undefined}
		/>
	{/if}
{/each}
