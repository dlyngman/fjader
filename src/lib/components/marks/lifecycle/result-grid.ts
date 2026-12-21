/**
 * What one result of a mark is as a GRID: the channels its rows are aligned
 * on, and, for a mark binned on one axis, its bins' edges with their
 * validated layout. One object a result, so what reads the rows at stride (a
 * path's layout, a rebin's map, a fit over the bins in view) reads the same
 * answer, worked out once.
 *
 * Each part is worked out when first asked for and kept: a result nobody
 * reads at stride costs nothing. Holds references to the result's columns,
 * as the result does.
 */

import type { DataAccessor } from '$lib/data/DataAccessor';
import type { BinWindow } from '$lib/types';
import { binLayout, type BinLayout } from './bin-layout';
import type { QueryParts } from '$lib/query-engine/query-builder';

/** The bins of a dense result on its binned axis. */
export interface GridBins {
	/**
	 * The bins' lower and upper edges, a row each: exactly (a Float64Array of
	 * seconds from the scale's origin) where the result carries a time bin's
	 * exact edges, else the edge channels' f32.
	 */
	readonly lower: ArrayLike<number>;
	readonly upper: ArrayLike<number>;
	/** Whether the edges are the exact ones. */
	readonly exact: boolean;
	/** Facets × bins × series, checked against the rows at stride. */
	readonly layout: BinLayout;
}

/** The channels a query's rows are aligned on, as its transforms promise (TransformCompiler.alignment). */
export type Alignment = (
	channels: string[],
	facts: {
		groupKeys: QueryParts['groupKeys'];
		bins: QueryParts['bins'] | null;
		binWindow: BinWindow | null;
	}
) => string[] | null;

export class ResultGrid {
	/** The result's rows: at least one. */
	readonly data: DataAccessor;
	/** The parts the result was computed from, or null: not stamped on it. */
	readonly parts: QueryParts | null;
	/** The window it was computed over, or null: the whole extent. */
	readonly window: BinWindow | null;
	#axis: 'x' | 'y' | null;
	#alignment: Alignment;

	/**
	 * `axis`: the mark's binned axis, when exactly one is. `alignment`: asked
	 * exactly as the query's assembly asks when it orders the rows, so this
	 * and the rows cannot disagree.
	 */
	constructor(
		data: DataAccessor,
		parts: QueryParts | null,
		window: BinWindow | null,
		axis: 'x' | 'y' | null,
		alignment: Alignment
	) {
		this.data = data;
		this.parts = parts;
		this.window = window;
		this.#axis = axis;
		this.#alignment = alignment;
	}

	#channels: string[] | undefined;
	/** The result's channels, in select order; none without its parts. */
	get channels(): string[] {
		return (this.#channels ??= this.parts ? Object.keys(this.parts.selectDef) : []);
	}

	#aligned: string[] | null | undefined;
	/**
	 * The channels the rows are aligned on: the first is the axis whose rows
	 * are one a category or a bin, the rest the crossed keys (a series, the
	 * facet) in the order the rows are sorted by. Null when the rows are not
	 * aligned, or without the result's parts.
	 */
	get aligned(): string[] | null {
		if (this.#aligned !== undefined) return this.#aligned;
		const parts = this.parts;
		return (this.#aligned = parts
			? this.#alignment(this.channels, {
					groupKeys: parts.groupKeys,
					bins: parts.bins ?? null,
					// The window this result was computed over, as with its parts.
					binWindow: this.window
				})
			: null);
	}

	#bins: GridBins | null | undefined;
	/**
	 * The bins on the binned axis (its `1` and `2` edge channels), or null:
	 * the mark is not binned on one axis, an edge is not in the result, or
	 * the rows are not the dense layout (bin-layout.ts).
	 */
	get bins(): GridBins | null {
		if (this.#bins !== undefined) return this.#bins;
		const axis = this.#axis;
		if (!axis) return (this.#bins = null);
		// Exactly where the result has them: far from the origin, bins narrower
		// than an f32's step share their f32 edges, and would read as one bin.
		const exactOf = (this.data as { binEdges?: (channel: string) => Float64Array | null }).binEdges;
		const exactLower = exactOf?.call(this.data, `${axis}1`) ?? null;
		const exactUpper = exactOf?.call(this.data, `${axis}2`) ?? null;
		const exact = !!exactLower && !!exactUpper;
		const lower = exact
			? exactLower
			: (this.data.getColumn(`${axis}1`) as ArrayLike<number> | null);
		const upper = exact
			? exactUpper
			: (this.data.getColumn(`${axis}2`) as ArrayLike<number> | null);
		if (!lower || !upper) return (this.#bins = null);
		const layout = binLayout(lower, this.data.length);
		return (this.#bins = layout ? { lower, upper, layout, exact } : null);
	}
}
