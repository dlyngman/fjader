import type { D3Scale } from '$lib/types';
import { requiresPositiveDomain, isTemporalScale } from '$lib/scales/scale-categories';

type BrushPhase = 'idle' | 'creating' | 'moving' | 'resizing';
type ResizeEdge = 'start' | 'end' | 'left' | 'right' | 'top' | 'bottom' | null;
type ResizeCorner = 'nw' | 'ne' | 'sw' | 'se' | null;

export class BrushState1D {
	// Data-space bounds (source of truth)
	dataMin: number | Date | null = $state(null);
	dataMax: number | Date | null = $state(null);

	// Interaction phase
	phase: BrushPhase = $state('idle');
	resizeEdge: ResizeEdge = $state(null);

	/** A getter, not $derived: as cheap, and also right where runes compile for the server (Vitest). */
	get active(): boolean {
		return this.dataMin != null && this.dataMax != null;
	}

	// Screen coordinate conversions (using D3 scale)
	screenMin(scale: D3Scale): number {
		return scale(this.dataMin);
	}

	screenMax(scale: D3Scale): number {
		return scale(this.dataMax);
	}

	screenExtent(scale: D3Scale): [number, number] {
		return [this.screenMin(scale), this.screenMax(scale)].sort((a, b) => a - b) as [number, number];
	}

	// Set from screen coordinates (during gesture)
	setFromScreen(screenMin: number, screenMax: number, scale: D3Scale): void {
		// Convert to data space first, then sort data values
		// This handles inverted scales (like Y-axis) correctly
		const data1 = scale.invert!(screenMin);
		const data2 = scale.invert!(screenMax);
		const sorted = [data1, data2].sort((a, b) => a - b);
		this.dataMin = sorted[0];
		this.dataMax = sorted[1];
	}

	/**
	 * Shift by a delta in pixels (a move of the body). Each end through the
	 * scale: one delta in data, taken at pixel 0, is the same distance on
	 * screen only where the scale is linear. On a log axis it left one end
	 * nearly where it was.
	 */
	shiftByScreen(screenDelta: number, scale: D3Scale): void {
		this.dataMin = scale.invert!(scale(this.dataMin) + screenDelta);
		this.dataMax = scale.invert!(scale(this.dataMax) + screenDelta);
	}

	/**
	 * Scale the brush about its centre ON SCREEN (shift+wheel), which is its
	 * centre in data only on a linear scale: scaled in data, a brush on a log
	 * axis grew to one side and below 0.
	 */
	zoomOnScreen(factor: number, scale: D3Scale): void {
		const a = scale(this.dataMin);
		const b = scale(this.dataMax);
		const centre = (a + b) / 2;
		const half = ((b - a) / 2) * factor;
		this.dataMin = scale.invert!(centre - half);
		this.dataMax = scale.invert!(centre + half);
	}

	clear(): void {
		this.dataMin = null;
		this.dataMax = null;
		this.phase = 'idle';
		this.resizeEdge = null;
	}

	// Normalize to ensure dataMin <= dataMax (swap if needed)
	normalize(): void {
		if (this.dataMin != null && this.dataMax != null && this.dataMin > this.dataMax) {
			const temp = this.dataMin;
			this.dataMin = this.dataMax;
			this.dataMax = temp;
		}
	}

	// Set both values (Svelte 5 batches these updates automatically)
	setExtent(min: number | Date, max: number | Date): void {
		this.dataMin = min;
		this.dataMax = max;
	}

	// Validate brush for current scale
	/** Against the domain [domainMin, domainMax], as numbers: no allocation, for per-frame checks. */
	validate(domainMin: number, domainMax: number, scaleType: string): boolean {
		if (!this.active) return true;

		// Log scales require positive values
		if (requiresPositiveDomain(scaleType)) {
			if ((this.dataMin as number) <= 0 || (this.dataMax as number) <= 0) {
				this.clear();
				return false;
			}
		}

		// Time scales require Date objects
		if (isTemporalScale(scaleType)) {
			if (!(this.dataMin instanceof Date) || !(this.dataMax instanceof Date)) {
				this.clear();
				return false;
			}
		}

		// Check if brush is entirely outside the domain — clear if so.
		// Don't clamp to domain bounds: the brush should retain its full extent
		// even when partially off-screen, so dragging it back restores the size.
		if ((this.dataMax as number) <= domainMin || (this.dataMin as number) >= domainMax) {
			this.clear();
			return false;
		}

		return true;
	}
}

export class BrushState2D {
	// X and Y dimensions
	x = new BrushState1D();
	y = new BrushState1D();

	phase: BrushPhase = $state('idle');
	resizeCorner: ResizeCorner = $state(null);

	get active(): boolean {
		return this.x.active && this.y.active;
	}

	clear(): void {
		this.x.clear();
		this.y.clear();
		this.phase = 'idle';
		this.resizeCorner = null;
	}
}
