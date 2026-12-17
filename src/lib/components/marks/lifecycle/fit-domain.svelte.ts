/**
 * A mark's fit: its fitted axis follows the extent of what it draws in the
 * driving axis's view (`fitDomain`).
 *
 * Owns WHEN a fit is asked for and whether it lands: after a data change
 * (settled, or live), on a driving-axis change (debounced), on a return to
 * view (snapped, not sprung), and as a rebin result lands (its owner's call:
 * `supersede`, `fittedAt`, `apply`). One fit at a time: a later one
 * supersedes one in flight. Suppressed while the user holds the fitted axis.
 *
 * Not HOW an extent is read: from the result the mark holds or by a query is
 * its owner's (`fromResult`, `buildQuery`), which knows the rows' layout.
 * Takes getters, not values, so what it reads is tracked by whoever reads it.
 * The arithmetic is fit-domain.ts.
 */

import { untrack } from 'svelte';
import type { Query } from '@uwdata/mosaic-sql';
import type { PlaceExtent } from '$lib/components/charts/MarkContributions';
import type { QueryEngine } from '$lib/query-engine/QueryEngine';
import type { ContinuousScaleState, ScaleStateInstance } from '$lib/types';
import type { ResolvedFit } from '../utils/fit-domain';
import {
	extentFromFitRow,
	fitSuppressed,
	fitWindowUnchanged,
	fitHolds,
	withBaseline,
	withHeadroom
} from './fit-domain';

export interface FitDomainHost {
	readonly markId: string;
	/** The mark's base table: what a fit's query is routed by. */
	readonly table: string;
	readonly queryEngine: QueryEngine;
	/** The mark's fit, resolved; null for none. */
	readonly fit: () => ResolvedFit | null;
	/** The chart's scale on an axis. */
	readonly scaleOf: (axis: 'x' | 'y') => ScaleStateInstance | null | undefined;
	/** Whether the mark's chart is in view. */
	readonly visible: () => boolean;
	/** Whether a scale is drawn by another chart in view. */
	readonly shownElsewhere: (scale: object) => boolean;
	readonly dataVersion: () => number;
	/** Whether the mark's data-derived domains are registered: no fit before. */
	readonly domainsSet: () => boolean;
	/** Whether the mark's current result is a catch-up result (it came back into view stale). */
	readonly catchUp: () => boolean;
	/**
	 * Whether the fit reads the tooltip table's copy of the mark's rows (a
	 * mark with JS transforms): it then refits when the copy is written, not
	 * when the data arrives.
	 */
	readonly readsCopy: () => boolean;
	readonly copyReady: () => boolean;
	/**
	 * The fit from the result the mark holds, so no query is sent; null:
	 * nothing to fit; undefined: the result cannot answer.
	 */
	readonly fromResult: (
		fittedAxis: 'x' | 'y',
		drivingDomain: readonly [number, number] | null
	) => [number, number] | null | undefined;
	/** The fit as a query, or null. */
	readonly buildQuery: (
		fittedAxis: 'x' | 'y',
		drivingDomain: [number, number] | null
	) => Query | null;
	/** Asked before each extent write (ChartContext.placeExtent). */
	readonly place: PlaceExtent;
	readonly zeroBaseline: { x?: boolean; y?: boolean } | undefined;
	/** A fit's query failed, on a mark still there and for a fit not superseded. */
	readonly failed: (message: string) => void;
	/** A fit was answered: what failed before does not any more. */
	readonly fitted: () => void;
}

export class FitDomain {
	#host: FitDomainHost;

	constructor(host: FitDomainHost) {
		this.#host = host;
	}

	/** Debounces a fit after a driving-axis change. */
	#drivenTimeout: ReturnType<typeof setTimeout> | null = null;
	/**
	 * The data version whose fit snaps instead of springing: the version the
	 * chart came back into view with, or its catch-up result's. A spring means
	 * the user just caused the change; a return to view is not that. Tied to a
	 * version rather than a flag waiting for the next fit: a fit issued for any
	 * other reason (a driving-axis zoom, later data) or skipped clears it, and
	 * a superseded fit for the same version keeps it.
	 */
	#snapVersion: number | null = null;
	/** Debounces a refit after a data change (#refitFromData). */
	#refitTimeout: ReturnType<typeof setTimeout> | null = null;
	/** The driving window last fitted. */
	#lastTarget: [number, number] = [0, 0];
	/** Bumped by each fit asked for: only the latest lands. */
	#sequence = 0;
	#suppressed = false;
	/** The data version fitted as it landed (a rebin result): its debounced refit is skipped. */
	#fittedVersion = 0;

	/** Whether the fit is out of the way: the user holds the fitted axis. */
	get suppressed(): boolean {
		return this.#suppressed;
	}

	/**
	 * Create the two effects. Called once, by the owner, where they belong in
	 * its own effects' order: last.
	 */
	effects(): void {
		// fitDomain after a data change (a brush on another chart, the first
		// result): refit, once the data settles ('settle', 300 ms after the last
		// result) or on every result ('live'). Marks with JS
		// transforms refit after their tooltip table is written instead, which
		// their fit reads (#onTooltipTableWritten). Off screen, like the mark's
		// re-queries: the return to view refits (#refitOnReturn).
		$effect(() => {
			const fitDomain = this.#host.fit();
			if (!fitDomain) return;
			const dataVersion = this.#host.dataVersion();
			if (dataVersion === 0) return;
			// Untracked: a return to view refits from the setActive effect, which
			// knows whether a catch-up result is coming.
			if (!untrack(() => this.#host.visible())) return;
			// A catch-up result's fit snaps, and has no data to wait for.
			const catchUp = untrack(() => this.#host.catchUp());
			this.#snapVersion = catchUp ? dataVersion : null;
			// With JS transforms the fit reads the tooltip table, and a data change
			// refits after its write (#onTooltipTableWritten).
			if (this.#host.readsCopy()) return;
			const live = fitDomain.mode === 'live';
			untrack(() => {
				clearTimeout(this.#refitTimeout!);
				if (catchUp || live) this.#refitFromData();
				else this.#refitTimeout = setTimeout(() => this.#refitFromData(), 300);
			});
			return () => clearTimeout(this.#refitTimeout!);
		});

		// fitDomain — query DuckDB for fitted axis extent on driving axis change.
		$effect(() => {
			const fitDomain = this.#host.fit();
			// A fit this mark no longer makes (fitDomain turned off, moved to the
			// other axis, or left by a predecessor lifecycle under the same id)
			// is cleared: the axis returns to the mark's data.
			this.#clearStale(fitDomain?.axis ?? null);
			if (!fitDomain) return;
			if (!this.#host.domainsSet()) return;

			const fittedAxis = fitDomain.axis;

			const drivingAxis = fittedAxis === 'y' ? 'x' : 'y';
			const drivingSS = this.#host.scaleOf(drivingAxis);
			if (!drivingSS || drivingSS.scaleType === 'band') return;

			const target = drivingSS.domain?.target;
			if (!target) return;

			const fittedSS = this.#host.scaleOf(fittedAxis);
			const fittedUserDriven = (fittedSS as ContinuousScaleState | null)?.userDriven ?? false;
			const drivingUserDriven = (drivingSS as ContinuousScaleState).userDriven;

			// Off screen, like the mark's re-queries (MarkHandle.active): no fit.
			// Read untracked: the return to view fits once (#refitOnReturn, or
			// the catch-up result), at the driving axis's domain then; tracking
			// it here too sent a second fit for the same return. Checked only
			// AFTER the driving domain is read: an effect re-runs on what its last
			// run read, so returning before that left the effect deaf to the
			// driving axis after any run off screen, and brushes made once the
			// chart was back on screen sent no fit at all.
			if (!untrack(() => this.#host.visible())) return;

			untrack(() => {
				this.#suppressed = fitSuppressed(this.#suppressed, fittedUserDriven, drivingUserDriven);
				// The driving axis moved: whatever fit follows is that zoom's, and
				// springs.
				this.#snapVersion = null;
				if (this.#suppressed) return;

				clearTimeout(this.#drivenTimeout!);
				this.#drivenTimeout = setTimeout(() => {
					this.request(fittedAxis, target as [number, number]);
				}, 200);
			});
		});
	}

	/**
	 * The mark's chart left the view: no fit is waiting to snap. Its return
	 * decides that again (`refitOnReturn`, or its catch-up result).
	 */
	leftView(): void {
		this.#snapVersion = null;
	}

	/**
	 * A result's fit is being taken as it lands, for the driving window
	 * `drivingTarget`: a fit still in flight is dropped (it is of the rows
	 * before), and the driving-axis fit dedupes against this window.
	 */
	supersede(drivingTarget: [number, number] | null): void {
		++this.#sequence;
		if (drivingTarget) this.#lastTarget = drivingTarget;
	}

	/** The data version `dataVersion` is fitted as it lands: its debounced refit is skipped. */
	fittedAt(dataVersion: number): void {
		this.#fittedVersion = dataVersion;
	}

	/**
	 * Fit the fitted axis for the driving axis at `drivingDomain` (null: a
	 * band, every row): from the result the mark holds when it can answer,
	 * else by a query. Not for a window about the one last fitted, unless
	 * forced. A fit asked for later supersedes one still in flight.
	 */
	async request(
		fittedAxis: 'x' | 'y',
		drivingDomain: [number, number] | null,
		force: boolean = false,
		/** A return-to-view fit (#snapVersion): lands without a spring. */
		snap: boolean = false
	): Promise<void> {
		// An axis whose ends the chart fixes (xDomain): no fit would move it, so
		// none is asked for. One end fixed, the other is still fitted.
		const fittedState = this.#host.scaleOf(fittedAxis);
		if (fittedState && 'fullyPinned' in fittedState && fittedState.fullyPinned) return;

		if (!force && drivingDomain && fitWindowUnchanged(this.#lastTarget, drivingDomain)) return;

		const seq = ++this.#sequence;

		// A binned mark fits from the result it holds: the bins it draws, so
		// the fit cannot describe another bin step, and no query is sent.
		const fromResult = this.#host.fromResult(fittedAxis, drivingDomain);
		if (fromResult !== undefined) {
			this.#host.fitted();
			if (fromResult) {
				this.apply(fittedAxis, fromResult, drivingDomain, this.#instant(fittedAxis, snap));
			}
			return;
		}

		try {
			const q = this.#host.buildQuery(fittedAxis, drivingDomain);
			if (!q) return;

			const result = await this.#host.queryEngine.query(q.toString(), {
				callerId: `${this.#host.markId}:fitDomain`,
				cache: false,
				// With JS transforms the fit reads the TEMP tooltip table;
				// otherwise the mark's base table, routed by it.
				connectionLocal: this.#host.readsCopy(),
				source: this.#host.table
			});
			if (seq !== this.#sequence) return;

			this.#host.fitted();
			const row = result.get(0) as Record<string, unknown> | undefined;
			const extent = row ? extentFromFitRow(row) : null;
			if (!extent) return;
			this.apply(fittedAxis, extent, drivingDomain, this.#instant(fittedAxis, snap));
		} catch (error) {
			// A fit in flight fails when its mark is torn down or a later fit took
			// its place (`destroy` and each request move the sequence): neither is
			// worth saying. One that fails while it is still the mark's fit is.
			if (seq !== this.#sequence || (error as Error)?.name === 'AbortError') return;
			this.#host.failed(
				`is not fitted on ${fittedAxis}: its fit's query failed. ` +
					`${(error as Error)?.message ?? String(error)}`
			);
		}
	}

	/**
	 * Whether a fit lands without a spring: a return-to-view fit, asked as it
	 * lands. A chart in view that shares the axis keeps the spring, and
	 * everything on the axis moves together through it.
	 */
	#instant(fittedAxis: 'x' | 'y', snap: boolean): boolean {
		if (!snap) return false;
		const scaleState = this.#host.scaleOf(fittedAxis);
		return !!scaleState && !this.#host.shownElsewhere(scaleState);
	}

	/**
	 * Register a fit's extent on the fitted axis (its fit layer, which shadows
	 * the mark's data extent there), and remember the window it was for.
	 */
	apply(
		fittedAxis: 'x' | 'y',
		extent: readonly [number, number],
		drivingDomain: readonly [number, number] | null,
		instant: boolean
	): void {
		// A fit that lands after fitDomain was turned off or moved to the other
		// axis (a query or timeout in flight) is not this mark's any more.
		if (this.#host.fit()?.axis !== fittedAxis) return;
		const scaleState = this.#host.scaleOf(fittedAxis);
		const based = withBaseline(extent, !!this.#host.zeroBaseline?.[fittedAxis]);
		// Room above the highest value (below the lowest) on a linear value axis.
		const linear = scaleState?.scaleType === 'linear';
		const [lo, hi] = linear ? withHeadroom(based) : based;
		// Close enough to where the axis is heading: it stays (fitHolds).
		const target = linear ? (scaleState as ContinuousScaleState).domain?.target : null;
		if (target && fitHolds([lo, hi], target)) {
			if (drivingDomain) this.#lastTarget = [drivingDomain[0], drivingDomain[1]];
			return;
		}
		if (
			// A flat extent with no baseline to widen it has no width to fit.
			hi > lo &&
			scaleState &&
			scaleState.scaleType !== 'band' &&
			this.#host.place(fittedAxis, scaleState as ContinuousScaleState)
		) {
			// A time axis takes the fit in offsets and keeps its origin.
			(scaleState as ContinuousScaleState).setFit([lo, hi], this.#host.markId, {
				instant,
				axis: fittedAxis
			});
		}
		if (drivingDomain) this.#lastTarget = [drivingDomain[0], drivingDomain[1]];
	}

	/**
	 * Clear this mark's fit on each axis but `fittedAxis` (null: on both). A
	 * no-op where it has none. By axis, so with x and y on one scale the fitted
	 * axis keeps its fit.
	 */
	#clearStale(fittedAxis: 'x' | 'y' | null): void {
		const xs = this.#host.scaleOf('x');
		const ys = this.#host.scaleOf('y');
		untrack(() => {
			for (const [axis, scale] of [
				['x', xs],
				['y', ys]
			] as const) {
				if (!scale || axis === fittedAxis || scale.scaleType === 'band') continue;
				(scale as ContinuousScaleState).clearFit(this.#host.markId, axis);
			}
		});
	}

	/**
	 * A tooltip table was written. A fit over a mark with JS transforms reads that
	 * table (#buildFitDomainQuery), so its refit after a data change waits for
	 * the write; every other fit refits from the data itself (#refitFromData).
	 */
	onCopyWritten(): void {
		if (this.#host.readsCopy()) this.#refitFromData();
	}

	/**
	 * Refit the fitted axis to the mark's current data, at the driving axis's
	 * current domain. The data-driven trigger: the fitDomain effect reacts to the
	 * driving axis, not to new data, and returns for a band driving axis, so this
	 * is also a band-driven fit's only trigger, its first fit included.
	 */
	#refitFromData(): void {
		const fitDomain = this.#host.fit();
		if (!fitDomain) return;
		// Fitted as it landed (`fittedAt`, a rebin result).
		if (this.#host.dataVersion() === this.#fittedVersion) return;
		// The fit for the snap's version, if this is it; a refit for any other
		// version springs, and a skipped one gives the snap up.
		const snap = this.#snapVersion !== null && this.#snapVersion === this.#host.dataVersion();
		this.#snapVersion = null;
		if (this.#suppressed) return;
		if (snap) this.#snapVersion = this.#host.dataVersion();

		const fittedAxis = fitDomain.axis;

		const drivingAxis = fittedAxis === 'y' ? 'x' : 'y';
		const drivingSS = this.#host.scaleOf(drivingAxis);
		if (!drivingSS) return;

		if (drivingSS.scaleType === 'band') {
			this.request(fittedAxis, null, true, snap);
			return;
		}

		const target = drivingSS.domain?.target;
		if (!target) return;

		this.request(fittedAxis, target as [number, number], true, snap);
	}

	/**
	 * The chart came back into view with current data: fit to the driving
	 * axis as it is now. Not debounced, since no data is settling. With JS
	 * transforms the fit reads the tooltip table; if its write is still
	 * pending, #onTooltipTableWritten fits after it instead.
	 */
	refitOnReturn(): void {
		if (!this.#host.fit() || this.#host.dataVersion() === 0) return;
		this.#snapVersion = this.#host.dataVersion();
		if (this.#host.readsCopy() && !this.#host.copyReady()) return;
		clearTimeout(this.#refitTimeout!);
		this.#refitFromData();
	}

	/** The owner is going: a fit in flight must not land, and none is waiting. */
	destroy(): void {
		// A fit still in flight would land on the mark's extent after its
		// successor's, under the same id: its sequence check now fails.
		++this.#sequence;
		clearTimeout(this.#drivenTimeout!);
		clearTimeout(this.#refitTimeout!);
	}
}
