/**
 * What a deliberate gesture just did, said for a moment in an axis's margin
 * readout spot: a brush's width while it is resized, a level of detail while
 * Shift+scroll changes it (ReadoutCell draws it; MarginLabelCell gives up its
 * cursor value on that axis meanwhile).
 *
 * Held READOUT_HOLD_MS after the gesture's last event (events of a wheel have
 * no end), then fading for READOUT_FADE_MS, then gone: nothing is drawn when
 * idle. One timer per gesture and axis, pushed back by the events that
 * follow, as ChartHover.wheel's: a stream of events sets no timer each.
 *
 * Owned by the chart container, as ChartHover is. Set from event handlers only.
 */

/** How long a readout stays after its gesture's last event. */
export const READOUT_HOLD_MS = 1000;
/** How long it takes to fade out (ReadoutCell's CSS transition is as long). */
export const READOUT_FADE_MS = 200;

/**
 * Where a readout stands on its axis: `px` in the cell's pixels, placed in
 * the axis's `domain` (its scale's, when placed).
 */
export interface ReadoutPlace {
	px: number;
	domain: ArrayLike<unknown>;
}

/** One axis's readout spot. Reused: a gesture's events write into it. */
export class ReadoutSlot {
	/** Whether a readout holds the spot (showing or fading). */
	active = $state(false);
	/** The cell it was asked in: only that one draws it (facets). */
	cellId = $state('');
	text = $state('');
	/**
	 * Where it stands on its axis, in the cell's pixels, fixed when it is
	 * shown (a brush's middle on screen): it does not travel with the axis.
	 * NaN: at the pointer.
	 */
	px = $state(NaN);
	/** The axis's domain when it was placed: once the domain is another, it is gone (`stale`). */
	d0 = $state(NaN);
	d1 = $state(NaN);
	fading = $state(false);

	/**
	 * The spot is kept empty in this cell: no readout, and no cursor value
	 * either (MarginLabelCell). While a brush is moved, which changes no width
	 * and has no value to point at. Empty string: no cell.
	 */
	hushedIn = $state('');

	#last = 0;
	#timer: ReturnType<typeof setTimeout> | null = null;

	show(cellId: string, text: string, place: ReadoutPlace | null, now: number): void {
		this.cellId = cellId;
		this.text = text;
		this.px = place ? place.px : NaN;
		this.d0 = place ? Number(place.domain[0]) : NaN;
		this.d1 = place ? Number(place.domain[place.domain.length - 1]) : NaN;
		this.fading = false;
		this.active = true;
		this.#last = now;
		if (this.#timer === null) this.#timer = setTimeout(this.#settle, READOUT_HOLD_MS);
	}

	/**
	 * Whether a readout placed on its axis no longer stands where it was put:
	 * the axis's domain is not the one it was placed in (a pan, a zoom, a
	 * linked chart's domain, a program's). It is then not drawn, at once,
	 * rather than left standing over what moved. One at the pointer never is.
	 */
	stale(domain: ArrayLike<unknown> | null | undefined): boolean {
		if (Number.isNaN(this.px) || !domain || domain.length < 2) return false;
		return Number(domain[0]) !== this.d0 || Number(domain[domain.length - 1]) !== this.d1;
	}

	/** Fade now, without the hold: the gesture it spoke for is over. */
	dismiss(): void {
		if (!this.active || this.fading) return;
		if (this.#timer !== null) clearTimeout(this.#timer);
		this.fading = true;
		this.#timer = setTimeout(this.#faded, READOUT_FADE_MS);
	}

	/** The hold over: fade, unless an event came since (then wait out its hold). */
	#settle = () => {
		const left = this.#last + READOUT_HOLD_MS - performance.now();
		if (left > 0) {
			this.#timer = setTimeout(this.#settle, left);
			return;
		}
		this.fading = true;
		this.#timer = setTimeout(this.#faded, READOUT_FADE_MS);
	};

	/** The fade over: gone, unless an event brought it back meanwhile. */
	#faded = () => {
		if (!this.fading) {
			this.#settle();
			return;
		}
		this.#timer = null;
		this.active = false;
		this.fading = false;
	};

	destroy(): void {
		if (this.#timer !== null) clearTimeout(this.#timer);
		this.#timer = null;
	}
}

export class ChartReadout {
	/** Above the plot, at the pointer's x: an x brush's width, and every level of detail. */
	readonly x = new ReadoutSlot();
	/** Right of the plot, at the pointer's y: a y brush's width. */
	readonly y = new ReadoutSlot();

	/**
	 * Say `text` in `cellId`'s `axis` spot, for a moment: where `place` puts
	 * it (a brush's middle, until the axis moves), or at the pointer.
	 */
	show(
		cellId: string,
		axis: 'x' | 'y',
		text: string,
		place: ReadoutPlace | null = null,
		now: number = performance.now()
	): void {
		(axis === 'x' ? this.x : this.y).show(cellId, text, place, now);
	}

	/** Whether `axis`'s spot in `cellId` is taken by a readout (drawn or fading). Reactive. */
	holds(cellId: string, axis: 'x' | 'y'): boolean {
		const slot = axis === 'x' ? this.x : this.y;
		return slot.active && slot.cellId === cellId;
	}

	/**
	 * Whether a readout is drawn in `axis`'s spot in `cellId`, the axis's
	 * domain being `domain`: held, and not stale. Reactive; reads the domain
	 * only while a placed readout is up.
	 */
	shows(
		cellId: string,
		axis: 'x' | 'y',
		domain: () => ArrayLike<unknown> | null | undefined
	): boolean {
		if (!this.holds(cellId, axis)) return false;
		const slot = axis === 'x' ? this.x : this.y;
		return Number.isNaN(slot.px) || !slot.stale(domain());
	}

	/**
	 * Keep `axis`'s spot in `cellId` empty while `on`, a readout there faded at
	 * once: a brush being moved. Off: the cursor value comes back.
	 */
	hush(cellId: string, axis: 'x' | 'y', on: boolean): void {
		const slot = axis === 'x' ? this.x : this.y;
		if (on) {
			if (slot.cellId === cellId) slot.dismiss();
			slot.hushedIn = cellId;
		} else if (slot.hushedIn === cellId) {
			slot.hushedIn = '';
		}
	}

	/** Whether `axis`'s spot in `cellId` is kept empty (hush). Reactive. */
	hushed(cellId: string, axis: 'x' | 'y'): boolean {
		return (axis === 'x' ? this.x : this.y).hushedIn === cellId;
	}

	destroy(): void {
		this.x.destroy();
		this.y.destroy();
	}
}
