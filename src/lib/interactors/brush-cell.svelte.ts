import { onDestroy, onMount } from 'svelte';
import { createPanModeHandlers } from './brush-utils';
import type { CellPixels } from './interval-drag.svelte';
import type { ChartContext, Point } from '$lib/types';

/** What a brush's cell gives its chart: the pointer hooks (ChartContext.onInteractor*). */
export interface BrushCellHooks {
	/** A press: true when the brush takes it, false to let the chart have it (pan). */
	down(target: Element, pointerId: number, inner: Point): boolean;
	move(event: PointerEvent, inner: Point): boolean;
	up(event: PointerEvent): boolean;
	/** The chart re-routes the press, or it lost capture: end the drag as it stands. */
	dragEnd(): void;
}

export interface BrushCellOptions extends BrushCellHooks {
	/** The brush, as named in the warning when the cell already has one. */
	name: string;
	/** The cell's activator (hover, settling): ChartContext.activators. */
	activate(): void;
	/** The pixels the brush spans, released when the cell goes (CellPixels). */
	pixels: CellPixels;
	/** The cell goes: end what it holds (a drag, its readouts), before its pixels are released. */
	end(): void;
}

/**
 * A brush in one chart cell: what every brush's cell does alike. It registers
 * the cell's activator and pointer hooks (one brush a cell: a second one warns
 * and takes them; teardown gives them up only if still this brush's), follows
 * pan mode (Space), and ends with the cell. Call during the cell component's
 * initialisation; it puts the returned `keys` on `<svelte:window>`.
 */
export function brushCell(chart: ChartContext, options: BrushCellOptions) {
	let panMode = false;
	const keys = createPanModeHandlers(
		(active) => {
			panMode = active;
		},
		() => chart.reroutePress()
	);

	const { activate, pixels } = options;
	chart.activators.add(activate);
	onDestroy(() => {
		chart.activators.delete(activate);
		options.end();
		// Its size stays the brush's until another cell activates it.
		pixels.release(chart);
	});

	onMount(() => {
		const { down, move, up, dragEnd } = options;
		// A cell has one pointer-down hook: a second brush in it (IntervalX and
		// IntervalY together) would silently replace the first.
		if (chart.onInteractorPointerDown)
			console.warn(
				`fjader: a chart cell already has a brush; ${options.name} replaces it. ` +
					'Use one brush per chart (Interval2D for both axes).'
			);
		chart.onInteractorPointerDown = down;
		chart.onInteractorPointerMove = move;
		chart.onInteractorPointerUp = up;
		chart.onInteractorDragEnd = dragEnd;

		return () => {
			// Only if they are still this brush's: another brush in the cell may
			// have taken them since (the warning above), and keeps them.
			if (chart.onInteractorPointerDown === down) {
				chart.onInteractorPointerDown = null;
				chart.onInteractorPointerMove = null;
				chart.onInteractorPointerUp = null;
				chart.onInteractorDragEnd = null;
			}
		};
	});

	return {
		/** The window's key handlers, for `<svelte:window>`. */
		keys,
		/** Space is held: a press falls through to the chart, which pans. */
		get panMode(): boolean {
			return panMode;
		},
		/**
		 * Capture the pointer of a press the brush took. Without capture no
		 * release may reach this cell, and a drag held waiting for one would
		 * block the brush in every cell: on failure `abandon` runs and the press
		 * is the chart's.
		 */
		capture(target: Element, pointerId: number, abandon: () => void): boolean {
			try {
				target.setPointerCapture(pointerId);
				return true;
			} catch {
				abandon();
				return false;
			}
		}
	};
}
