<script lang="ts" module>
	/**
	 * Where a side's width is said: midway between its ends on screen, the
	 * middle on any scale; fixed there until its axis moves.
	 */
	function place(
		s: ((v: number) => number) & { domain(): ArrayLike<unknown> },
		b: { dataMin: unknown; dataMax: unknown }
	) {
		return { px: (s(b.dataMin as number) + s(b.dataMax as number)) / 2, domain: s.domain() };
	}
</script>

<script lang="ts">
	/**
	 * An Interval1D or Interval2D in one cell: hooks the cell's pointer events
	 * into the brush's drag (IntervalShared, held once for the chart), through
	 * this cell's scale on each brushed axis, and draws the range. What needs
	 * the cell stays here: its pointer capture, scales, inner size and pan-mode
	 * keys (brushCell).
	 */
	import { getContext } from 'svelte';
	import BrushOverlay from './BrushOverlay.svelte';
	import { brushCell } from './brush-cell.svelte';
	import { brushHandleAt, WHEEL_SENSITIVITY } from './brush-utils';
	import { shiftWheelDelta } from './wheel';
	import { brushWidthText } from '$lib/components/charts/readout-format';
	import type { ChartContext, Point } from '$lib/types';
	import type { IntervalDrag, IntervalShared } from './interval-drag.svelte';

	interface Props {
		shared: IntervalShared<IntervalDrag>;
		/** The axes the brush selects on, in the drag's order: one, or x and y. */
		axes: readonly ['x'] | readonly ['y'] | readonly ['x', 'y'];
	}

	const { shared, axes }: Props = $props();
	const chart = getContext<ChartContext>('chart');
	const { drag } = shared;
	/** Each brushed axis's brush state, in the drag's order. */
	const states = drag.axes;
	const two = axes.length > 1;
	const a0 = axes[0];
	const a1 = two ? axes[1]! : a0;

	/** This cell's scale on `axis`; read on each event (mutated in place). */
	const scaleOf = (axis: 'x' | 'y') => (axis === 'x' ? chart.xScale : chart.yScale);
	const at = (axis: 'x' | 'y', p: Point) => (axis === 'x' ? p.x : p.y);

	const cell = brushCell(chart, {
		name: two ? 'Interval2D' : 'Interval1D',
		/** This cell measures the brush's pixels from now on (CellPixels). */
		activate: () => {
			shared.pixels.use(chart);
			shared.activate();
		},
		pixels: shared.pixels,
		// A drag this cell held ends here.
		end: () => {
			hush(false);
			drag.abandon(chart);
		},
		down: handlePointerDown,
		move: handlePointerMove,
		up: handlePointerUp,
		dragEnd: handleDragEnd
	});

	// The range in this cell's pixels, clamped for drawing only: the data range
	// is kept, so a brush dragged past the edge keeps its size when dragged
	// back. A side not brushed spans the plot. Reads chart.xScale/yScale
	// directly so the domain getter registers as a dependency (the D3 scale
	// object's identity never changes, so an intermediate $derived would
	// swallow updates). The brush first: an idle brush reads no scale, so a
	// moving domain does not re-run it on every frame.
	const brushScreen = $derived.by(() => {
		if (!drag.active) return null;
		let x = 0;
		let y = 0;
		let width = chart.innerWidth;
		let height = chart.innerHeight;
		for (let i = 0; i < axes.length; i++) {
			const isX = axes[i] === 'x';
			const s = isX ? chart.xScale : chart.yScale;
			if (!s) return null;
			const [min, max] = states[i].screenExtent(s);
			const lo = Math.max(0, min);
			const hi = Math.min(isX ? chart.innerWidth : chart.innerHeight, max);
			if (hi <= lo) return null;
			if (isX) {
				x = lo;
				width = hi - lo;
			} else {
				y = lo;
				height = hi - lo;
			}
		}
		return { x, y, width, height };
	});

	/**
	 * A press: move or resize on the brush's handles, else draw; decline in pan
	 * mode. While another cell's drag is under way (a second pointer), take the
	 * press and do nothing, rather than let the cell pan.
	 */
	function handlePointerDown(target: Element, pointerId: number, inner: Point) {
		if (cell.panMode) return false;
		if (drag.held) return true;
		const hit = brushHandleAt(target);
		const c1 = two ? at(a1, inner) : 0;
		if (!drag.pressAt(chart, pointerId, at(a0, inner), c1, hit?.handle ?? null)) return false;
		if (!cell.capture(target, pointerId, () => drag.abandon(chart))) return false;
		shared.pixels.use(chart);
		// A move changes no width: its readouts go, and the cursor's wait.
		if (drag.phase === 'moving') hush(true);
		return true;
	}

	function handlePointerMove(event: PointerEvent, inner: Point) {
		// Another pointer's (a second finger or pen) is not this drag's: ChartCell handles it.
		if (!drag.owns(chart, event.pointerId)) return false;
		// The cell's point, not the event's offsetX: that is measured from the event's
		// target, which is not always the chart's SVG.
		const handled = drag.moveTo(
			chart,
			event.pointerId,
			at(a0, inner),
			scaleOf(a0)!,
			two ? at(a1, inner) : 0,
			two ? scaleOf(a1)! : null
		);
		// Drawn or resized, not moved: a move keeps the widths.
		if (drag.phase === 'creating' || drag.phase === 'resizing') sayWidths();
		return handled;
	}

	/** The brush's width on each brushed axis, for a moment, in that axis's readout spot (ChartReadout). */
	function sayWidths() {
		if (!drag.active) return;
		for (let i = 0; i < axes.length; i++) {
			const axis = axes[i];
			const b = states[i];
			const text = brushWidthText(
				axis === 'x' ? chart.xScaleState : chart.yScaleState,
				b.dataMin as number,
				b.dataMax as number,
				axis === 'x' ? chart.innerWidth : chart.innerHeight
			);
			const s = scaleOf(axis);
			if (text && s) chart.readout?.show(chart.chartId, axis, text, place(s, b));
		}
	}

	function handlePointerUp(event: PointerEvent) {
		// Another pointer's (a second finger or pen) is not this drag's: ChartCell handles it.
		if (!drag.owns(chart, event.pointerId)) return false;
		(event.target as Element).releasePointerCapture(event.pointerId);
		hush(false);
		return drag.release(chart, event.pointerId);
	}

	/** The chart re-routes the press: end the drag as it stands, never as a click. */
	function handleDragEnd() {
		hush(false);
		drag.abandon(chart);
	}

	/** Each brushed axis's readout spot kept empty while the brush is moved (ChartReadout.hush). */
	function hush(on: boolean) {
		for (let i = 0; i < axes.length; i++) chart.readout?.hush(chart.chartId, axes[i], on);
	}

	function handleWheel(event: WheelEvent) {
		if (!event.shiftKey) return;
		event.preventDefault();
		event.stopPropagation();
		const s0 = scaleOf(a0);
		const s1 = two ? scaleOf(a1) : null;
		if (!s0 || (two && !s1)) return;
		drag.zoomAxes(1 + shiftWheelDelta(event) * WHEEL_SENSITIVITY, s0, s1);
		sayWidths();
	}
</script>

<svelte:window
	onkeydown={cell.keys.handleKeyDown}
	onkeyup={cell.keys.handleKeyUp}
	onblur={cell.keys.handleBlur}
/>

{#if drag.active && brushScreen}
	<BrushOverlay
		x={brushScreen.x}
		y={brushScreen.y}
		width={brushScreen.width}
		height={brushScreen.height}
		orientation={two ? '2d' : a0}
		onWheel={handleWheel}
	/>
{/if}
