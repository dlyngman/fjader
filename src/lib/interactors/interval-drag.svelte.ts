import { BrushState1D, BrushState2D } from './brush-state.svelte';
import { closeTo, isDragging } from './brush-utils';
import type { BrushHandle } from './brush-utils';
import type { ChartContext, D3Scale } from '$lib/types';

/** A cell's scale for one axis (continuous: it inverts pixels to data). */
export type DragScale = D3Scale;

/** What a drag writes: the selection a brush holds, and its removal. */
export interface DragSink<R extends (...args: number[]) => boolean> {
	/**
	 * The range changed (deduplicated, min before max): write the clause. True
	 * if it wrote; false (no column yet, destroyed) leaves the range unwritten,
	 * so the next emit of the same range tries again.
	 */
	range: R;
	/** The range is gone: take the clause down. */
	clear(): void;
}

/**
 * The data value of the edge that stays while the other is dragged: the one
 * opposite the moving edge on screen. `lowMoves`: the moving edge is the one
 * at the lower pixel (left, top). By screen, not by data order, so an
 * inverted scale (y) resizes the edge under the handle.
 */
function fixedEdge(lowMoves: boolean, d0: number, d1: number, scale: DragScale): number {
	const d0Low = scale(d0) <= scale(d1);
	return lowMoves === d0Low ? d1 : d0;
}

export type Range1D = (min: number, max: number) => boolean;
export type Range2D = (x0: number, x1: number, y0: number, y1: number) => boolean;

/** What a face (IntervalDrag1D, IntervalDrag2D) tells the core it drives. */
interface DragAxes {
	/** The brush whose phase is the drag's, and whose clear clears every axis. */
	top: { phase: BrushState1D['phase']; clear(): void };
	/** One brush state per axis, in coordinate order. */
	axes: readonly BrushState1D[];
	/**
	 * A press on `handle`: write, per axis, the edge its resize moves into
	 * `dir`, and label the handle on the brush state.
	 */
	resize(handle: BrushHandle, dir: Int8Array): void;
	/** The drag is idle: the handle's labels go. */
	unlabel(): void;
	/** Write `range` (min, max per axis, in axis order): the sink's range. */
	write(range: Float64Array): boolean;
	/** The range is gone: the sink's clear. */
	erase(): void;
}

/**
 * A brush's drag over one or two axes, held once per chart and driven by its
 * cells. The range is in data space, so every cell draws it with its own
 * scale. A drag belongs to the cell that pressed (`owner`, its chart context)
 * and to the pointer that pressed: a press in another cell is declined until
 * it ends (`held`), and moves or releases from another cell, or from another
 * pointer (a second finger or pen), are not its own. Pointer capture stays with
 * the cell, which owns the element. Allocation-free per move and per emit.
 */
export class IntervalDrag {
	readonly #d: DragAxes;
	#owner: object | null = null;
	/** The pointer that pressed (its pointerId), while a cell owns the drag. */
	#pointer = -1;
	/** Where the last move left the pointer, per axis: a move of the body shifts the brush by the step from it. */
	readonly #anchor = new Float64Array(2);
	/**
	 * Where the press was, per axis: a drag once the pointer is past the
	 * threshold from HERE. Not from #anchor, which a move of the body follows
	 * step by step: a slow drag, each step under the threshold, would never have
	 * counted as one, and its release, a click, cleared the brush it had moved.
	 */
	readonly #press = new Float64Array(2);
	#hasDragged = false;
	/**
	 * The edge a resize moves, per axis, from the press's handle: -1 the one
	 * at the lower pixel (left, top), 1 the other, 0 neither.
	 */
	readonly #dir = new Int8Array(2);
	/** The edge a resize keeps (data), per axis, from its first move; NaN: none yet. */
	readonly #fixed = new Float64Array([NaN, NaN]);
	/** The range to write (min, max per axis), and the last written; NaN: none. */
	readonly #range = new Float64Array(4);
	readonly #last = new Float64Array([NaN, NaN, NaN, NaN]);

	constructor(d: DragAxes) {
		this.#d = d;
	}

	/** Whether `owner` (a cell) holds the drag; with `pointerId`, through that pointer. */
	owns(owner: object, pointerId?: number): boolean {
		return this.#owner === owner && (pointerId === undefined || pointerId === this.#pointer);
	}

	/** Whether any cell holds a drag. */
	get held(): boolean {
		return this.#owner !== null;
	}

	/** Each axis's brush state, in coordinate order. */
	get axes(): readonly BrushState1D[] {
		return this.#d.axes;
	}

	/** What the drag is doing: idle, creating, moving or resizing. */
	get phase(): BrushState1D['phase'] {
		return this.#d.top.phase;
	}

	/** Every axis has a range. */
	get active(): boolean {
		const { axes } = this.#d;
		for (let i = 0; i < axes.length; i++) if (!axes[i].active) return false;
		return true;
	}

	/** A press at (c0, c1) inner pixels, on `handle` of the rectangle or on the plot (null). */
	pressAt(
		owner: object,
		pointerId: number,
		c0: number,
		c1: number,
		handle: BrushHandle | null
	): boolean {
		const { top } = this.#d;
		if (this.#owner !== null || top.phase !== 'idle') return false;
		this.#owner = owner;
		this.#pointer = pointerId;
		this.#anchor[0] = this.#press[0] = c0;
		this.#anchor[1] = this.#press[1] = c1;
		this.#hasDragged = false;
		if (handle === 'move') {
			top.phase = 'moving';
		} else if (handle) {
			top.phase = 'resizing';
			this.#dir.fill(0);
			this.#d.resize(handle, this.#dir);
		}
		return true;
	}

	/** A move of the owner's pointer to (c0, c1), through the cell's scale per axis. */
	moveTo(
		owner: object,
		pointerId: number,
		c0: number,
		s0: DragScale,
		c1: number,
		s1: DragScale | null
	): boolean {
		if (!this.owns(owner, pointerId)) return false;
		const { top, axes } = this.#d;
		const two = axes.length > 1;
		if (
			!this.#hasDragged &&
			isDragging(this.#press[0], c0, two ? this.#press[1] : 0, two ? c1 : 0)
		) {
			this.#hasDragged = true;
			if (top.phase === 'idle') {
				if (this.active) this.clear();
				top.phase = 'creating';
			}
		}
		for (let i = 0; i < axes.length; i++) {
			const brush = axes[i];
			const c = i === 0 ? c0 : c1;
			const scale = (i === 0 ? s0 : s1)!;
			if (top.phase === 'creating') {
				brush.setFromScreen(this.#anchor[i], c, scale);
			} else if (top.phase === 'moving') {
				brush.shiftByScreen(c - this.#anchor[i], scale);
				this.#anchor[i] = c;
			} else if (top.phase === 'resizing' && this.#dir[i] !== 0) {
				// The edge kept is found by screen side on the first move and kept
				// for the whole drag: dragged past it, min and max just swap.
				if (Number.isNaN(this.#fixed[i]))
					this.#fixed[i] = fixedEdge(
						this.#dir[i] === -1,
						brush.dataMin as number,
						brush.dataMax as number,
						scale
					);
				const fixed = this.#fixed[i];
				const at = scale.invert!(c);
				brush.setExtent(Math.min(fixed, at), Math.max(fixed, at));
			}
		}
		this.emit();
		return true;
	}

	/** The owner's pointer's release. A press that never moved is a click: it clears the brush. */
	release(owner: object, pointerId: number): boolean {
		if (!this.owns(owner, pointerId)) return false;
		this.#owner = null;
		const { phase } = this.#d.top;
		if (!this.#hasDragged && this.active && (phase === 'idle' || phase === 'moving')) {
			this.clear();
			return true;
		}
		this.#endDrag();
		return true;
	}

	/**
	 * The owner's press ends without a release: re-routed (pan mode), capture
	 * lost or failed, or its cell went away. The drag stays as it stands, and
	 * writes nothing more: every move already wrote it.
	 */
	abandon(owner: object): void {
		if (owner !== this.#owner) return;
		this.#owner = null;
		this.#idle();
	}

	/** Shift+wheel on the rectangle: scale it about its centre on screen, through the cell's scales. */
	zoomAxes(scaleFactor: number, s0: DragScale, s1: DragScale | null): void {
		// Not during a drag: a resize keeps the edge it started from, which a
		// zoom would move under it.
		if (!this.active || this.#owner !== null) return;
		const { axes } = this.#d;
		for (let i = 0; i < axes.length; i++) axes[i].zoomOnScreen(scaleFactor, (i === 0 ? s0 : s1)!);
		this.emit();
	}

	/**
	 * Clear the brush when a domain no longer holds it. The domains are
	 * getters, read only while a brush is drawn: an effect calling this with no
	 * brush then tracks the brush alone, not a domain that moves every frame.
	 */
	protected validateAxes(
		d0: () => ArrayLike<number> | null,
		d1: (() => ArrayLike<number> | null) | null
	): void {
		if (!this.active) return;
		const { axes } = this.#d;
		let bad = false;
		// Every axis checked: validate() clears its own axis when out of range.
		// Always as 'linear': fjader's time scales use float offsets, not Dates.
		for (let i = 0; i < axes.length; i++) {
			const d = (i === 0 ? d0 : d1!)();
			if (d != null && !axes[i].validate(d[0], d[1], 'linear')) bad = true;
		}
		if (bad) this.clear();
	}

	/** Write the range if it changed. */
	emit(): void {
		if (!this.active) return;
		const { axes } = this.#d;
		const range = this.#range;
		const last = this.#last;
		let same = true;
		for (let i = 0; i < axes.length; i++) {
			const a = axes[i].dataMin as number;
			const b = axes[i].dataMax as number;
			range[2 * i] = Math.min(a, b);
			range[2 * i + 1] = Math.max(a, b);
			if (!closeTo(range[2 * i], last[2 * i]) || !closeTo(range[2 * i + 1], last[2 * i + 1]))
				same = false;
		}
		if (same) return;
		if (!this.#d.write(range)) return;
		last.set(range);
	}

	clear(): void {
		this.#d.top.clear();
		this.#last.fill(NaN);
		this.#d.erase();
	}

	/** A range set from outside (a linked chart's pan): drawn, remembered, not written back. */
	protected external(axis: number, min: number, max: number): void {
		this.#d.axes[axis].setExtent(min, max);
		this.#last[2 * axis] = min;
		this.#last[2 * axis + 1] = max;
	}

	#endDrag(): void {
		if (this.#d.top.phase !== 'idle') this.emit();
		this.#idle();
	}

	#idle(): void {
		this.#d.top.phase = 'idle';
		this.#d.unlabel();
		this.#hasDragged = false;
		this.#fixed.fill(NaN);
	}
}

/** A one-axis brush's drag: IntervalDrag on one coordinate and one scale. */
export class IntervalDrag1D extends IntervalDrag {
	readonly brush: BrushState1D;

	constructor(sink: DragSink<Range1D>) {
		const brush = new BrushState1D();
		super({
			top: brush,
			axes: [brush],
			resize(handle, dir) {
				const low = handle === 'left' || handle === 'top';
				brush.resizeEdge = low ? 'start' : 'end';
				dir[0] = low ? -1 : 1;
			},
			unlabel() {
				brush.resizeEdge = null;
			},
			write: (range) => sink.range(range[0], range[1]),
			erase: () => sink.clear()
		});
		this.brush = brush;
	}

	/**
	 * A press at `coord` (inner pixels on the brush's axis), on `handle` of the
	 * rectangle or on the plot (null). False when declined: another cell's drag
	 * is under way.
	 */
	press(owner: object, pointerId: number, coord: number, handle: BrushHandle | null): boolean {
		return this.pressAt(owner, pointerId, coord, 0, handle);
	}

	/** A move of the owner's pointer to `coord`, through its cell's scale; another pointer's is not the drag. */
	move(owner: object, pointerId: number, coord: number, scale: DragScale): boolean {
		return this.moveTo(owner, pointerId, coord, scale, 0, null);
	}

	/** Shift+wheel on the rectangle: scale it about its centre on screen, through the cell's scale. */
	zoom(scaleFactor: number, scale: DragScale): void {
		this.zoomAxes(scaleFactor, scale, null);
	}

	/** A range set from outside (a linked chart's pan): drawn, remembered, not written back. */
	setExternal(min: number, max: number): void {
		this.external(0, min, max);
	}

	/** Clear the brush when the domain no longer holds it (read only while a brush is drawn). */
	validate(domain: () => ArrayLike<number> | null): void {
		this.validateAxes(domain, null);
	}
}

/** A two-axis brush's drag: IntervalDrag on a point and a scale per axis. */
export class IntervalDrag2D extends IntervalDrag {
	readonly brush: BrushState2D;

	constructor(sink: DragSink<Range2D>) {
		const brush = new BrushState2D();
		super({
			top: brush,
			axes: [brush.x, brush.y],
			resize(handle, dir) {
				if (handle === 'nw' || handle === 'ne' || handle === 'sw' || handle === 'se') {
					brush.resizeCorner = handle;
					brush.x.resizeEdge = null;
					brush.y.resizeEdge = null;
					dir[0] = handle.includes('w') ? -1 : 1;
					dir[1] = handle.includes('n') ? -1 : 1;
				} else {
					brush.resizeCorner = null;
					brush.x.resizeEdge = handle === 'left' || handle === 'right' ? handle : null;
					brush.y.resizeEdge = handle === 'top' || handle === 'bottom' ? handle : null;
					if (handle === 'left' || handle === 'right') dir[0] = handle === 'left' ? -1 : 1;
					if (handle === 'top' || handle === 'bottom') dir[1] = handle === 'top' ? -1 : 1;
				}
			},
			unlabel() {
				brush.resizeCorner = null;
				brush.x.resizeEdge = null;
				brush.y.resizeEdge = null;
			},
			write: (range) => sink.range(range[0], range[1], range[2], range[3]),
			erase: () => sink.clear()
		});
		this.brush = brush;
	}

	press(
		owner: object,
		pointerId: number,
		x: number,
		y: number,
		handle: BrushHandle | null
	): boolean {
		return this.pressAt(owner, pointerId, x, y, handle);
	}

	move(
		owner: object,
		pointerId: number,
		x: number,
		y: number,
		xScale: DragScale,
		yScale: DragScale
	): boolean {
		return this.moveTo(owner, pointerId, x, xScale, y, yScale);
	}

	zoom(scaleFactor: number, xScale: DragScale, yScale: DragScale): void {
		this.zoomAxes(scaleFactor, xScale, yScale);
	}

	/** As IntervalDrag1D.validate: the domains read only while a brush is drawn. */
	validate(
		xDomainOf: () => ArrayLike<number> | null,
		yDomainOf: () => ArrayLike<number> | null
	): void {
		this.validateAxes(xDomainOf, yDomainOf);
	}
}

/**
 * The pixels a brush spans, for preagg (bins per pixel): the inner size of the
 * cell that last activated the brush or pressed in it. A facet cell is smaller
 * than the chart, and cells measure themselves, so only a cell can say.
 * Unfaceted, it is the one cell. When that cell goes away, its last size is
 * kept: the clause outlives it, and a 0-pixel view would fail every table.
 */
export class CellPixels {
	#cell: ChartContext | null = null;
	#width = 0;
	#height = 0;

	/** From now on, measure in `cell`. */
	use(cell: ChartContext): void {
		this.#cell = cell;
	}

	/** `cell` is going away: keep its size if it is the one measured in. */
	release(cell: ChartContext): void {
		if (this.#cell !== cell) return;
		this.#width = cell.innerWidth;
		this.#height = cell.innerHeight;
		this.#cell = null;
	}

	/** 0 before any cell activated the brush. */
	get width(): number {
		return this.#cell ? this.#cell.innerWidth : this.#width;
	}

	get height(): number {
		return this.#cell ? this.#cell.innerHeight : this.#height;
	}
}

/**
 * What a brush declaration holds once for its chart and hands to each of its
 * cells: the drag, and the pixels the selection is measured in.
 */
export interface IntervalShared<D> {
	readonly drag: D;
	readonly pixels: CellPixels;
	/** The registration's activator. */
	readonly activate: () => void;
}
