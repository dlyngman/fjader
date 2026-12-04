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

/** One axis's readout spot. Reused: a gesture's events write into it. */
export class ReadoutSlot {
	/** Whether a readout holds the spot (showing or fading). */
	active = $state(false);
	/** The cell it was asked in: only that one draws it (facets). */
	cellId = $state('');
	text = $state('');
	/**
	 * The span on its axis it is centred over, in the scale's units (a brush's
	 * ends): centred between their positions on screen, which is the middle on
	 * any scale, log included. NaN: at the pointer.
	 */
	from = $state(NaN);
	to = $state(NaN);
	fading = $state(false);

	/**
	 * The spot is kept empty in this cell: no readout, and no cursor value
	 * either (MarginLabelCell). While a brush is moved, which changes no width
	 * and has no value to point at. Empty string: no cell.
	 */
	hushedIn = $state('');

	#last = 0;
	#timer: ReturnType<typeof setTimeout> | null = null;

	show(cellId: string, text: string, from: number, to: number, now: number): void {
		this.cellId = cellId;
		this.text = text;
		this.from = from;
		this.to = to;
		this.fading = false;
		this.active = true;
		this.#last = now;
		if (this.#timer === null) this.#timer = setTimeout(this.#settle, READOUT_HOLD_MS);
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
	 * Say `text` in `cellId`'s `axis` spot, for a moment: centred over the span
	 * `from`..`to` (in the axis scale's units, as a brush's ends), or at the
	 * pointer without one.
	 */
	show(
		cellId: string,
		axis: 'x' | 'y',
		text: string,
		from: number = NaN,
		to: number = NaN,
		now: number = performance.now()
	): void {
		(axis === 'x' ? this.x : this.y).show(cellId, text, from, to, now);
	}

	/** Whether `axis`'s spot in `cellId` is taken by a readout. Reactive. */
	holds(cellId: string, axis: 'x' | 'y'): boolean {
		const slot = axis === 'x' ? this.x : this.y;
		return slot.active && slot.cellId === cellId;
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
