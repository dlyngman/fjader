// =============================================================================
// SymlogScaleState.svelte.ts - Symmetric log scale (handles zero and negatives)
// =============================================================================

import { scaleSymlog, scaleLog } from 'd3-scale';
import type { ScaleSymLog } from 'd3-scale';
import { format } from 'd3-format';
import { untrack } from 'svelte';
import { PerView, distinctSpecifier, pointFormat } from './point-format';
import {
	LinearScaleState,
	DEFAULT_PAN_LIMIT,
	DEFAULT_ZOOM_LIMIT,
	MAX_SHOWN
} from './LinearScaleState.svelte';
import type { LinearScaleOptions, GpuScaleState } from './LinearScaleState.svelte';
import type { GPUCoordinator } from '$lib/gpu/GPUCoordinator.svelte';
import type { ScaleSpace } from './scale-space';

export interface SymlogScaleOptions extends LinearScaleOptions {
	constant?: number;
}

/**
 * SymlogScaleState extends LinearScaleState with symmetric log mapping.
 *
 * Transform: sign(x) * log(1 + |x / C|) where C is the constant parameter.
 * Handles zero and negative values — no domain restrictions.
 *
 * GPU: pre-computes symlog(domainMin), symlog(domainMax), scale, and passes C in p4.
 */
export class SymlogScaleState extends LinearScaleState {
	override get scaleType(): 'symlog' {
		return 'symlog' as const;
	}

	override get space(): ScaleSpace {
		return this.#space;
	}

	#constant: number;
	#space: ScaleSpace;
	#symlogScale: ScaleSymLog<number, number>;
	static #pointFormat = format('.4~s');
	#view = () => this.domain.current;
	#distinct = new PerView((specifier, min, max, count) => {
		const labels = this.#magnitudes(min, max, count);
		const shown = this.ticksFor(min, max, count).filter(
			(tick) => tick === 0 || labels(Math.abs(tick)) !== ''
		);
		return distinctSpecifier(specifier, shown);
	});

	constructor(
		name: string,
		extent: [number, number] = [0, 100],
		type: string = 'symlog',
		zoomLimits: [number, number] = [DEFAULT_PAN_LIMIT, DEFAULT_ZOOM_LIMIT],
		options: SymlogScaleOptions = {},
		gpuCoordinator: GPUCoordinator | null = null
	) {
		super(name, extent, type ?? 'symlog', zoomLimits, options, gpuCoordinator);
		this.#constant = options.constant ?? 1;
		this.#space = { kind: 'symlog', constant: this.#constant };
		this.#symlogScale = scaleSymlog().constant(this.#constant);
		this._reinitScale();
	}

	/** The C parameter for the symlog transform. */
	get constant(): number {
		return this.#constant;
	}

	// ===========================================================================
	// SYMLOG MATH
	// ===========================================================================

	#symlog(value: number): number {
		const c = this.#constant;
		return Math.sign(value) * Math.log1p(Math.abs(value / c));
	}

	#symexp(value: number): number {
		const c = this.#constant;
		return Math.sign(value) * c * (Math.exp(Math.abs(value)) - 1);
	}

	// ===========================================================================
	// TEMPLATE METHOD OVERRIDES
	// ===========================================================================

	protected override toSpringSpace(value: number): number {
		return this.#symlog(value);
	}

	protected override fromSpringSpace(value: number): number {
		return this.#symexp(value);
	}

	protected override transformForGpu(min: number, max: number, out: GpuScaleState): void {
		const sMin = this.#symlog(min);
		const sMax = this.#symlog(max);
		const sRange = sMax - sMin;
		out.domainMin = sMin;
		out.domainMax = sMax;
		out.domainScale = sRange === 0 ? 0 : 1 / sRange;
		out.p4 = this.#constant; // symlog constant C
	}

	protected override normalizeValue(value: number, min: number, max: number): number {
		const sMin = this.#symlog(min);
		const sMax = this.#symlog(max);
		const sVal = this.#symlog(value);
		const sRange = sMax - sMin;
		return sRange === 0 ? 0 : (sVal - sMin) / sRange;
	}

	protected override denormalizeValue(t: number, min: number, max: number): number {
		const sMin = this.#symlog(min);
		const sMax = this.#symlog(max);
		return this.#symexp(sMin + t * (sMax - sMin));
	}

	// ===========================================================================
	// D3 SCALE INTERFACE
	// ===========================================================================

	/**
	 * Format a single value for point display (crosshair, tooltip).
	 * Unlike tickFormat(), always returns a readable string — D3 log
	 * tickFormat returns '' for non-significant values.
	 */
	protected override formatPointValue(
		value: number,
		specifier?: string,
		resolution?: number
	): string {
		if (!specifier) return SymlogScaleState.#pointFormat(value);
		// Untracked: a readout is written again when its value is, not on every
		// frame of a zoom.
		const view = untrack(this.#view);
		const distinct = this.#distinct.of(specifier, view[0], view[1], null, this.defaultTickCount);
		return pointFormat(distinct, resolution)(value);
	}

	override getBaseScale(axis: string, size: number): ScaleSymLog<number, number> {
		this.#symlogScale.range(axis === 'x' ? [0, size] : [size, 0]);
		return this.#symlogScale;
	}

	/** D3 log domain for the positive half. */
	#logDomain(
		min: number,
		max: number
	): {
		hasZero: boolean;
		hasPos: boolean;
		hasNeg: boolean;
		posDomain: [number, number];
		negDomain: [number, number];
	} {
		const c = this.#constant;
		return {
			hasZero: min <= 0 && max >= 0,
			hasPos: max > c,
			hasNeg: min < -c,
			posDomain: max > c ? [Math.max(c, min > 0 ? min : c), max] : [c, c],
			negDomain: min < -c ? [Math.max(c, max < 0 ? -max : c), -min] : [c, c]
		};
	}

	protected override get defaultTickCount(): number {
		return 10;
	}

	override getTicks(count: number = 10): number[] {
		return super.getTicks(count);
	}

	protected override ticksFor(min: number, max: number, count: number): number[] {
		if (!isFinite(min) || !isFinite(max) || min >= max) return [];

		// D3 symlog .ticks() uses linear spacing — useless for a log-like scale.
		// Delegate to D3 log's ticks() for each half — it dynamically adapts:
		// few decades → full 1-9 sub-decade, many decades → powers of 10 only.
		// Pass count directly to each half (no splitting) so both halves get
		// the same density as a standalone D3 log scale.
		const { hasZero, hasPos, hasNeg, posDomain, negDomain } = this.#logDomain(min, max);
		const ticks: number[] = [];

		if (hasZero) ticks.push(0);

		if (hasPos) {
			for (const t of scaleLog().domain(posDomain).ticks(count)) {
				if (t > 0 && t >= min && t <= max) ticks.push(t);
			}
		}
		if (hasNeg) {
			for (const t of scaleLog().domain(negDomain).ticks(count)) {
				if (t > 0 && -t >= min && -t <= max) ticks.push(-t);
			}
		}

		return [...new Set(ticks)].sort((a, b) => a - b);
	}

	/**
	 * D3 log's tick format over the magnitudes on screen, either sign's (SI
	 * prefixes, the in-between ticks thinned to ''): an all-negative axis is
	 * labelled as its magnitudes are, `−1k`, not as raw numbers. With a
	 * specifier, which ticks show is still the magnitude's call, but the label
	 * is the specifier's of the value itself, so its sign is the value's
	 * (`+1,000`, `−1,000`, `+0`), more precise where two would read alike.
	 */
	protected override buildTickFormat(
		count: number = 10,
		specifier?: string
	): (value: number) => string {
		const [min, max] = this.domainForReactivity;
		const magnitude = this.#magnitudes(min, max, count);
		const exact = specifier ? pointFormat(this.#distinct.of(specifier, min, max, count)) : null;

		return (value: number) => {
			if (value === 0) return exact ? exact(0) : '0';
			const label = magnitude(Math.abs(value));
			if (!label) return '';
			if (exact) return exact(value);
			return value < 0 ? '\u2212' + label : label;
		};
	}

	/** D3 log's labels of the magnitudes in view, the in-between ones thinned to ''. */
	#magnitudes(min: number, max: number, count: number): (magnitude: number) => string {
		// Thinned as for the default count at least: fewer ticks asked for (an
		// axis asks for 5) are not thinned twice.
		const thin = Math.max(count, this.defaultTickCount);
		const { hasPos, hasNeg, posDomain, negDomain } = this.#logDomain(min, max);
		const lo = Math.min(hasPos ? posDomain[0] : Infinity, hasNeg ? negDomain[0] : Infinity);
		const hi = Math.max(hasPos ? posDomain[1] : -Infinity, hasNeg ? negDomain[1] : -Infinity);
		return lo < hi
			? (scaleLog().domain([lo, hi]).tickFormat(thin) as (v: number) => string)
			: String;
	}

	// ===========================================================================
	// EXTENT MANAGEMENT
	// ===========================================================================

	protected override setDomainLimits(min: number, max: number): void {
		const sMin = this.#symlog(min);
		const sMax = this.#symlog(max);
		const sRange = sMax - sMin;

		// Pan boundaries in symlog space, no further than the GPU has values for.
		this.domainLimits.min = Math.max(
			Math.min(min, -MAX_SHOWN),
			this.#symexp(sMin - this.zoomLimits.max * sRange)
		);
		this.domainLimits.max = Math.min(
			Math.max(max, MAX_SHOWN),
			this.#symexp(sMax + this.zoomLimits.max * sRange)
		);
		// minWidth unused — zoom depth enforced in visual space by base class
		this.domainLimits.minWidth = 0;
	}

	/** Symlog-aware nice. */
	protected override niceExtent(lo: number, hi: number, out: Float64Array): void {
		if (!(lo < hi)) {
			out[0] = lo;
			out[1] = hi;
			return;
		}
		const niced = scaleSymlog().constant(this.#constant).domain([lo, hi]).nice().domain();
		out[0] = niced[0];
		out[1] = niced[1];
	}
}
