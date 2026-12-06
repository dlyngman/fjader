// =============================================================================
// DotsRung — adaptive uniform modifier rung for auto-dots
//
// Zoom/density-driven only (never Shift+scroll). Spring-animated dot radius
// fades in at sparse density. Implements AnimatedSource so GPUCoordinator
// steps the spring at 360Hz only while moving, wakes when idle, drops it at
// rest, and snaps to the exact resting target (0 or baseR) in _markAtRest.
//
// Only created when dots are enabled — the mark gates on lodDotsEnabled.
// =============================================================================

import { Spring } from '$lib/animation/Spring';
import type { AnimatedSource, GPUCoordinator } from '$lib/gpu/GPUCoordinator.svelte';
import type { DensityHost } from './DensityHost.svelte';
import type { LODRung } from './rung-types';

/** Sub-pixel rest threshold for dot radius (px). */
const DOT_PRECISION = 0.005;

// JS implementation of GLSL smoothstep (Hermite interpolation)
function smoothstep(edge0: number, edge1: number, x: number): number {
	const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
	return t * t * (3 - 2 * t);
}

export class DotsRung implements LODRung, AnimatedSource {
	readonly name = 'dots';
	destroyed: boolean = false;

	// --- Dependencies ---
	#densityHost: DensityHost;
	#gpuCoordinator: GPUCoordinator;
	#getThreshold: () => number;
	#getBaseR: () => number;

	// --- Spring + GPU write target ---
	#spring: Spring;
	#writeDotRadius: ((r: number) => void) | null = null;
	#invalidateLayer: (() => void) | null = null;

	// --- Reactive ---
	get active(): boolean {
		return this.#densityHost.ctx.measured && this.#densityHost.ctx.avgSpacing > 8;
	}

	/** Target dot radius for the current density (0 when unmeasured or dense). */
	get targetRadius(): number {
		return this.#computeTarget();
	}

	#springTarget = $derived.by(() => this.#computeTarget());

	#computeTarget(): number {
		const { measured, avgSpacing } = this.#densityHost.ctx;
		if (!measured) return 0;
		return this.#getBaseR() * smoothstep(8, this.#getThreshold(), avgSpacing);
	}

	// --- Diagnostics (non-reactive, polled) ---
	dotRadius: number = 0;

	get props(): Record<string, unknown> {
		return { threshold: this.#getThreshold(), baseR: this.#getBaseR() };
	}

	constructor(
		densityHost: DensityHost,
		gpuCoordinator: GPUCoordinator,
		getThreshold: () => number,
		getBaseR: () => number
	) {
		this.#densityHost = densityHost;
		this.#gpuCoordinator = gpuCoordinator;
		this.#getThreshold = getThreshold;
		this.#getBaseR = getBaseR;

		this.#spring = new Spring(0, 400, DOT_PRECISION);

		// Bridge derived target → AnimatedSource on GPUCoordinator's loop.
		$effect(() => {
			void this.#springTarget;
			this.sync();
		});
	}

	/**
	 * Push the current derived target into the spring and join the animation
	 * loop if moving. Public so unit tests can drive it without a component.
	 */
	sync(): void {
		if (this.destroyed) return;
		const target = this.#computeTarget();
		if (target === this.#spring.target && this.#spring.isAtRest()) return;
		this.#spring.setTarget(target);
		if (this.#spring.isAtRest()) {
			this.#snapToTarget();
		} else {
			this.#gpuCoordinator.addAnimatedSource(this);
		}
	}

	// =========================================================================
	// AnimatedSource (GPUCoordinator's fixed-timestep loop)
	// =========================================================================

	step(): void {
		this.#spring.step();
	}

	updateRenderState(dt: number): void {
		if (this.destroyed) return;
		const r = Math.max(0, this.#spring.getRenderable(dt));
		this.dotRadius = r;
		this.#writeDotRadius?.(r);
		this.#invalidateLayer?.();
	}

	isAtRest(): boolean {
		return this.destroyed || this.#spring.isAtRest();
	}

	_markAtRest(): void {
		if (this.destroyed) return;
		this.#snapToTarget();
	}

	#snapToTarget(): void {
		const target = Math.max(0, this.#spring.target);
		this.#spring.set(target);
		this.dotRadius = target;
		this.#writeDotRadius?.(target);
		this.#invalidateLayer?.();
	}

	// =========================================================================
	// GPU write target (set by Lines renderer after init)
	// =========================================================================

	setRenderTarget(writeDotRadius: (r: number) => void, invalidateLayer: () => void): void {
		this.#writeDotRadius = writeDotRadius;
		this.#invalidateLayer = invalidateLayer;
	}

	clearRenderTarget(): void {
		this.#writeDotRadius = null;
		this.#invalidateLayer = null;
	}

	// =========================================================================
	// Lifecycle
	// =========================================================================

	destroy(): void {
		this.destroyed = true;
		this.#gpuCoordinator.removeAnimatedSource(this);
		this.#writeDotRadius = null;
		this.#invalidateLayer = null;
	}
}
