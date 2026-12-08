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
 * A readout may offer suggestions (`offer`): Shift+scroll pushing past a
 * bound says what Enter would do instead (mark-suggestions.ts), a list to
 * select from.
 *
 * Owned by the chart container, as ChartHover is. Set from event handlers only.
 */

import {
	modesOf,
	type MarkSuggestion,
	type SuggestionAction,
	type SuggestionMode
} from '$lib/interactors/mark-suggestions';

/** How long a readout stays after its gesture's last event. */
export const READOUT_HOLD_MS = 1000;
/** How long it takes to fade out (ReadoutCell's CSS transition is as long). */
export const READOUT_FADE_MS = 200;
/** How long a readout that offers a suggestion (`offer`) stays: long enough to read and press. */
export const READOUT_HINT_HOLD_MS = 2500;

/**
 * Suggestions offered with a readout (`ChartReadout.offer`), one selected and
 * the way it is taken (its mode), said one at a time: applied by Enter while
 * it shows and the view it was offered for has not moved. ↑/↓ select another
 * (stepHint), ←/→ another mode (modeHint).
 */
export interface ReadoutHint {
	readonly cellId: string;
	readonly markId: string;
	readonly suggestions: readonly MarkSuggestion[];
	readonly index: number;
	readonly mode: SuggestionMode;
	/** The x and y domains it was offered in. */
	readonly x0: number;
	readonly x1: number;
	readonly y0: number;
	readonly y1: number;
}

/** What a hint's selection does. */
export function hintAction(hint: ReadoutHint): SuggestionAction | null {
	return hint.suggestions[hint.index]?.actions[hint.mode] ?? null;
}

/**
 * A hint as the readout says it: the selection's own label (as the palette
 * row says it), and which keys select another (`↑↓` another suggestion,
 * `←→` another way to take it): `finest · ⏎ switch to dots · 5k rows · ←→`.
 */
function hintText(hint: ReadoutHint): string {
	const action = hintAction(hint);
	const label = action ? action.label.charAt(0).toLowerCase() + action.label.slice(1) : '';
	const keys =
		(hint.suggestions.length > 1 ? ' ↑↓' : '') +
		(modesOf(hint.suggestions[hint.index]).length > 1 ? ' ←→' : '');
	return `⏎ ${label}${keys ? ` ·${keys}` : ''}`;
}

/**
 * Whether `domain` is not `d0..d1` (an axis without a domain has not moved).
 * Within a millionth of its span: a scale's drawn domain settles onto the
 * view's target as floating point, not to the last bit.
 */
function moved(domain: ArrayLike<unknown> | null | undefined, d0: number, d1: number): boolean {
	if (!domain || domain.length < 2) return false;
	const tolerance = Math.abs(d1 - d0) * 1e-6;
	return (
		Math.abs(Number(domain[0]) - d0) > tolerance ||
		Math.abs(Number(domain[domain.length - 1]) - d1) > tolerance
	);
}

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
	#hold = READOUT_HOLD_MS;
	#timer: ReturnType<typeof setTimeout> | null = null;

	show(
		cellId: string,
		text: string,
		place: ReadoutPlace | null,
		now: number,
		hold: number = READOUT_HOLD_MS
	): void {
		this.cellId = cellId;
		this.text = text;
		this.px = place ? place.px : NaN;
		this.d0 = place ? Number(place.domain[0]) : NaN;
		this.d1 = place ? Number(place.domain[place.domain.length - 1]) : NaN;
		this.fading = false;
		this.active = true;
		this.#last = now;
		this.#hold = hold;
		if (this.#timer === null) this.#timer = setTimeout(this.#settle, hold);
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
		const left = this.#last + this.#hold - performance.now();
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

	/** The suggestion offered with the x readout, if any (`offer`). */
	#hint = $state.raw<ReadoutHint | null>(null);

	/**
	 * Say `text` in `cellId`'s `axis` spot, for a moment: where `place` puts
	 * it (a brush's middle, until the axis moves), or at the pointer. A new x
	 * readout takes the place of a suggestion offered there.
	 */
	show(
		cellId: string,
		axis: 'x' | 'y',
		text: string,
		place: ReadoutPlace | null = null,
		now: number = performance.now()
	): void {
		if (axis === 'x') this.#hint = null;
		(axis === 'x' ? this.x : this.y).show(cellId, text, place, now);
	}

	/**
	 * Say `suggestions` in `cellId`'s x spot, the first selected in its first
	 * mode (`⏎ switch to dots · 5k rows · ←→`), held READOUT_HINT_HOLD_MS, for
	 * the view whose domains are `x` and `y`. The readout of the bound they
	 * are past is not said with them: they are what is past it.
	 */
	offer(
		cellId: string,
		markId: string,
		suggestions: readonly MarkSuggestion[],
		x: ArrayLike<unknown>,
		y: ArrayLike<unknown>,
		now: number = performance.now()
	): void {
		if (suggestions.length === 0) return;
		this.#say(
			{
				cellId,
				markId,
				suggestions,
				index: 0,
				mode: modesOf(suggestions[0])[0],
				x0: Number(x[0]),
				x1: Number(x[x.length - 1]),
				y0: Number(y[0]),
				y1: Number(y[y.length - 1])
			},
			now
		);
	}

	#say(hint: ReadoutHint, now: number): void {
		this.x.show(hint.cellId, hintText(hint), null, now, READOUT_HINT_HOLD_MS);
		this.#hint = hint;
	}

	/** Select the suggestion `step` along (↑/↓, wrapping); false with none offered in `cellId`. */
	stepHint(cellId: string, step: number, now: number = performance.now()): boolean {
		const hint = this.#shownHint(cellId);
		if (!hint) return false;
		const n = hint.suggestions.length;
		const index = (((hint.index + step) % n) + n) % n;
		const modes = modesOf(hint.suggestions[index]);
		this.#say({ ...hint, index, mode: modes.includes(hint.mode) ? hint.mode : modes[0] }, now);
		return true;
	}

	/** Select the selected suggestion's mode `step` along (←/→); false with none offered in `cellId`. */
	modeHint(cellId: string, step: number, now: number = performance.now()): boolean {
		const hint = this.#shownHint(cellId);
		if (!hint) return false;
		const modes = modesOf(hint.suggestions[hint.index]);
		const at = modes.indexOf(hint.mode);
		const mode = modes[Math.max(0, Math.min(modes.length - 1, at + step))];
		this.#say({ ...hint, mode }, now);
		return true;
	}

	/** The hint offered in `cellId` while its readout is drawn, not fading; the view not asked. */
	#shownHint(cellId: string): ReadoutHint | null {
		const hint = this.#hint;
		if (!hint || hint.cellId !== cellId) return null;
		return this.x.active && !this.x.fading && this.x.cellId === cellId ? hint : null;
	}

	/**
	 * Hold the suggestions offered in `cellId` again, the scroll that offered
	 * them going on, while drawn for the view `x` by `y` (`hintFor`). False
	 * when there are none to hold (faded, taken back, another view).
	 */
	renewHint(
		cellId: string,
		x: ArrayLike<unknown> | null | undefined,
		y: ArrayLike<unknown> | null | undefined,
		now: number = performance.now()
	): boolean {
		if (!this.hintFor(cellId, x, y)) return false;
		this.x.show(cellId, this.x.text, null, now, READOUT_HINT_HOLD_MS);
		return true;
	}

	/**
	 * The suggestion offered in `cellId`, while its readout is drawn (not
	 * fading) and the view is the one it was offered for; else null.
	 */
	hintFor(
		cellId: string,
		x: ArrayLike<unknown> | null | undefined,
		y: ArrayLike<unknown> | null | undefined
	): ReadoutHint | null {
		const hint = this.#shownHint(cellId);
		if (!hint) return null;
		if (moved(x, hint.x0, hint.x1) || moved(y, hint.y0, hint.y1)) return null;
		return hint;
	}

	/** Take back the offered suggestion: its readout fades now. */
	dropHint(): void {
		if (!this.#hint) return;
		this.#hint = null;
		this.x.dismiss();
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
		domain: () => ArrayLike<unknown> | null | undefined,
		yDomain?: () => ArrayLike<unknown> | null | undefined
	): boolean {
		if (!this.holds(cellId, axis)) return false;
		const slot = axis === 'x' ? this.x : this.y;
		// A suggestion is for the view it was offered in, on both axes (as
		// Enter checks, hintFor): not drawn once either moved.
		const hint = axis === 'x' ? this.#hint : null;
		if (
			hint &&
			hint.cellId === cellId &&
			(moved(domain(), hint.x0, hint.x1) || moved(yDomain?.(), hint.y0, hint.y1))
		) {
			return false;
		}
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
